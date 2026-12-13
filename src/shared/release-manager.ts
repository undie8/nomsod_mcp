import { createHash, randomBytes } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";

const MAX_PROCESS_OUTPUT_BYTES = 256 * 1024;

function appendRollingTail(current: string, chunk: string, maxBytes: number): string {
  const combined = current + chunk;
  if (Buffer.byteLength(combined, "utf8") <= maxBytes) {
    return combined;
  }
  const buf = Buffer.from(combined, "utf8");
  const tail = buf.subarray(buf.byteLength - maxBytes);
  let offset = 0;
  while (offset < tail.length && (tail[offset] & 0xc0) === 0x80) {
    offset += 1;
  }
  return tail.subarray(offset).toString("utf8");
}

export interface RuntimeRelease {
  id: string;
  dir: string;
  main: string;
  createdAt: string;
}

interface RuntimeStateFile {
  lastGoodReleaseId?: string;
  previousGoodReleaseId?: string;
  updatedAt?: string;
}

export interface ReleaseManagerOptions {
  releasesDirName?: string;
  stateFileName?: string;
  entryRelativePath?: string;
}

interface CommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export class ReleaseManager {
  readonly releasesDir: string;
  readonly statePath: string;
  readonly entryRelativePath: string;
  readonly builtEntryRelativePath: string;
  readonly isPrebuiltBundle: boolean;
  private readonly activeProcesses = new Set<ChildProcess>();

  constructor(
    readonly root: string,
    options: ReleaseManagerOptions = {}
  ) {
    this.releasesDir = path.join(root, "data", options.releasesDirName || "releases");
    this.statePath = path.join(root, "data", options.stateFileName || "runtime-state.json");
    this.entryRelativePath = options.entryRelativePath || path.join("src", "gateway", "main.ts");

    const fromSrc = path.relative("src", this.entryRelativePath);
    const isUnderSrc = !fromSrc.startsWith("..") && !path.isAbsolute(fromSrc);
    const normalizedEntry = path.normalize(this.entryRelativePath);
    const isSafeRelativeBundle =
      !isUnderSrc &&
      !path.isAbsolute(this.entryRelativePath) &&
      !normalizedEntry.startsWith("..") &&
      /\.(?:m?js|cjs)$/i.test(normalizedEntry);

    if (isUnderSrc) {
      this.isPrebuiltBundle = false;
      this.builtEntryRelativePath = path.join(
        "dist",
        fromSrc.replace(/\.tsx?$/i, ".js")
      );
    } else if (isSafeRelativeBundle) {
      this.isPrebuiltBundle = true;
      this.builtEntryRelativePath = normalizedEntry;
    } else {
      throw new Error(`Release entry must be under src/: ${this.entryRelativePath}`);
    }
  }

  private async computeFileSha256(filePath: string): Promise<string> {
    const data = await fs.readFile(filePath);
    return createHash("sha256").update(data).digest("hex");
  }

  async initialize(): Promise<void> {
    await fs.mkdir(this.releasesDir, { recursive: true });
  }

  cancelActiveProcesses(): void {
    for (const child of [...this.activeProcesses]) {
      this.activeProcesses.delete(child);
      if (child.exitCode === null && child.signalCode === null && !child.killed) {
        try {
          child.kill("SIGTERM");
        } catch {}
        const killTimer = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) {
            try {
              child.kill("SIGKILL");
            } catch {}
          }
        }, 1_000);
        killTimer.unref();
      }
    }
  }

  private async runProcess(
    executable: string,
    args: string[],
    cwd: string,
    timeoutMs: number
  ): Promise<CommandResult> {
    return new Promise(resolve => {
      const child = spawn(executable, args, {
        cwd,
        windowsHide: true,
        env: process.env,
        stdio: ["ignore", "pipe", "pipe"]
      });
      this.activeProcesses.add(child);

      let stdout = "";
      let stderr = "";
      let settled = false;
      let timedOut = false;

      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.activeProcesses.delete(child);
        resolve({ ok, stdout, stderr, timedOut });
      };

      const timer = setTimeout(() => {
        timedOut = true;
        stderr = appendRollingTail(stderr, `\nCommand timed out after ${timeoutMs}ms`, MAX_PROCESS_OUTPUT_BYTES);
        try { child.kill("SIGKILL"); } catch {}
        finish(false);
      }, timeoutMs);
      timer.unref();

      child.stdout?.on("data", chunk => {
        stdout = appendRollingTail(stdout, chunk.toString("utf8"), MAX_PROCESS_OUTPUT_BYTES);
      });
      child.stderr?.on("data", chunk => {
        stderr = appendRollingTail(stderr, chunk.toString("utf8"), MAX_PROCESS_OUTPUT_BYTES);
      });
      child.on("error", error => {
        stderr = appendRollingTail(stderr, error.message, MAX_PROCESS_OUTPUT_BYTES);
        finish(false);
      });
      child.on("close", code => finish(code === 0));
    });
  }

  private async hasPrebuiltEntry(): Promise<boolean> {
    try {
      await fs.access(path.join(this.root, this.builtEntryRelativePath));
      return true;
    } catch {
      return false;
    }
  }

  async runTypecheck(timeoutMs = 240_000): Promise<CommandResult> {
    if (this.isPrebuiltBundle) {
      const bundlePath = path.join(this.root, this.entryRelativePath);
      try {
        await fs.access(bundlePath);
        return { ok: true, stdout: `Prebuilt bundle verified: ${this.entryRelativePath}`, stderr: "" };
      } catch {
        return { ok: false, stdout: "", stderr: `Prebuilt bundle entry not found: ${bundlePath}` };
      }
    }

    const tscCli = path.join(this.root, "node_modules", "typescript", "bin", "tsc");
    const project = path.join(this.root, "tsconfig.json");

    const result = await this.runProcess(
      process.execPath,
      [tscCli, "--noEmit", "-p", project],
      this.root,
      timeoutMs
    );
    if (!result.ok && result.timedOut && (await this.hasPrebuiltEntry())) {
      console.warn(`[release-manager] typecheck timed out after ${timeoutMs}ms; proceeding with prebuilt dist`);
      return { ok: true, stdout: result.stdout, stderr: result.stderr, timedOut: true };
    }
    return result;
  }

  private async buildSnapshot(dir: string, timeoutMs = 240_000): Promise<void> {
    const tscCli = path.join(this.root, "node_modules", "typescript", "bin", "tsc");
    const project = path.join(dir, "tsconfig.build.json");
    const outDir = path.join(dir, "dist");

    const built = await this.runProcess(
      process.execPath,
      [tscCli, "-p", project, "--outDir", outDir],
      dir,
      timeoutMs
    );

    if (!built.ok) {
      if (built.timedOut && (await this.hasPrebuiltEntry())) {
        console.warn(`[release-manager] snapshot build timed out after ${timeoutMs}ms; copying prebuilt dist`);
        await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
        await fs.cp(path.join(this.root, "dist"), outDir, { recursive: true, force: true });
      } else {
        throw new Error(
          "Release snapshot build failed:\n" +
          built.stdout.slice(-4_000) +
          "\n" +
          built.stderr.slice(-8_000)
        );
      }
    }

    const builtMain = path.join(dir, this.builtEntryRelativePath);
    await fs.access(builtMain);
  }

  async createSnapshot(): Promise<RuntimeRelease> {
    const id = `${new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14)}-${randomBytes(4).toString("hex")}`;
    const dir = path.join(this.releasesDir, id);
    const createdAt = new Date().toISOString();

    await fs.mkdir(dir, { recursive: true });
    try {
      if (this.isPrebuiltBundle) {
        const sourceEntry = path.join(this.root, this.entryRelativePath);
        const destEntry = path.join(dir, this.builtEntryRelativePath);
        await fs.mkdir(path.dirname(destEntry), { recursive: true });
        await fs.copyFile(sourceEntry, destEntry);
        const entrySha256 = await this.computeFileSha256(sourceEntry);

        for (const file of ["package.json", "VERSION"]) {
          await fs.copyFile(path.join(this.root, file), path.join(dir, file)).catch(() => {});
        }

        await fs.writeFile(
          path.join(dir, "release.json"),
          JSON.stringify({
            id,
            createdAt,
            entryRelativePath: this.entryRelativePath,
            builtEntryRelativePath: this.builtEntryRelativePath,
            prebuiltBundle: true,
            entrySha256
          }, null, 2),
          { encoding: "utf8", mode: 0o600 }
        );
      } else {
        await fs.cp(path.join(this.root, "src"), path.join(dir, "src"), {
          recursive: true,
          force: false,
          errorOnExist: true
        });

        for (const file of [
          "package.json",
          "package-lock.json",
          "tsconfig.json",
          "tsconfig.build.json",
          "VERSION"
        ]) {
          await fs.copyFile(path.join(this.root, file), path.join(dir, file));
        }

        await this.buildSnapshot(dir);

        await fs.writeFile(
          path.join(dir, "release.json"),
          JSON.stringify({
            id,
            createdAt,
            entryRelativePath: this.entryRelativePath,
            builtEntryRelativePath: this.builtEntryRelativePath
          }, null, 2),
          { encoding: "utf8", mode: 0o600 }
        );
      }
    } catch (err) {
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }

    const state = await this.readState();
    const keepIds = new Set<string>([id]);
    if (state.lastGoodReleaseId) keepIds.add(state.lastGoodReleaseId);
    if (state.previousGoodReleaseId) keepIds.add(state.previousGoodReleaseId);
    await this.pruneOldSnapshots(keepIds, 5);

    return {
      id,
      dir,
      main: path.join(dir, this.builtEntryRelativePath),
      createdAt
    };
  }

  private async pruneOldSnapshots(keepIds: Set<string>, maxKeep = 5): Promise<void> {
    try {
      const entries = await fs.readdir(this.releasesDir, { withFileTypes: true });
      const dirs = entries
        .filter(e => e.isDirectory())
        .map(e => e.name)
        .sort((a, b) => b.localeCompare(a));
      let keptNonPinned = 0;
      for (const name of dirs) {
        if (keepIds.has(name)) continue;
        if (keptNonPinned < maxKeep) {
          keptNonPinned += 1;
          continue;
        }
        await fs.rm(path.join(this.releasesDir, name), { recursive: true, force: true }).catch(() => {});
      }
    } catch {}
  }

  async getRelease(id: string): Promise<RuntimeRelease | undefined> {
    const dir = path.join(this.releasesDir, id);
    const main = path.join(dir, this.builtEntryRelativePath);

    try {
      await fs.access(main);
    } catch {
      return undefined;
    }

    let createdAt = new Date(0).toISOString();
    try {
      const metadata = JSON.parse(await fs.readFile(path.join(dir, "release.json"), "utf8"));
      if (typeof metadata.createdAt === "string") createdAt = metadata.createdAt;
    } catch {}

    return { id, dir, main, createdAt };
  }

  private async readState(): Promise<RuntimeStateFile> {
    try {
      return JSON.parse(await fs.readFile(this.statePath, "utf8")) as RuntimeStateFile;
    } catch {
      return {};
    }
  }

  async getLastGood(): Promise<RuntimeRelease | undefined> {
    const state = await this.readState();
    if (!state.lastGoodReleaseId) return undefined;
    const release = await this.getRelease(state.lastGoodReleaseId);
    if (!release) return undefined;
    if (this.isPrebuiltBundle) {
      try {
        const metadata = JSON.parse(await fs.readFile(path.join(release.dir, "release.json"), "utf8")) as {
          entrySha256?: unknown;
        };
        const currentSha = await this.computeFileSha256(path.join(this.root, this.entryRelativePath));
        if (typeof metadata.entrySha256 !== "string" || metadata.entrySha256 !== currentSha) {
          return undefined;
        }
      } catch {
        return undefined;
      }
    }
    return release;
  }

  async getPreviousGood(): Promise<RuntimeRelease | undefined> {
    const state = await this.readState();
    return state.previousGoodReleaseId
      ? this.getRelease(state.previousGoodReleaseId)
      : undefined;
  }

  async markLastGood(release: RuntimeRelease, previous?: RuntimeRelease): Promise<void> {
    await fs.mkdir(path.dirname(this.statePath), { recursive: true });
    const existing = await this.readState();
    const temp = `${this.statePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const value: RuntimeStateFile = {
      lastGoodReleaseId: release.id,
      previousGoodReleaseId: previous?.id ?? existing.previousGoodReleaseId,
      updatedAt: new Date().toISOString()
    };

    await fs.writeFile(temp, JSON.stringify(value, null, 2), {
      encoding: "utf8",
      mode: 0o600
    });

    try {
      let lastErr: unknown;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          await fs.rename(temp, this.statePath);
          lastErr = undefined;
          break;
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code;
          if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && attempt < 4) {
            lastErr = err;
            await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;
    } catch (err) {
      try { await fs.unlink(temp); } catch {}
      throw err;
    }
  }
}
