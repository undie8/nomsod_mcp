import { promises as fs } from "node:fs";
import path from "node:path";

function parseValue(raw: string): string {
  const value = raw.trim();

  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    const inner = value.slice(1, -1);
    return value.startsWith('"')
      ? inner.replace(/\\([nrt"\\])/g, (_m, ch: string) => {
          switch (ch) {
            case "n":
              return "\n";
            case "r":
              return "\r";
            case "t":
              return "\t";
            case '"':
              return '"';
            case "\\":
              return "\\";
            default:
              return ch;
          }
        })
      : inner;
  }

  const comment = value.search(/\s+#/);
  return comment >= 0 ? value.slice(0, comment).trimEnd() : value;
}

export async function readDotEnvFile(
  envFile?: string
): Promise<{ file: string; values: Record<string, string> } | undefined> {
  const file = envFile?.trim() || process.env.NOMSOD_ENV_FILE?.trim() || path.resolve(".env");

  let content: string;
  try {
    content = await fs.readFile(file, "utf8");
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code === "ENOENT") return undefined;
    throw error;
  }

  const values: Record<string, string> = {};
  for (const rawLine of content.replace(/^\uFEFF/, "").split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const equals = normalized.indexOf("=");
    if (equals <= 0) continue;

    const key = normalized.slice(0, equals).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;

    values[key] = parseValue(normalized.slice(equals + 1));
  }

  return { file, values };
}

export function stripNomsodEnvVars(env: NodeJS.ProcessEnv = process.env): string[] {
  const removed: string[] = [];
  for (const key of Object.keys(env)) {
    if (/^NOMSOD_/i.test(key)) {
      delete env[key];
      removed.push(key);
    }
  }
  return removed;
}

export async function loadDotEnv(): Promise<string | undefined> {
  const loaded = await readDotEnvFile();
  if (!loaded) return undefined;

  for (const [key, value] of Object.entries(loaded.values)) {
    if (process.env[key] !== undefined) continue;
    process.env[key] = value;
  }

  return loaded.file;
}

export interface AgentDotEnvLoadResult {
  file: string | undefined;
  isolatedMiniEnv: boolean;
  strippedKeys: string[];
}

/**
 * Loads `.env` for the agent guardian bootstrap. When the working directory's
 * own `.env` declares `NOMSOD_MINI_MODE=1` (or `true`), ignores any inherited
 * `NOMSOD_ENV_FILE`, strips all inherited `NOMSOD_*` variables from `env`, and
 * applies only Mini's local `.env` values so a parent Main runtime cannot bleed
 * ports, log directories, or cluster settings into Nomsod Mini.
 */
export async function loadAgentDotEnv(
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<AgentDotEnvLoadResult> {
  const env = options.env ?? process.env;
  const localEnvPath = path.resolve(options.cwd ?? process.cwd(), ".env");
  const localLoaded = await readDotEnvFile(localEnvPath);
  const localMiniMode = (localLoaded?.values.NOMSOD_MINI_MODE ?? "").trim().toLowerCase();

  if (localLoaded && (localMiniMode === "1" || localMiniMode === "true")) {
    const strippedKeys = stripNomsodEnvVars(env);
    for (const [key, value] of Object.entries(localLoaded.values)) {
      env[key] = value;
    }
    return { file: localLoaded.file, isolatedMiniEnv: true, strippedKeys };
  }

  const configuredPath = env.NOMSOD_ENV_FILE?.trim() || localEnvPath;
  const loaded =
    configuredPath === localEnvPath ? localLoaded : await readDotEnvFile(configuredPath);
  if (!loaded) {
    return { file: undefined, isolatedMiniEnv: false, strippedKeys: [] };
  }

  for (const [key, value] of Object.entries(loaded.values)) {
    if (env[key] !== undefined) continue;
    env[key] = value;
  }

  return { file: loaded.file, isolatedMiniEnv: false, strippedKeys: [] };
}
