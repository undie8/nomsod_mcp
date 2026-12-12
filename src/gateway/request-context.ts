import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

export type McpToolsetName =
  | "cluster-context"
  | "device-info"
  | "filesystem"
  | "browser"
  | "desktop"
  | "commands-runtime"
  | "relay"
  | "support"
  | "ssh-targets";

const MCP_TOOLSET_ALIASES: Record<string, readonly McpToolsetName[]> = {
  core: ["cluster-context", "device-info", "filesystem", "commands-runtime"],
  slim: ["cluster-context", "device-info", "filesystem", "commands-runtime"],
  "cluster-context": ["cluster-context"],
  cluster: ["cluster-context"],
  context: ["cluster-context"],
  memory: ["cluster-context"],
  sessions: ["cluster-context"],
  "device-info": ["device-info"],
  device: ["device-info"],
  devices: ["device-info"],
  filesystem: ["filesystem"],
  files: ["filesystem"],
  fs: ["filesystem"],
  browser: ["browser"],
  web: ["browser"],
  desktop: ["desktop"],
  gui: ["desktop"],
  cua: ["desktop"],
  "commands-runtime": ["commands-runtime"],
  commands: ["commands-runtime"],
  cmd: ["commands-runtime"],
  shell: ["commands-runtime"],
  runtime: ["commands-runtime"],
  relay: ["relay"],
  relays: ["relay"],
  support: ["support"],
  "ssh-targets": ["ssh-targets"],
  ssh: ["ssh-targets"],
  admin: ["ssh-targets", "relay", "support"]
};

export function parseMcpToolsets(raw: string | string[] | null | undefined): Set<McpToolsetName> | null {
  if (!raw) return null;
  const rawList = Array.isArray(raw) ? raw.join(",") : raw;
  const tokens = rawList
    .split(/[,\s]+/)
    .map(t => t.trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) return null;
  if (tokens.includes("all") || tokens.includes("*")) return null;

  const selected = new Set<McpToolsetName>();
  for (const token of tokens) {
    const mapped = MCP_TOOLSET_ALIASES[token];
    if (mapped) {
      for (const name of mapped) selected.add(name);
    }
  }
  return selected.size > 0 ? selected : null;
}

export interface McpRequestContext {
  reqId?: string;
  accountEmail?: string;
  tokenKey?: string;
  toolsets?: Set<McpToolsetName> | null;
}

const mcpRequestContextStorage = new AsyncLocalStorage<McpRequestContext>();

export function runWithMcpRequestContext<T>(ctx: McpRequestContext, fn: () => T): T {
  const withReqId: McpRequestContext = ctx.reqId
    ? ctx
    : { ...ctx, reqId: randomBytes(4).toString("hex") };
  return mcpRequestContextStorage.run(withReqId, fn);
}

export function getMcpRequestContext(): McpRequestContext | undefined {
  return mcpRequestContextStorage.getStore();
}
