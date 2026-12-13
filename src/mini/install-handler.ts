import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readFileSync } from "node:fs";
import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import { URL } from "node:url";
import { z } from "zod";
import { applyMiniSecurityHeaders } from "./mini-oauth-helpers.js";
import { sendMiniJson } from "./server-helpers.js";
import {
  renderMiniMacosSetupCommand,
  renderMiniUnixInstallerSh,
  renderMiniWindowsInstallerPs1,
  renderMiniWindowsSetupCmd
} from "./install-scripts.js";

export {
  renderMiniMacosSetupCommand,
  renderMiniUnixInstallerSh,
  renderMiniWindowsInstallerPs1,
  renderMiniWindowsSetupCmd
};

export const MINI_AGENT_BUNDLE_FILENAME = "agent-bundle.tgz";
export const MINI_AGENT_MANIFEST_FILENAME = "manifest.json";
const MAX_AGENT_BUNDLE_BYTES = 64 * 1024 * 1024;
const MAX_TRAY_ASSET_BYTES = 32 * 1024 * 1024;

export const MiniAgentBundleManifestSchema = z
  .object({
    agentVersion: z.string().min(1).max(64),
    minAgentVersion: z.string().min(1).max(64),
    nodeMinVersion: z.string().min(1).max(16),
    filename: z.literal(MINI_AGENT_BUNDLE_FILENAME),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    sizeBytes: z.number().int().positive().max(MAX_AGENT_BUNDLE_BYTES),
    builtAt: z.string().min(1).max(64)
  })
  .strict();

export type MiniAgentBundleManifest = z.infer<typeof MiniAgentBundleManifestSchema>;

export interface MiniInstallHandlerContext {
  readonly miniPublicUrl: string;
  readonly minAgentVersion: string;
  readonly agentBundleDir?: string;
  readonly getAgentBundleManifest: () => MiniAgentBundleManifest | null;
}

export interface MiniInstallHandlerOptions {
  readonly repoRoot?: string;
  readonly trayAssetsDir?: string;
}

/**
 * Synchronously validates `manifest.json` and verifies `agent-bundle.tgz` exists as a regular
 * non-symlink file with the declared byte length and SHA-256 digest inside `bundleDir`.
 * Fails closed (`null`) if absent, symlinked, tampered, or invalid.
 */
export function readMiniAgentBundleManifestSync(
  bundleDir: string | undefined
): MiniAgentBundleManifest | null {
  if (!bundleDir || !bundleDir.trim()) return null;
  const resolvedDir = path.resolve(bundleDir);
  const manifestPath = path.join(resolvedDir, MINI_AGENT_MANIFEST_FILENAME);
  const bundlePath = path.join(resolvedDir, MINI_AGENT_BUNDLE_FILENAME);
  try {
    const manifestStat = lstatSync(manifestPath);
    if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
      return null;
    }
    const raw = readFileSync(manifestPath, "utf8");
    const parsed = MiniAgentBundleManifestSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return null;
    const bundleStat = lstatSync(bundlePath);
    if (
      bundleStat.isSymbolicLink() ||
      !bundleStat.isFile() ||
      bundleStat.size !== parsed.data.sizeBytes
    ) {
      return null;
    }
    const actualSha = createHash("sha256").update(readFileSync(bundlePath)).digest("hex");
    if (actualSha !== parsed.data.sha256) {
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

function sendTextScript(
  req: IncomingMessage,
  res: ServerResponse,
  contentType: string,
  disposition: "inline" | "attachment",
  filename: string,
  body: string
): void {
  applyMiniSecurityHeaders(res);
  res.setHeader("content-type", contentType);
  res.setHeader("content-disposition", `${disposition}; filename="${filename}"`);
  res.setHeader("content-length", String(Buffer.byteLength(body, "utf8")));
  res.statusCode = 200;
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  res.end(body);
}

async function sendRegularFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  contentType: string,
  disposition: "inline" | "attachment",
  filename: string,
  maxBytes: number,
  missingStatus: 404 | 503 = 404
): Promise<void> {
  let stat: Awaited<ReturnType<typeof fs.lstat>>;
  try {
    stat = await fs.lstat(filePath);
  } catch {
    sendMiniJson(res, missingStatus, { error: missingStatus === 503 ? "asset_unavailable" : "not_found" });
    return;
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
    sendMiniJson(res, missingStatus, { error: missingStatus === 503 ? "asset_unavailable" : "not_found" });
    return;
  }

  applyMiniSecurityHeaders(res);
  res.setHeader("content-type", contentType);
  res.setHeader("content-disposition", `${disposition}; filename="${filename}"`);
  res.setHeader("content-length", String(stat.size));
  res.statusCode = 200;
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  await new Promise<void>(resolve => {
    const stream = createReadStream(filePath);
    stream.on("error", () => {
      if (!res.headersSent) {
        sendMiniJson(res, 500, { error: "asset_read_failed" });
      } else {
        res.destroy();
      }
      resolve();
    });
    res.on("close", () => {
      stream.destroy();
      resolve();
    });
    res.on("finish", () => resolve());
    stream.pipe(res);
  });
}

/**
 * Returns the HTTP handler mounted at `/install/*` on the `mini.nomsod.net` public origin.
 */
export function createMiniInstallHandler(
  options?: MiniInstallHandlerOptions
): (
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  ctx: MiniInstallHandlerContext
) => Promise<void> {
  const repoRoot = path.resolve(options?.repoRoot ?? process.cwd());
  const trayAssetsDir = path.resolve(
    options?.trayAssetsDir ?? process.env.NOMSOD_MINI_TRAY_DIR?.trim() ?? path.join(repoRoot, "dist", "mini-tray")
  );

  return async (req, res, url, ctx) => {
    if (req.method !== "GET" && req.method !== "HEAD") {
      sendMiniJson(res, 405, { error: "method_not_allowed" }, { allow: "GET, HEAD" });
      return;
    }

    if (url.pathname === "/install/windows.ps1") {
      const script = renderMiniWindowsInstallerPs1(ctx.miniPublicUrl);
      sendTextScript(req, res, "text/plain; charset=utf-8", "inline", "install-nomsod-mini.ps1", script);
      return;
    }

    if (url.pathname === "/install/unix.sh") {
      const script = renderMiniUnixInstallerSh(ctx.miniPublicUrl);
      sendTextScript(req, res, "text/x-shellscript; charset=utf-8", "inline", "install-nomsod-mini.sh", script);
      return;
    }

    if (url.pathname === "/install/NomsodMiniSetup.cmd") {
      const script = renderMiniWindowsSetupCmd(ctx.miniPublicUrl);
      sendTextScript(req, res, "text/plain; charset=utf-8", "attachment", "NomsodMiniSetup.cmd", script);
      return;
    }

    if (url.pathname === "/install/NomsodMiniSetup.command") {
      const script = renderMiniMacosSetupCommand(ctx.miniPublicUrl);
      sendTextScript(req, res, "text/x-shellscript; charset=utf-8", "attachment", "NomsodMiniSetup.command", script);
      return;
    }

    if (url.pathname === "/install/NomsodMiniControl.cs") {
      await sendRegularFile(
        req,
        res,
        path.join(repoRoot, "scripts", "windows", "NomsodMiniControl.cs"),
        "text/plain; charset=utf-8",
        "inline",
        "NomsodMiniControl.cs",
        MAX_TRAY_ASSET_BYTES
      );
      return;
    }

    if (url.pathname === "/install/NomsodMiniControl.ico") {
      await sendRegularFile(
        req,
        res,
        path.join(repoRoot, "assets", "nomsod-mini-transparent.ico"),
        "image/x-icon",
        "inline",
        "NomsodMiniControl.ico",
        MAX_TRAY_ASSET_BYTES
      );
      return;
    }

    if (url.pathname === "/install/mini-icon.png") {
      await sendRegularFile(
        req,
        res,
        path.join(repoRoot, "assets", "nomsod-mini-transparent.png"),
        "image/png",
        "inline",
        "mini-icon.png",
        MAX_TRAY_ASSET_BYTES
      );
      return;
    }

    if (url.pathname === "/install/NomsodMiniMenuBar.swift") {
      await sendRegularFile(
        req,
        res,
        path.join(repoRoot, "scripts", "macos", "NomsodMiniMenuBar.swift"),
        "text/plain; charset=utf-8",
        "inline",
        "NomsodMiniMenuBar.swift",
        MAX_TRAY_ASSET_BYTES
      );
      return;
    }

    if (url.pathname === "/install/NomsodMiniMenuBar") {
      await sendRegularFile(
        req,
        res,
        path.join(trayAssetsDir, "NomsodMiniMenuBar"),
        "application/octet-stream",
        "attachment",
        "NomsodMiniMenuBar",
        MAX_TRAY_ASSET_BYTES
      );
      return;
    }

    if (url.pathname === "/install/manifest.json") {
      const manifest = ctx.getAgentBundleManifest();
      if (!manifest) {
        sendMiniJson(res, 503, { error: "agent_bundle_unavailable" });
        return;
      }
      if (req.method === "HEAD") {
        const body = JSON.stringify(manifest);
        applyMiniSecurityHeaders(res);
        res.setHeader("content-type", "application/json; charset=utf-8");
        res.setHeader("content-length", String(Buffer.byteLength(body, "utf8")));
        res.statusCode = 200;
        res.end();
        return;
      }
      sendMiniJson(res, 200, manifest);
      return;
    }

    if (url.pathname === "/install/agent-bundle.tgz") {
      const manifest = ctx.getAgentBundleManifest();
      if (!manifest || !ctx.agentBundleDir) {
        sendMiniJson(res, 503, { error: "agent_bundle_unavailable" });
        return;
      }
      const resolvedDir = path.resolve(ctx.agentBundleDir);
      const bundlePath = path.join(resolvedDir, MINI_AGENT_BUNDLE_FILENAME);
      let stat: Awaited<ReturnType<typeof fs.lstat>>;
      try {
        stat = await fs.lstat(bundlePath);
      } catch {
        sendMiniJson(res, 503, { error: "agent_bundle_unavailable" });
        return;
      }
      if (stat.isSymbolicLink() || !stat.isFile() || stat.size !== manifest.sizeBytes) {
        sendMiniJson(res, 503, { error: "agent_bundle_unavailable" });
        return;
      }

      applyMiniSecurityHeaders(res);
      res.setHeader("content-type", "application/gzip");
      res.setHeader("content-disposition", `attachment; filename="${MINI_AGENT_BUNDLE_FILENAME}"`);
      res.setHeader("content-length", String(stat.size));
      res.setHeader("etag", `"${manifest.sha256}"`);
      res.statusCode = 200;
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      await new Promise<void>(resolve => {
        const stream = createReadStream(bundlePath);
        stream.on("error", () => {
          if (!res.headersSent) {
            sendMiniJson(res, 500, { error: "bundle_read_failed" });
          } else {
            res.destroy();
          }
          resolve();
        });
        res.on("close", () => {
          stream.destroy();
          resolve();
        });
        res.on("finish", () => resolve());
        stream.pipe(res);
      });
      return;
    }

    sendMiniJson(res, 404, { error: "not_found" });
  };
}
