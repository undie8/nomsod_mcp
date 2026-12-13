import { createRequire, syncBuiltinESMExports } from "node:module";

export const FORBIDDEN_WORKERS_ENV_PREFIXES = ["NOMSOD_WORKERS_"] as const;
export const FORBIDDEN_WORKERS_ENV_EXACT = [
  "WORKERS_DASHBOARD_TOKEN",
  "WORKERS_DASHBOARD_URL",
  "GEMINI_WORKERS_TOKEN",
  "GEMINI_WORKERS_URL"
] as const;

const CHILD_PROCESS_METHODS = [
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork"
] as const;

let spawnBlocked = false;

export class MiniRuntimeGuardError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "MiniRuntimeGuardError";
    this.code = code;
  }
}

export function findForbiddenWorkersEnvVars(
  env: Readonly<Record<string, string | undefined>> = process.env
): string[] {
  const exactSet = new Set<string>(FORBIDDEN_WORKERS_ENV_EXACT);
  const found: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || value.trim() === "") continue;
    if (
      exactSet.has(key) ||
      FORBIDDEN_WORKERS_ENV_PREFIXES.some(prefix => key.startsWith(prefix))
    ) {
      found.push(key);
    }
  }
  return found.sort();
}

/**
 * Fail-closed startup guard for `nomsod-mini`: aborts boot if any Workers proxy
 * or Workers token environment variable is populated. Logs only key names, never values.
 */
export function assertNoWorkersEnvVars(
  env: Readonly<Record<string, string | undefined>> = process.env
): void {
  const forbidden = findForbiddenWorkersEnvVars(env);
  if (forbidden.length > 0) {
    throw new MiniRuntimeGuardError(
      "ERR_MINI_WORKERS_ENV_FORBIDDEN",
      `Refusing to start nomsod-mini with Workers environment variable(s) set: ${forbidden.join(", ")}`
    );
  }
}

export function isMiniSpawnBlocked(): boolean {
  return spawnBlocked;
}

export function assertMiniSpawnAllowed(operation = "process spawn"): void {
  if (spawnBlocked) {
    throw new MiniRuntimeGuardError(
      "ERR_MINI_SPAWN_DISABLED",
      `${operation} is unconditionally disabled inside nomsod-mini`
    );
  }
}

function createDisabledCallable(label: string): () => never {
  return () => {
    throw new MiniRuntimeGuardError(
      "ERR_MINI_SPAWN_DISABLED",
      `${label} is unconditionally disabled inside nomsod-mini`
    );
  };
}

/**
 * Irreversibly marks the process as Mini-mode and replaces writable CommonJS
 * `node:child_process` entrypoints with throwing stubs to deter accidental or
 * transitive local command execution inside the shared multi-tenant container.
 * Call strictly from `src/bootstrap/mini.ts` (never from Main).
 */
export function installMiniSpawnGuard(): { patchedMethods: string[] } {
  spawnBlocked = true;
  const patchedMethods: string[] = [];
  const require = createRequire(import.meta.url);
  const cpMod = require("node:child_process") as Record<string, unknown>;
  for (const method of CHILD_PROCESS_METHODS) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(cpMod, method);
      if (!descriptor || descriptor.writable || descriptor.configurable) {
        Object.defineProperty(cpMod, method, {
          value: createDisabledCallable(`child_process.${method}`),
          writable: false,
          configurable: false,
          enumerable: true
        });
        patchedMethods.push(method);
      }
    } catch {
      // Ignore frozen module properties on locked-down runtimes; assertMiniSpawnAllowed remains active.
    }
  }
  try {
    const wtMod = require("node:worker_threads") as Record<string, unknown>;
    const wtDesc = Object.getOwnPropertyDescriptor(wtMod, "Worker");
    if (!wtDesc || wtDesc.writable || wtDesc.configurable) {
      Object.defineProperty(wtMod, "Worker", {
        value: createDisabledCallable("worker_threads.Worker"),
        writable: false,
        configurable: false,
        enumerable: true
      });
      patchedMethods.push("worker_threads.Worker");
    }
  } catch {
    // Ignore locked-down worker_threads exports.
  }
  try {
    syncBuiltinESMExports();
  } catch {
    // Ignore if runtime does not support syncing builtin ESM exports.
  }
  return { patchedMethods };
}
