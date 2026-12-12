import { execFile } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export type WindowsAutoLogonAction =
  | "status"
  | "arm_and_reboot"
  | "arm_only"
  | "disarm"
  | "reconnect_console";

export interface WindowsSessionRow {
  sessionId: number;
  sessionName: string;
  username: string;
  state: string;
  isCurrent: boolean;
}

export function parseQuerySessionOutput(
  stdout: string,
  targetUsername?: string
): WindowsSessionRow[] {
  const rows: WindowsSessionRow[] = [];
  const targetLower = targetUsername?.trim().toLowerCase();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || /^SESSIONNAME\b/i.test(trimmed)) continue;
    const isCurrent = rawLine.trimStart().startsWith(">");
    const clean = isCurrent ? trimmed.slice(1).trim() : trimmed;
    // Formats:
    //  console           gunnc                     1  Active
    //  rdp-tcp#0         gunnc                     2  Active
    //                    gunnc                     2  Disc
    const matchWithName = clean.match(/^(\S+)\s+(\S+)\s+(\d+)\s+(\S+)/);
    const matchDisconnected = clean.match(/^(\S+)\s+(\d+)\s+(Disc|Active)/i);
    let sessionName = "";
    let username = "";
    let sessionId = NaN;
    let state = "";
    if (matchWithName) {
      sessionName = matchWithName[1];
      username = matchWithName[2];
      sessionId = Number(matchWithName[3]);
      state = matchWithName[4];
    } else if (matchDisconnected) {
      // Avoid misclassifying an empty-username console/services row (e.g. "console  1  Active")
      if (/^(console|services|rdp-tcp)/i.test(matchDisconnected[1])) continue;
      username = matchDisconnected[1];
      sessionId = Number(matchDisconnected[2]);
      state = matchDisconnected[3];
    } else {
      continue;
    }
    if (!Number.isInteger(sessionId) || sessionId <= 0) continue;
    if (targetLower && username.toLowerCase() !== targetLower) continue;
    rows.push({ sessionId, sessionName, username, state, isCurrent });
  }
  return rows;
}

export interface WindowsAutoLogonParams {
  action: WindowsAutoLogonAction;
  rebootDelaySeconds?: number;
  lockAfterLogon?: boolean;
}

const VALID_ACTIONS = new Set<WindowsAutoLogonAction>([
  "status",
  "arm_and_reboot",
  "arm_only",
  "disarm",
  "reconnect_console"
]);

function mapScriptAction(action: WindowsAutoLogonAction): string {
  return action === "arm_only" ? "arm" : action;
}

function runPowerShell(
  args: string[],
  timeoutMs = 15_000
): Promise<{ ok: boolean; stdout: string; stderr: string; code: number | null }> {
  return new Promise(resolve => {
    try {
      execFile(
        "powershell.exe",
        args,
        { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024 },
        (error, stdout, stderr) => {
          const errCode = error && typeof (error as { code?: unknown }).code === "number" ? (error as { code: number }).code : undefined;
          const exitCode = errCode !== undefined ? errCode : error ? 1 : 0;
          resolve({
            ok: !error,
            stdout: typeof stdout === "string" ? stdout : "",
            stderr: typeof stderr === "string" ? stderr : "",
            code: exitCode
          });
        }
      );
    } catch (error) {
      resolve({
        ok: false,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
        code: 1
      });
    }
  });
}

function parseLastJsonObject(raw: string): Record<string, unknown> | null {
  const lines = raw
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l.startsWith("{") && l.endsWith("}"));
  const candidate = lines.length > 0 ? lines[lines.length - 1] : raw.trim();
  if (!candidate.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {}
  return null;
}

let autoLogonBridgeQueue: Promise<unknown> = Promise.resolve();

async function renameWithRetry(src: string, dest: string, attempts = 5): Promise<void> {
  for (let i = 0; i < attempts; i += 1) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && i + 1 < attempts) {
        await new Promise(r => setTimeout(r, 30 * (i + 1)));
        continue;
      }
      throw err;
    }
  }
}

export async function loadOrCreateBootBridgeKey(rootDir: string): Promise<string> {
  const dataDir = path.join(rootDir, "data");
  await fs.mkdir(dataDir, { recursive: true });
  const keyPath = path.join(dataDir, "boot-bridge.key");
  try {
    const existing = (await fs.readFile(keyPath, "utf8")).trim();
    if (/^[0-9a-f]{64}$/i.test(existing)) {
      return existing.toLowerCase();
    }
  } catch {}

  const generated = randomBytes(32).toString("hex");
  const tmpPath = `${keyPath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  try {
    await fs.writeFile(tmpPath, generated + "\n", { encoding: "utf8", mode: 0o600, flag: "wx" });
    await fs.chmod(tmpPath, 0o600).catch(() => undefined);
    try {
      await fs.link(tmpPath, keyPath);
      return generated;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST") {
        try {
          const winner = (await fs.readFile(keyPath, "utf8")).trim();
          if (/^[0-9a-f]{64}$/i.test(winner)) {
            return winner.toLowerCase();
          }
        } catch {}
        // Pre-existing 0-byte/corrupt file: self-heal atomically via rename.
        await renameWithRetry(tmpPath, keyPath);
        return generated;
      }
      throw err;
    }
  } finally {
    await fs.unlink(tmpPath).catch(() => undefined);
  }
}

export function computeAutoLogonBridgeHmac(
  key: string,
  fields: {
    nonce: string;
    action: string;
    requestedAtMs: number;
    expiresAtMs: number;
    rebootDelaySeconds: number;
    lockAfterLogon: boolean;
  }
): string {
  const canonical = [
    "autologon-v1",
    fields.nonce,
    fields.action,
    String(fields.requestedAtMs),
    String(fields.expiresAtMs),
    String(fields.rebootDelaySeconds),
    fields.lockAfterLogon ? "true" : "false"
  ].join("\n");
  return createHmac("sha256", key).update(canonical, "utf8").digest("hex");
}

export async function dispatchViaBootAgentBridge(
  rootDir: string,
  action: WindowsAutoLogonAction,
  rebootDelaySeconds: number,
  lockAfterLogon: boolean,
  timeoutMs = 8_000
): Promise<Record<string, unknown>> {
  const run = async (): Promise<Record<string, unknown>> => {
    const dataDir = path.join(rootDir, "data");
    await fs.mkdir(dataDir, { recursive: true });
    const bridgeKey = await loadOrCreateBootBridgeKey(rootDir);
    const reqPath = path.join(dataDir, "autologon-request.json");
    const resPath = path.join(dataDir, "autologon-response.json");
    const tmpPath = path.join(dataDir, `.autologon-req.${process.pid}.${randomBytes(4).toString("hex")}.tmp`);
    const nonce = randomBytes(16).toString("hex");

    const now = Date.now();
    const mappedAction = mapScriptAction(action);
    const expiresAtMs = now + timeoutMs;
    const hmac = computeAutoLogonBridgeHmac(bridgeKey, {
      nonce,
      action: mappedAction,
      requestedAtMs: now,
      expiresAtMs,
      rebootDelaySeconds,
      lockAfterLogon
    });
    const payload = {
      nonce,
      action: mappedAction,
      requestedAtMs: now,
      expiresAtMs,
      rebootDelaySeconds,
      lockAfterLogon,
      hmac
    };

    try {
      await fs.writeFile(tmpPath, JSON.stringify(payload) + "\n", { encoding: "utf8", mode: 0o600 });
      await renameWithRetry(tmpPath, reqPath);
    } catch (err) {
      await fs.unlink(tmpPath).catch(() => undefined);
      throw err;
    }

    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 250));
      try {
        const raw = await fs.readFile(resPath, "utf8");
        const envelope = JSON.parse(raw) as { nonce?: string; result?: Record<string, unknown> };
        if (envelope?.nonce === nonce && envelope.result && typeof envelope.result === "object") {
          await fs.unlink(resPath).catch(() => undefined);
          return envelope.result;
        }
      } catch {
        // Response not ready yet.
      }
    }

    await fs.unlink(reqPath).catch(() => undefined);
    await fs.unlink(resPath).catch(() => undefined);
    throw new Error(
      "Timed out waiting for NomsodMCP-BootAgent (SYSTEM service). Run scripts\\windows\\setup-boot-mode.ps1 once from an elevated PowerShell to install and start boot mode."
    );
  };

  const next = autoLogonBridgeQueue.then(run, run);
  autoLogonBridgeQueue = next.catch(() => undefined);
  return next;
}

export async function executeWindowsAutoLogon(
  rawParams: Record<string, unknown>,
  options: { platform?: string; rootDir?: string; isPreLoginMode?: boolean } = {}
): Promise<Record<string, unknown>> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    throw new Error("windows_autologon is supported only on Windows devices.");
  }

  const action = String(rawParams.action || "").trim() as WindowsAutoLogonAction;
  if (!VALID_ACTIONS.has(action)) {
    throw new Error(
      "Invalid action. Expected one of: status, arm_and_reboot, arm_only, disarm, reconnect_console."
    );
  }

  const rawDelay = typeof rawParams.rebootDelaySeconds === "number" && Number.isFinite(rawParams.rebootDelaySeconds)
    ? Math.trunc(rawParams.rebootDelaySeconds)
    : 3;
  const rebootDelaySeconds = Math.min(Math.max(rawDelay, 2), 60);
  const lockAfterLogon = rawParams.lockAfterLogon === true;

  const rootDir = path.resolve(options.rootDir || process.cwd());
  const scriptPath = path.join(rootDir, "scripts", "windows", "autologon.ps1");
  try {
    await fs.access(scriptPath);
  } catch {
    throw new Error(`Auto-logon script not found at ${scriptPath}. Update Nomsod MCP on this device first.`);
  }

  const isPreLogin = options.isPreLoginMode ?? process.env.NOMSOD_PRELOGIN_MODE === "1";

  if (isPreLogin || action === "status") {
    // When in Session 1 checking status, try the SYSTEM bridge first (to get exact LSA vault presence),
    // and gracefully fall back to direct non-elevated status read if BootAgent is not installed yet.
    if (!isPreLogin && action === "status") {
      try {
        const bridged = await dispatchViaBootAgentBridge(rootDir, "status", rebootDelaySeconds, false, 3_500);
        if (bridged && bridged.ok === true) {
          return { ...bridged, viaBootAgentBridge: true };
        }
      } catch {
        // BootAgent not installed/running yet; fall back to local non-elevated inspection.
      }
    }

    const psArgs = [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", scriptPath,
      "-Action", mapScriptAction(action),
      "-Root", rootDir,
      "-Json"
    ];
    if (action === "arm_and_reboot") {
      psArgs.push("-RebootDelaySeconds", String(rebootDelaySeconds));
    }
    if (lockAfterLogon && (action === "arm_and_reboot" || action === "arm_only")) {
      psArgs.push("-LockAfterLogon");
    }

    const res = await runPowerShell(psArgs, 15_000);
    const parsed = parseLastJsonObject(res.stdout);
    if (!res.ok) {
      const detail = (parsed && typeof parsed.error === "string" && parsed.error)
        || res.stderr.trim()
        || res.stdout.trim()
        || `autologon.ps1 exited with code ${res.code}`;
      throw new Error(detail);
    }
    if (!parsed) {
      throw new Error("autologon.ps1 returned unexpected non-JSON output.");
    }
    return parsed;
  }

  // Interactive non-elevated Session > 0 agent: delegate mutating action to SYSTEM NomsodMCP-BootAgent bridge.
  const bridged = await dispatchViaBootAgentBridge(rootDir, action, rebootDelaySeconds, lockAfterLogon, 8_000);
  if (bridged.ok !== true) {
    throw new Error(String(bridged.error || "NomsodMCP-BootAgent rejected auto-logon request."));
  }
  return { ...bridged, viaBootAgentBridge: true };
}

/**
 * If a previous one-shot auto-logon requested `lockAfterLogon=true`, locks the interactive
 * Windows workstation once on Session > 0 agent startup and removes the flag.
 */
export async function consumeLockAfterLogonFlag(rootDir = process.cwd()): Promise<boolean> {
  if (process.platform !== "win32" || process.env.NOMSOD_PRELOGIN_MODE === "1") return false;
  const flagPath = path.join(rootDir, "data", "autologon-lock-once.flag");
  try {
    await fs.access(flagPath);
  } catch {
    return false;
  }
  let locked = false;
  for (let attempt = 0; attempt < 3 && !locked; attempt += 1) {
    if (attempt > 0) {
      await new Promise(r => setTimeout(r, 250 * attempt));
    }
    locked = await new Promise<boolean>(resolve => {
      try {
        execFile("rundll32.exe", ["user32.dll,LockWorkStation"], { windowsHide: true, timeout: 5_000 }, err =>
          resolve(!err)
        );
      } catch {
        resolve(false);
      }
    });
  }
  if (locked) {
    await fs.unlink(flagPath).catch(() => undefined);
  }
  return locked;
}
