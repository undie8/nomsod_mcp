import crypto from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { createAgentResilientLookup, extractSafeActionDetail } from "./agent-guardian-helpers.js";

export { extractSafeActionDetail };

export interface SupportStateFile {
  wsUrl: string;
  supportToken: string;
  sessionId: string;
  taskName?: string;
  expiresAtMs?: number | null;
}

export function createResilientLookup(dnsServers: string[]) {
  return createAgentResilientLookup(dnsServers, { logPrefix: "" });
}

export function isAllowedSupportMethod(method: string): boolean {
  if (
    method === "agent.ping" ||
    method === "shell.exec" ||
    method === "support.self_destruct"
  ) {
    return true;
  }
  return (
    method.startsWith("system.") ||
    method.startsWith("fs.") ||
    method.startsWith("job.") ||
    method.startsWith("desktop.") ||
    method.startsWith("browser.")
  );
}

export async function loadSavedSupportState(
  stateFilePath: string
): Promise<Partial<SupportStateFile> | null> {
  try {
    const raw = await fs.readFile(stateFilePath, "utf8");
    return JSON.parse(raw) as Partial<SupportStateFile>;
  } catch {
    return null;
  }
}

export async function saveSupportStateAtomic(
  workDir: string,
  stateFilePath: string,
  payload: SupportStateFile
): Promise<void> {
  await fs.mkdir(workDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(
    workDir,
    `.state.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`
  );
  try {
    await fs.writeFile(tmpPath, JSON.stringify(payload, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600
    });
    if (process.platform !== "win32") {
      await fs.chmod(tmpPath, 0o600).catch(() => undefined);
    }
    await fs.rename(tmpPath, stateFilePath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}
