import crypto from "node:crypto";
import dns from "node:dns";
import { promises as fs } from "node:fs";
import path from "node:path";

export interface SupportStateFile {
  wsUrl: string;
  supportToken: string;
  sessionId: string;
  taskName?: string;
  expiresAtMs?: number | null;
}

export function createResilientLookup(dnsServers: string[]) {
  const fallbackResolver = new dns.promises.Resolver();
  if (dnsServers.length > 0) {
    fallbackResolver.setServers(dnsServers);
  }
  return function resilientLookup(
    hostname: string,
    options: any,
    callback: (...args: any[]) => void
  ): void {
    dns.lookup(hostname, options, async (error: NodeJS.ErrnoException | null, address: any, family: any) => {
      if (!error) {
        if (options && typeof options === "object" && options.all === true) {
          callback(null, address);
        } else {
          callback(null, address, family);
        }
        return;
      }

      if (!["ENOTFOUND", "EAI_AGAIN"].includes(error.code || "")) {
        callback(error);
        return;
      }

      try {
        const [v4, v6] = await Promise.allSettled([
          fallbackResolver.resolve4(hostname),
          fallbackResolver.resolve6(hostname)
        ]);
        const addresses: Array<{ address: string; family: 4 | 6 }> = [];
        if (v4.status === "fulfilled") {
          addresses.push(...v4.value.map(addr => ({ address: addr, family: 4 as const })));
        }
        if (v6.status === "fulfilled") {
          addresses.push(...v6.value.map(addr => ({ address: addr, family: 6 as const })));
        }
        if (addresses.length === 0) {
          callback(error);
          return;
        }
        if (options && typeof options === "object" && options.all === true) {
          callback(null, addresses);
        } else {
          callback(null, addresses[0].address, addresses[0].family);
        }
      } catch {
        callback(error);
      }
    });
  };
}

export function extractSafeActionDetail(params: Record<string, unknown>): string {
  return typeof params.path === "string"
    ? params.path
    : typeof params.command === "string"
      ? params.command
      : typeof params.query === "string"
        ? params.query
        : typeof params.url === "string"
          ? params.url
          : typeof params.selector === "string"
            ? params.selector
            : typeof params.text === "string"
              ? "[redacted]"
              : typeof params.key === "string"
                ? params.key
                : typeof params.title === "string"
                  ? params.title
                  : "";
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
