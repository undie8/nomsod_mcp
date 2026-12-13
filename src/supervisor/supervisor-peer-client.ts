import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { OAuthService, resolveGoogleAuthConfig } from "../gateway/oauth.js";
import type { ClusterSecretsStore } from "./cluster-secrets-store.js";
import { createPeerRequestAuth, verifyPeerResponseSig } from "./cluster-sync-utils.js";
import { isSshTargetEffectivelyOnline, type ClusterSshTargetStore } from "./ssh-target-store.js";

export function loadOrCreateControlKey(rootDir: string): string {
  const configured = (process.env.NOMSOD_CONTROL_KEY || "").trim();
  if (configured) return configured;

  const keyPath = process.env.NOMSOD_CONTROL_KEY_PATH || path.resolve(rootDir, "data", "control.key");

  try {
    if (existsSync(keyPath)) {
      const existing = readFileSync(keyPath, "utf8").trim();
      if (existing) return existing;
    }
  } catch {}

  const generated = "nsc_" + randomBytes(32).toString("base64url");
  mkdirSync(path.dirname(keyPath), { recursive: true });
  writeFileSync(keyPath, generated + "\n", { encoding: "utf8", mode: 0o600 });
  try { chmodSync(keyPath, 0o600); } catch {}
  return generated;
}

export function createPeerJsonRequester(clusterId: string, clusterKey: string) {
  return async function peerJsonRequest(
    baseUrl: string,
    method: "GET" | "POST",
    requestTarget: string,
    bodyObj?: unknown,
    timeoutMs = 10_000,
    maxResponseBytes = 20 * 1024 * 1024
  ): Promise<{ status: number; json: Record<string, unknown> } | null> {
    if (!clusterKey) return null;
    const payloadStr = method === "POST" ? JSON.stringify(bodyObj ?? {}) : undefined;
    const auth = createPeerRequestAuth(clusterId, clusterKey, method, baseUrl, requestTarget, payloadStr);
    const targetUrl = baseUrl.replace(/\/+$/, "") + requestTarget;

    return new Promise(resolve => {
      let settled = false;
      let req: http.ClientRequest | undefined;
      const finish = (value: { status: number; json: Record<string, unknown> } | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(wallTimer);
        resolve(value);
      };

      const wallTimer = setTimeout(() => {
        try { req?.destroy(); } catch {}
        finish(null);
      }, timeoutMs);
      wallTimer.unref();

      try {
        const headers: Record<string, string> = {
          ...auth.headers
        };
        if (payloadStr !== undefined) {
          headers["content-type"] = "application/json; charset=utf-8";
          headers["content-length"] = String(Buffer.byteLength(payloadStr, "utf8"));
        }
        req = http.request(targetUrl, { method, timeout: timeoutMs, headers }, res => {
          const declaredLen = Number(res.headers["content-length"] || "");
          if (Number.isFinite(declaredLen) && declaredLen > maxResponseBytes) {
            req?.destroy();
            res.destroy();
            finish(null);
            return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("data", chunk => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buf.length;
            if (size > maxResponseBytes) {
              req?.destroy();
              res.destroy();
              finish(null);
              return;
            }
            chunks.push(buf);
          });
          res.on("end", () => {
            const bodyBuf = Buffer.concat(chunks);
            const status = res.statusCode || 0;
            const sig =
              typeof res.headers["x-nomsod-peer-sig"] === "string"
                ? res.headers["x-nomsod-peer-sig"]
                : undefined;
            if (!verifyPeerResponseSig(clusterId, clusterKey, auth.reqNonce, status, bodyBuf, sig)) {
              finish(null);
              return;
            }
            try {
              const parsed: unknown = bodyBuf.length > 0 ? JSON.parse(bodyBuf.toString("utf8")) : {};
              const jsonObj =
                parsed && typeof parsed === "object" && !Array.isArray(parsed)
                  ? (parsed as Record<string, unknown>)
                  : {};
              finish({ status, json: jsonObj });
            } catch {
              finish(null);
            }
          });
          res.on("error", () => finish(null));
          res.on("close", () => {
            if (!settled) finish(null);
          });
        });
        req.on("timeout", () => {
          req?.destroy();
          finish(null);
        });
        req.on("error", () => finish(null));
        if (payloadStr !== undefined) req.write(payloadStr);
        req.end();
      } catch {
        finish(null);
      }
    });
  };
}

export function buildVirtualSshDevices(sshTargetStore: ClusterSshTargetStore, nodeName: string) {
  const nowMs = Date.now();
  return sshTargetStore.listTargets().map(t => {
    const effectivelyOnline = isSshTargetEffectivelyOnline(t, nowMs);
    const statusStale = Boolean(t.online && !effectivelyOnline);
    return {
      deviceId: t.deviceId,
      displayName: t.label,
      hostname: t.remoteHostname || t.host,
      platform: t.platform === "windows" ? "win32" : t.platform === "macos" ? "darwin" : "linux",
      arch: "ssh",
      version: "agentless-ssh",
      capabilities: [
        "system.info",
        "fs.list",
        "fs.read",
        "fs.read_range",
        "fs.write",
        "fs.patch",
        "fs.stat",
        "fs.mkdir",
        "fs.move",
        "shell.exec",
        "system.processes",
        "ssh.agentless"
      ],
      online: effectivelyOnline,
      isSshTarget: true,
      sshHost: t.host,
      sshPort: t.port,
      sshUsername: t.username,
      sshPlatform: t.platform,
      viaNode: t.viaNode || nodeName,
      lastSeenAt: t.lastSeenAtMs ? new Date(t.lastSeenAtMs).toISOString() : undefined,
      ...(t.lastCheckedAtMs ? { lastCheckedAt: new Date(t.lastCheckedAtMs).toISOString() } : {}),
      ...(statusStale ? { statusStale: true } : {}),
      ...(t.lastError ? { lastError: t.lastError } : {})
    };
  });
}

export async function seedOrLoadGoogleAuthFromClusterSecrets(
  clusterKey: string,
  clusterSecretsStore: ClusterSecretsStore,
  oauth: OAuthService
): Promise<void> {
  if (!clusterKey) return;
  const localGoogleAuth = resolveGoogleAuthConfig(process.env);
  if (localGoogleAuth) {
    const existingSecrets = await clusterSecretsStore.getDecryptedMap();
    const desired: Array<[string, string]> = [
      ["NOMSOD_GOOGLE_AUTH_CLIENT_ID", localGoogleAuth.clientId],
      ["NOMSOD_GOOGLE_AUTH_CLIENT_SECRET", localGoogleAuth.clientSecret],
      ["NOMSOD_OWNER_EMAILS", localGoogleAuth.allowedEmails.join(",")]
    ];
    for (const [k, v] of desired) {
      if (!existingSecrets[k]) {
        try {
          await clusterSecretsStore.set(k, v);
        } catch (err) {
          console.warn(
            `[supervisor] failed to auto-seed cluster secret ${k}: ${err instanceof Error ? err.message : String(err)}`
          );
        }
      }
    }
  } else {
    const syncedGoogleAuth = resolveGoogleAuthConfig(process.env, await clusterSecretsStore.getDecryptedMap());
    if (syncedGoogleAuth) {
      oauth.setGoogleAuth(syncedGoogleAuth);
      console.log(
        `[supervisor] Google email auth loaded from encrypted cluster secrets for ${syncedGoogleAuth.allowedEmails.length} owner email(s)`
      );
    }
  }
}

export async function syncClusterReposAction(root: string, nodeName: string): Promise<{
  ok: boolean;
  results: Array<{ node: string; status: string; detail?: string }>;
}> {
  const mjsScript = path.join(root, "scripts", "release", "sync-cluster-repos.mjs");
  const ps1Script = path.join(root, "scripts", "release", "sync-cluster-repos.ps1");
  const runExec = (file: string, args: string[], cwdDir?: string) =>
    new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
      execFile(
        file,
        args,
        { cwd: cwdDir || root, timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true },
        (err, stdout, stderr) => {
          const code = err && typeof (err as NodeJS.ErrnoException).code === "number"
            ? Number((err as NodeJS.ErrnoException).code)
            : err
              ? 1
              : 0;
          resolve({ code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
        }
      );
    });
  if (existsSync(mjsScript)) {
    const r = await runExec(process.execPath, [mjsScript, "--json"]);
    try {
      const parsed = JSON.parse(r.stdout.trim()) as {
        ok?: boolean;
        results?: Array<{ node: string; status: string; detail?: string }>;
      };
      if (Array.isArray(parsed.results)) {
        return { ok: parsed.ok ?? r.code === 0, results: parsed.results };
      }
    } catch {
      // Fallback to plain line summary below.
    }
    return {
      ok: r.code === 0,
      results: [{ node: nodeName, status: r.code === 0 ? "synced" : "error", detail: (r.stdout || r.stderr).trim().slice(0, 400) }]
    };
  }
  if (process.platform === "win32" && existsSync(ps1Script)) {
    const pwsh = existsSync("C:\\Program Files\\PowerShell\\7\\pwsh.exe")
      ? "C:\\Program Files\\PowerShell\\7\\pwsh.exe"
      : "powershell.exe";
    const r = await runExec(pwsh, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1Script]);
    return {
      ok: r.code === 0,
      results: [{ node: nodeName, status: r.code === 0 ? "synced" : "error", detail: (r.stdout || r.stderr).trim().slice(0, 400) }]
    };
  }
  const devRepoDir = (process.env.NOMSOD_DEV_REPO_DIR || "").trim();
  if (devRepoDir && existsSync(path.join(devRepoDir, ".git"))) {
    const r = await runExec("git", ["pull", "--ff-only"], devRepoDir);
    return {
      ok: r.code === 0,
      results: [{ node: nodeName, status: r.code === 0 ? "synced" : "error", detail: (r.stdout || r.stderr).trim().slice(0, 400) }]
    };
  }
  return {
    ok: true,
    results: [{ node: nodeName, status: "skipped", detail: "No sync script or NOMSOD_DEV_REPO_DIR configured" }]
  };
}
