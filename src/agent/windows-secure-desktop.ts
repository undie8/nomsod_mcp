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

  await fs.writeFile(tmpPath, JSON.stringify(payload) + "\n", { encoding: "utf8", mode: 0o600 });
  await fs.rename(tmpPath, reqPath);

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
}
