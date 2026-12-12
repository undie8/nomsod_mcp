import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function isEphemeralSupportMode(): boolean {
  return process.env.NOMSOD_EPHEMERAL_SUPPORT === "true";
}

export function resolveAgentTempDir(): string {
  const configured = process.env.NOMSOD_EPHEMERAL_TMP_DIR?.trim();
  if (configured) {
    const resolved = path.resolve(configured);
    fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
    return resolved;
  }
  return os.tmpdir();
}
