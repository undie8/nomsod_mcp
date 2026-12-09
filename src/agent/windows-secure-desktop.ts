import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";

export type SecureDesktopCommand =
  | "screenshot"
  | "windows"
  | "pos"
  | "move"
  | "click"
  | "key"
  | "type"
  | "focus";

const ALLOWED_COMMANDS = new Set<SecureDesktopCommand>([
  "screenshot",
  "windows",
  "pos",
  "move",
  "click",
  "key",
  "type",
  "focus"
]);

export function isSecureDesktopCommand(cmd: string): cmd is SecureDesktopCommand {
  return ALLOWED_COMMANDS.has(cmd as SecureDesktopCommand);
}

let bridgeQueue: Promise<unknown> = Promise.resolve();

async function renameWithRetry(src: string, dest: string, maxAttempts = 6): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const retryable = code === "EBUSY" || code === "EPERM" || code === "EACCES";
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await new Promise(r => setTimeout(r, 25 * attempt));
    }
  }
}

/**
 * Dispatches a desktop / screenshot command to the SYSTEM-level `NomsodMCP-BootAgent`
 * bridge (`scripts/windows/boot-runner.ps1`), which spawns `NomsodDesktopWin.exe`
 * inside the active interactive console session as `NT AUTHORITY\SYSTEM` so it can
 * attach to Windows Secure Desktop (`WinSta0\Winlogon` — UAC / Lock Screen).
 */
export async function dispatchSecureDesktopBridge(
  rootDir: string,
  command: SecureDesktopCommand,
  args: string[] = [],
  timeoutMs = 10_000
): Promise<Record<string, unknown>> {
  if (!isSecureDesktopCommand(command)) {
    throw new Error(`Unsupported secure desktop bridge command: ${command}`);
  }

  const run = async (): Promise<Record<string, unknown>> => {
    const dataDir = path.join(rootDir, "data");
    await fs.mkdir(dataDir, { recursive: true });
    const reqPath = path.join(dataDir, "secure-desktop-request.json");
    const resPath = path.join(dataDir, "secure-desktop-response.json");
    const tmpPath = path.join(
      dataDir,
      `.secure-desktop-req.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
    );
    const nonce = randomBytes(16).toString("hex");

    const payload = {
      nonce,
      command,
      args: args.map(a => String(a)),
      requestedAtMs: Date.now()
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
      await new Promise(r => setTimeout(r, 80));
      try {
        const raw = await fs.readFile(resPath, "utf8");
        const envelope = JSON.parse(raw) as {
          nonce?: string;
          result?: Record<string, unknown>;
        };
        if (envelope?.nonce === nonce && envelope.result && typeof envelope.result === "object") {
          await fs.unlink(resPath).catch(() => undefined);
          return envelope.result;
        }
      } catch {
        // Response not ready yet.
      }
    }

    await fs.unlink(reqPath).catch(() => undefined);
    throw new Error(
      "Windows Secure Desktop (UAC / Lock Screen) is active, but NomsodMCP-BootAgent (SYSTEM service) did not respond. Run scripts\\windows\\setup-boot-mode.ps1 -BootOnly once from an elevated PowerShell to enable UAC screen visibility and control."
    );
  };

  const resultPromise = bridgeQueue.then(run, run);
  bridgeQueue = resultPromise.then(() => undefined, () => undefined);
  return resultPromise;
}
