import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants, createReadStream, createWriteStream, promises as fs, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  DEFAULT_MAX_READ_TEXT_BYTES,
  MAX_READ_TEXT_BYTES,
  readTextRangeStreaming,
  readUtf8TextFile,
  writeUtf8TextFile
} from "../shared/text-codec.js";
import { searchFiles } from "./search-helper.js";
import {
  DEFAULT_MAX_SHELL_OUTPUT_CHARS,
  buildScrubbedShellEnv,
  prepareShellInvocation,
  runShellCommand,
  truncateShellOutput
} from "./shell-helper.js";
import {
  applyFuzzyReplacement,
  assertSafeSystemWritePath,
  assertSafeTextWriteTarget,
  runFastSyntaxLint,
  type PatchMatchStrategy
} from "./file-safety-and-lint.js";
import { getProjectContext } from "./project-context.js";
import { readImageFile } from "./visual-helper.js";
import { browserManager } from "./browser-manager.js";
import { executeBrowserAction } from "./actions-browser.js";
import { executeDesktopAction } from "./actions-desktop.js";
import { cuaManager } from "./cua-helper.js";
import { executeWindowsAutoLogon } from "./windows-autologon.js";
import { captureFileBackup, listFileBackups, restoreFileBackup } from "./file-backup.js";
import { isEphemeralSupportMode, resolveAgentTempDir } from "./temp-dir.js";
import { executeSshTargetRpc, type SshTargetConnectionSpec } from "./ssh-target-runner.js";
import type { UpstreamMcpManager } from "./upstream-mcp-client.js";

let upstreamMcpManagerInstance: UpstreamMcpManager | null = null;
async function getUpstreamMcpManager(): Promise<UpstreamMcpManager> {
  if (isEphemeralSupportMode()) {
    throw new Error("Upstream MCP is disabled in Support Mode.");
  }
  if (!upstreamMcpManagerInstance) {
    const mod = await import("./upstream-mcp-client.js");
    upstreamMcpManagerInstance = new mod.UpstreamMcpManager();
  }
  return upstreamMcpManagerInstance;
}

export async function shutdownActions(): Promise<void> {
  await Promise.allSettled([
    Promise.resolve().then(() => upstreamMcpManagerInstance?.closeAll()),
    browserManager.close(),
    cuaManager.close()
  ]);
}

const execFileAsync = promisify(execFile);

import {
  asObject,
  parseNvidiaSmiOutput,
  parsePosixPsOutput,
  queryNvidiaGpus,
  renameWithRetry,
  requiredString,
  type GpuInfo,
  type ProcessEntry
} from "./system-info-helper.js";
export { parseNvidiaSmiOutput, parsePosixPsOutput, type GpuInfo, type ProcessEntry };

export async function executeAction(method: string, rawParams: unknown): Promise<unknown> {
  const params = asObject(rawParams);

  if (method.startsWith("browser.")) {
    return executeBrowserAction(method, params);
  }
  if (method.startsWith("desktop.") || method.startsWith("cua.")) {
    return executeDesktopAction(method, params);
  }

  switch (method) {
    case "system.info": {
      const gpus = await queryNvidiaGpus();
      return {
        hostname: os.hostname(),
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        cpuCores: os.cpus().length,
        memory: {
          totalBytes: os.totalmem(),
          freeBytes: os.freemem()
        },
        uptimeSeconds: os.uptime(),
        ...(gpus.length > 0 ? { gpus } : {})
      };
    }

    case "system.processes": {
      const sortBy = params.sortBy === "cpu" ? "cpu" : "memory";
      const rawLimit =
        typeof params.limit === "number" && Number.isFinite(params.limit)
          ? Math.trunc(params.limit)
          : 25;
      const limit = Math.min(Math.max(rawLimit, 1), 100);
      const filter = typeof params.filter === "string" ? params.filter.trim() : "";
      const filterLower = filter.toLowerCase();
      const isWin = process.platform === "win32";

      const all: ProcessEntry[] = [];

      if (isWin) {
        const psScript = [
          "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)",
          "$procs = Get-Process -ErrorAction SilentlyContinue | ForEach-Object {",
          "  try {",
          "    [PSCustomObject]@{",
          "      pid = $_.Id",
          "      name = $_.ProcessName",
          "      memoryMB = if ($null -ne $_.WorkingSet64) { [math]::Round(($_.WorkingSet64 / 1MB), 1) } else { 0 }",
          "      cpu = if ($null -ne $_.CPU) { [math]::Round($_.CPU, 2) } else { 0 }",
          "    }",
          "  } catch {}",
          "}",
          "@($procs) | ConvertTo-Json -Compress"
        ].join("\n");

        const { stdout } = await execFileAsync(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-Command", psScript],
          { windowsHide: true, timeout: 15_000, maxBuffer: 4 * 1024 * 1024 }
        );
        const trimmed = stdout.trim();
        if (trimmed) {
          const parsed = JSON.parse(trimmed) as ProcessEntry | ProcessEntry[];
          const rows = Array.isArray(parsed) ? parsed : [parsed];
          for (const row of rows) {
            if (!row || typeof row.pid !== "number" || typeof row.name !== "string") continue;
            all.push({
              pid: row.pid,
              name: row.name,
              memoryMB: typeof row.memoryMB === "number" && Number.isFinite(row.memoryMB) ? row.memoryMB : 0,
              cpu: typeof row.cpu === "number" && Number.isFinite(row.cpu) ? row.cpu : 0
            });
          }
        }
      } else {
        const { stdout } = await execFileAsync(
          "ps",
          ["-axo", "pid=,rss=,%cpu=,comm="],
          {
            timeout: 15_000,
            maxBuffer: 4 * 1024 * 1024,
            env: { ...process.env, LC_NUMERIC: "C" }
          }
        );
        all.push(...parsePosixPsOutput(stdout));
      }

      const filtered = filterLower
        ? all.filter(p => p.name.toLowerCase().includes(filterLower))
        : all;

      filtered.sort((a, b) => {
        if (sortBy === "cpu") {
          return b.cpu - a.cpu || b.memoryMB - a.memoryMB || a.pid - b.pid;
        }
        return b.memoryMB - a.memoryMB || b.cpu - a.cpu || a.pid - b.pid;
      });

      return {
        platform: process.platform,
        sortBy,
        limit,
        filter: filter || undefined,
        memoryMetric: isWin ? "WorkingSet" : "RSS",
        cpuMetric: isWin ? "cpuSeconds" : "cpuPercent",
        totalProcesses: all.length,
        totalMatched: filtered.length,
        processes: filtered.slice(0, limit)
      };
    }

    case "fs.list": {
      const target = requiredString(params, "path");
      const pattern = typeof params.pattern === "string" && params.pattern.trim()
        ? params.pattern.trim().toLowerCase()
        : "";
      const limit = typeof params.limit === "number" && Number.isFinite(params.limit)
        ? Math.min(Math.max(Math.trunc(params.limit), 1), 2000)
        : 500;
      const offset = typeof params.offset === "number" && Number.isFinite(params.offset)
        ? Math.max(Math.trunc(params.offset), 0)
        : 0;

      const rawEntries = await fs.readdir(target, { withFileTypes: true });
      const filtered = pattern
        ? rawEntries.filter(e => e.name.toLowerCase().includes(pattern))
        : rawEntries;
      filtered.sort((a, b) => a.name.localeCompare(b.name));
      const page = filtered.slice(offset, offset + limit);

      const STAT_CONCURRENCY = 16;
      const results: Array<{ name: string; type: string; size: number | null; modifiedAt: string | null }> =
        new Array(page.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < page.length) {
          const idx = cursor++;
          const entry = page[idx];
          const full = path.join(target, entry.name);
          let stat: Stats | undefined;
          try {
            stat = await fs.stat(full);
          } catch {
            try {
              stat = await fs.lstat(full);
            } catch {}
          }
          results[idx] = {
            name: entry.name,
            type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
            size: stat?.size ?? null,
            modifiedAt: stat?.mtime?.toISOString() ?? null
          };
        }
      };
      await Promise.all(
        Array.from({ length: Math.min(STAT_CONCURRENCY, Math.max(page.length, 1)) }, () => worker())
      );
      return results;
    }

    case "fs.read": {
      const target = requiredString(params, "path");
      const maxBytes =
        typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes)
          ? Math.min(Math.max(Math.trunc(params.maxBytes), 1024), MAX_READ_TEXT_BYTES)
          : DEFAULT_MAX_READ_TEXT_BYTES;
      const text = await readUtf8TextFile(target, { maxBytes });
      return {
        path: target,
        encoding: "utf-8",
        bom: text.hadBom,
        sha256: text.sha256,
        bytes: text.bytes,
        content: text.content
      };
    }

    case "fs.read_range": {
      const target = requiredString(params, "path");
      const startLine = typeof params.startLine === "number" ? Math.trunc(params.startLine) : 1;
      const maxLines = typeof params.maxLines === "number" ? Math.trunc(params.maxLines) : 200;
      const allowLossyUtf8 = params.allowLossyUtf8 === true;
      const range = await readTextRangeStreaming(target, {
        startLine,
        maxLines,
        allowLossyUtf8
      });

      return {
        path: target,
        encoding: "utf-8",
        bom: range.hadBom,
        sha256: range.sha256,
        bytes: range.bytes,
        totalLines: range.totalLines,
        startLine: range.startLine,
        endLine: range.endLine,
        linesReturned: range.linesReturned,
        complete: range.complete,
        ...(range.lossyUtf8 ? { lossyUtf8: true } : {}),
        lines: range.lines
      };
    }

    case "fs.patch": {
      const target = requiredString(params, "path");
      assertSafeTextWriteTarget(target);
      const expectedSha256 = requiredString(params, "expectedSha256");
      const fuzzyMatch = params.fuzzyMatch === true;
      const lint = params.lint === true;
      if (!Array.isArray(params.replacements) || params.replacements.length === 0) {
        throw new Error("replacements must be a non-empty array");
      }

      const current = await readUtf8TextFile(target, { maxBytes: 16 * 1024 * 1024 });
      if (current.sha256 !== expectedSha256) {
        throw new Error(
          `File changed since it was read: ${target}. Expected SHA-256 ${expectedSha256}, got ${current.sha256}.`
        );
      }

      let content = current.content;
      const fileHasCrlf = content.includes("\r\n");
      let lineEndingNormalized = false;
      const matchStrategies = new Set<PatchMatchStrategy>();
      const applied: Array<{ oldText: string; expectedOccurrences: number; actualOccurrences: number }> = [];

      for (const raw of params.replacements) {
        const replacement = asObject(raw);
        const oldText = requiredString(replacement, "oldText");
        const newText = typeof replacement.newText === "string"
          ? replacement.newText
          : (() => { throw new Error("newText is required"); })();
        const expectedOccurrences = typeof replacement.expectedOccurrences === "number"
          ? Math.trunc(replacement.expectedOccurrences)
          : 1;

        if (expectedOccurrences < 1) throw new Error("expectedOccurrences must be >= 1");

        let effectiveOldText = oldText;
        let effectiveNewText = newText;
        let actualOccurrences = content.split(effectiveOldText).length - 1;

        if (actualOccurrences === 0) {
          if (fileHasCrlf && oldText.includes("\n") && !oldText.includes("\r\n")) {
            const crlfOldText = oldText.replace(/\r?\n/g, "\r\n");
            const crlfMatches = content.split(crlfOldText).length - 1;
            if (crlfMatches > 0) {
              effectiveOldText = crlfOldText;
              effectiveNewText = newText.replace(/\r?\n/g, "\r\n");
              actualOccurrences = crlfMatches;
              lineEndingNormalized = true;
            }
          } else if (!fileHasCrlf && oldText.includes("\r\n")) {
            const lfOldText = oldText.replace(/\r\n/g, "\n");
            const lfMatches = content.split(lfOldText).length - 1;
            if (lfMatches > 0) {
              effectiveOldText = lfOldText;
              effectiveNewText = newText.replace(/\r\n/g, "\n");
              actualOccurrences = lfMatches;
              lineEndingNormalized = true;
            }
          }
        } else if (fileHasCrlf && effectiveNewText.includes("\n") && !effectiveNewText.includes("\r\n")) {
          effectiveNewText = effectiveNewText.replace(/\r?\n/g, "\r\n");
          lineEndingNormalized = true;
        }

        if (actualOccurrences !== expectedOccurrences && fuzzyMatch) {
          const normalizedNewText =
            fileHasCrlf && newText.includes("\n") && !newText.includes("\r\n")
              ? newText.replace(/\r?\n/g, "\r\n")
              : !fileHasCrlf && newText.includes("\r\n")
                ? newText.replace(/\r\n/g, "\n")
                : newText;
          const fuzzy = applyFuzzyReplacement(content, oldText, normalizedNewText, expectedOccurrences);
          if (fuzzy) {
            content = fuzzy.content;
            matchStrategies.add(fuzzy.strategy);
            applied.push({
              oldText,
              expectedOccurrences,
              actualOccurrences: fuzzy.actualOccurrences
            });
            continue;
          }
        }

        if (actualOccurrences !== expectedOccurrences) {
          throw new Error(
            `Patch occurrence mismatch for ${target}: expected ${expectedOccurrences}, found ${actualOccurrences}.`
          );
        }

        content = content.split(effectiveOldText).join(effectiveNewText);
        matchStrategies.add("exact");
        applied.push({ oldText: effectiveOldText, expectedOccurrences, actualOccurrences });
      }

      const backup = await captureFileBackup(target, "fs.patch");
      const result = await writeUtf8TextFile(target, content, {
        expectedSha256,
        preserveBom: true
      });
      const lintResult = lint ? await runFastSyntaxLint(target, content) : null;
      const nonExactStrategies = [...matchStrategies].filter(s => s !== "exact");

      return {
        ...result,
        replacementsApplied: applied.length,
        ...(backup ? { backupId: backup.backupId } : {}),
        ...(lineEndingNormalized ? { lineEndingNormalized: true } : {}),
        ...(nonExactStrategies.length > 0 ? { matchStrategies: nonExactStrategies } : {}),
        ...(lintResult ? { lint: lintResult } : {})
      };
    }

    case "fs.write": {
      const target = requiredString(params, "path");
      assertSafeTextWriteTarget(target);
      const content = typeof params.content === "string" ? params.content : (() => { throw new Error("content is required"); })();
      const expectedSha256 = typeof params.expectedSha256 === "string" && params.expectedSha256
        ? params.expectedSha256
        : undefined;
      const lint = params.lint === true;

      let exists = false;
      try {
        const st = await fs.lstat(target);
        if (st.isSymbolicLink() || st.isDirectory()) {
          throw new Error(`Refusing to write text file to symlink or directory: ${target}`);
        }
        exists = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw err;
        }
      }

      if (exists && !expectedSha256) {
        throw new Error(
          "Refusing to overwrite an existing text file without expectedSha256. " +
          "Read the file first and pass its sha256 back when writing."
        );
      }

      const backup = exists ? await captureFileBackup(target, "fs.write") : null;
      const written = await writeUtf8TextFile(target, content, { expectedSha256, preserveBom: true });
      const lintResult = lint ? await runFastSyntaxLint(target, content) : null;
      return {
        ...written,
        ...(backup ? { backupId: backup.backupId } : {}),
        ...(lintResult ? { lint: lintResult } : {})
      };
    }

    case "fs.list_backups": {
      const targetPath = typeof params.path === "string" && params.path ? params.path : undefined;
      const limit = typeof params.limit === "number" ? params.limit : undefined;
      return listFileBackups({ path: targetPath, limit });
    }

    case "fs.restore_backup": {
      const backupId = requiredString(params, "backupId");
      const targetPath = typeof params.targetPath === "string" && params.targetPath ? params.targetPath : undefined;
      return restoreFileBackup(backupId, { targetPath });
    }

    case "fs.read_chunk": {
      const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
      const MAX_CHUNK_BYTES = 512 * 1024;
      const target = path.resolve(requiredString(params, "path"));
      const offset = typeof params.offset === "number" && Number.isFinite(params.offset)
        ? Math.max(0, Math.trunc(params.offset))
        : 0;
      const length = typeof params.length === "number" && Number.isFinite(params.length)
        ? Math.min(Math.max(Math.trunc(params.length), 1), MAX_CHUNK_BYTES)
        : MAX_CHUNK_BYTES;

      const stat = await fs.lstat(target);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        throw new Error(`Source must be a regular file (not a symlink or directory): ${target}`);
      }
      if (stat.size > MAX_TRANSFER_BYTES) {
        throw new Error(`File exceeds maximum transfer size of ${MAX_TRANSFER_BYTES} bytes (${stat.size} bytes).`);
      }

      const toRead = Math.min(length, Math.max(0, stat.size - offset));
      const buf = Buffer.allocUnsafe(toRead);
      if (toRead > 0) {
        const fh = await fs.open(target, "r");
        try {
          const { bytesRead } = await fh.read(buf, 0, toRead, offset);
          if (bytesRead !== toRead) {
            throw new Error(`Short read at offset ${offset}: expected ${toRead}, got ${bytesRead}`);
          }
        } finally {
          await fh.close();
        }
      }

      const nextOffset = offset + toRead;
      const eof = nextOffset >= stat.size;
      let fileSha256: string | undefined;
      if (offset === 0) {
        const hash = createHash("sha256");
        const fullHandle = await fs.open(target, "r");
        try {
          const hBuf = Buffer.allocUnsafe(256 * 1024);
          let pos = 0;
          while (pos < stat.size) {
            const { bytesRead } = await fullHandle.read(hBuf, 0, hBuf.length, pos);
            if (bytesRead <= 0) break;
            hash.update(hBuf.subarray(0, bytesRead));
            pos += bytesRead;
          }
        } finally {
          await fullHandle.close();
        }
        fileSha256 = hash.digest("hex");
      }

      return {
        path: target,
        offset,
        bytesRead: toRead,
        nextOffset,
        totalBytes: stat.size,
        eof,
        dataBase64: buf.toString("base64"),
        ...(fileSha256 ? { fileSha256 } : {})
      };
    }

    case "fs.write_chunk": {
      const MAX_TRANSFER_BYTES = 100 * 1024 * 1024;
      const rawTarget = requiredString(params, "path");
      assertSafeSystemWritePath(rawTarget);
      const target = path.resolve(rawTarget);
      assertSafeSystemWritePath(target);
      const tempId = requiredString(params, "tempId");
      if (!/^[a-z0-9]{8,48}$/i.test(tempId)) {
        throw new Error(`Invalid transfer tempId: ${tempId}`);
      }
      const offset = typeof params.offset === "number" && Number.isFinite(params.offset)
        ? Math.max(0, Math.trunc(params.offset))
        : 0;
      const totalBytes = typeof params.totalBytes === "number" && Number.isFinite(params.totalBytes)
        ? Math.max(0, Math.trunc(params.totalBytes))
        : 0;
      if (totalBytes > MAX_TRANSFER_BYTES) {
        throw new Error(`Transfer exceeds maximum size of ${MAX_TRANSFER_BYTES} bytes.`);
      }
      const dataBase64 = typeof params.dataBase64 === "string" ? params.dataBase64 : "";
      const overwrite = params.overwrite === true;
      const finalize = params.finalize === true;
      const expectedFileSha256 =
        typeof params.expectedFileSha256 === "string" && params.expectedFileSha256
          ? params.expectedFileSha256.trim().toLowerCase()
          : undefined;

      const targetDir = path.dirname(target);
      const tempPath = path.join(targetDir, `.nomsod-xfer-${tempId}.tmp`);
      if (params.abort === true) {
        await fs.unlink(tempPath).catch(() => undefined);
        return {
          ok: true,
          aborted: true
        };
      }
      await fs.mkdir(targetDir, { recursive: true });

      if (offset === 0) {
        let destExists = false;
        try {
          const st = await fs.lstat(target);
          if (st.isSymbolicLink() || st.isDirectory()) {
            throw new Error(`Refusing to overwrite directory or symlink: ${target}`);
          }
          destExists = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        if (destExists && !overwrite) {
          throw new Error(
            `Target file already exists: ${target}. Pass overwrite=true to replace it.`
          );
        }
        await fs.writeFile(tempPath, Buffer.alloc(0));
      }

      const chunk = dataBase64 ? Buffer.from(dataBase64, "base64") : Buffer.alloc(0);
      if (offset + chunk.length > MAX_TRANSFER_BYTES) {
        await fs.unlink(tempPath).catch(() => undefined);
        throw new Error(`Transfer exceeds maximum size of ${MAX_TRANSFER_BYTES} bytes.`);
      }

      if (chunk.length > 0) {
        const fh = await fs.open(tempPath, "r+");
        try {
          const { bytesWritten } = await fh.write(chunk, 0, chunk.length, offset);
          if (bytesWritten !== chunk.length) {
            throw new Error(`Short write at offset ${offset}: expected ${chunk.length}, wrote ${bytesWritten}`);
          }
        } finally {
          await fh.close();
        }
      }

      if (!finalize) {
        return {
          ok: true,
          finalized: false,
          bytesWritten: offset + chunk.length
        };
      }

      try {
        const tmpStat = await fs.lstat(tempPath);
        if (tmpStat.size !== totalBytes) {
          throw new Error(
            `Transfer size mismatch: expected ${totalBytes} bytes, got ${tmpStat.size} bytes.`
          );
        }

        const hash = createHash("sha256");
        const fh = await fs.open(tempPath, "r");
        try {
          const hBuf = Buffer.allocUnsafe(256 * 1024);
          let pos = 0;
          while (pos < tmpStat.size) {
            const { bytesRead } = await fh.read(hBuf, 0, hBuf.length, pos);
            if (bytesRead <= 0) break;
            hash.update(hBuf.subarray(0, bytesRead));
            pos += bytesRead;
          }
        } finally {
          await fh.close();
        }
        const actualSha256 = hash.digest("hex");

        if (expectedFileSha256 && actualSha256 !== expectedFileSha256) {
          throw new Error(
            `Transfer SHA-256 mismatch: expected ${expectedFileSha256}, got ${actualSha256}.`
          );
        }

        let targetExistsNow = false;
        try {
          const targetStat = await fs.lstat(target);
          if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
            throw new Error(`Refusing to overwrite directory or symlink: ${target}`);
          }
          targetExistsNow = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        if (targetExistsNow && !overwrite) {
          throw new Error(
            `Target file already exists: ${target}. Pass overwrite=true to replace it.`
          );
        }

        const backup = targetExistsNow && overwrite ? await captureFileBackup(target, "fs.transfer") : null;
        await renameWithRetry(tempPath, target);
        return {
          ok: true,
          finalized: true,
          path: target,
          bytes: tmpStat.size,
          sha256: actualSha256,
          ...(backup ? { backupId: backup.backupId } : {})
        };
      } catch (err) {
        await fs.unlink(tempPath).catch(() => undefined);
        throw err;
      }
    }

    case "fs.write_binary": {
      const MAX_BINARY_WRITE_BYTES = 100 * 1024 * 1024;
      const maxBytes =
        typeof params.maxBytes === "number" && Number.isFinite(params.maxBytes)
          ? Math.min(Math.max(Math.trunc(params.maxBytes), 1), MAX_BINARY_WRITE_BYTES)
          : MAX_BINARY_WRITE_BYTES;
      const hasBase64 = params.contentBase64 !== undefined;
      const hasSourceUrl = params.sourceUrl !== undefined;
      if (hasBase64 && hasSourceUrl) {
        throw new Error("Provide either contentBase64 or sourceUrl, not both");
      }
      if (!hasBase64 && !hasSourceUrl) {
        throw new Error("Either contentBase64 or sourceUrl is required");
      }

      const isTemp = params.temp === true;
      const append = params.append === true;
      const overwrite = params.overwrite !== false;
      const expectedSha256 =
        typeof params.expectedSha256 === "string" && params.expectedSha256.trim().length > 0
          ? params.expectedSha256.trim().toLowerCase()
          : undefined;
      if (expectedSha256 && !/^[a-f0-9]{64}$/.test(expectedSha256)) {
        throw new Error("expectedSha256 must be a 64-character lowercase hex SHA-256 digest");
      }

      let parsedSourceUrl: URL | undefined;
      if (hasSourceUrl) {
        if (append) {
          throw new Error("append=true is not supported with sourceUrl");
        }
        if (typeof params.sourceUrl !== "string" || params.sourceUrl.trim().length === 0) {
          throw new Error("sourceUrl must be a non-empty http:// or https:// URL");
        }
        try {
          parsedSourceUrl = new URL(params.sourceUrl.trim());
        } catch {
          throw new Error(`Invalid sourceUrl: ${params.sourceUrl}`);
        }
        if (parsedSourceUrl.protocol !== "http:" && parsedSourceUrl.protocol !== "https:") {
          throw new Error(`sourceUrl must use http:// or https:// protocol (got ${parsedSourceUrl.protocol})`);
        }
      }

      let target: string;
      let ttlMinutes = 60;
      if (typeof params.path === "string" && params.path.trim().length > 0) {
        const rawPath = params.path.trim();
        assertSafeSystemWritePath(rawPath);
        target = path.resolve(rawPath);
      } else if (isTemp) {
        if (append) {
          throw new Error("append=true requires an explicit path");
        }
        const uploadDir = path.join(resolveAgentTempDir(), "nomsod-uploads");
        await fs.mkdir(uploadDir, { recursive: true, mode: 0o700 });
        if (process.platform !== "win32") {
          await fs.chmod(uploadDir, 0o700).catch(() => undefined);
        }
        ttlMinutes =
          typeof params.ttlMinutes === "number" && Number.isFinite(params.ttlMinutes)
            ? Math.min(Math.max(Math.trunc(params.ttlMinutes), 1), 1440)
            : 60;
        const nowMs = Date.now();
        try {
          const entries = await fs.readdir(uploadDir);
          for (const entry of entries) {
            const full = path.join(uploadDir, entry);
            try {
              if (entry.endsWith(".meta.json")) {
                const payloadPath = full.slice(0, -".meta.json".length);
                const payloadExists = await fs.lstat(payloadPath).then(() => true, () => false);
                if (!payloadExists) {
                  await fs.unlink(full).catch(() => undefined);
                }
                continue;
              }
              const st = await fs.lstat(full);
              if (!st.isFile()) continue;
              const metaPath = `${full}.meta.json`;
              let expiresAtMs = st.mtimeMs + Math.max(ttlMinutes, 60) * 60_000;
              try {
                const metaRaw = await fs.readFile(metaPath, "utf8");
                const parsedMeta = JSON.parse(metaRaw) as { expiresAtMs?: unknown };
                if (typeof parsedMeta.expiresAtMs === "number" && Number.isFinite(parsedMeta.expiresAtMs)) {
                  expiresAtMs = parsedMeta.expiresAtMs;
                }
              } catch {
                // No readable sidecar; use fallback mtime cutoff
              }
              if (nowMs >= expiresAtMs) {
                await fs.unlink(full).catch(() => undefined);
                await fs.unlink(metaPath).catch(() => undefined);
              }
            } catch {}
          }
        } catch {}

        let urlDerivedName = "";
        if (parsedSourceUrl) {
          try {
            const base = path.posix.basename(decodeURIComponent(parsedSourceUrl.pathname));
            if (base && base !== "/" && base !== "." && base !== "..") {
              urlDerivedName = base;
            }
          } catch {}
        }
        const preferredName =
          typeof params.filename === "string" && params.filename.trim().length > 0
            ? params.filename.trim()
            : urlDerivedName;
        const rawFilename =
          preferredName.length > 0
            ? path.basename(preferredName).replace(/[^A-Za-z0-9._-]/g, "_")
            : "upload.bin";
        const safeFilename = rawFilename.length > 0 ? rawFilename.slice(-80) : "upload.bin";
        const suffix = `${Date.now()}-${randomBytes(8).toString("hex")}`;
        target = path.join(uploadDir, `${suffix}-${safeFilename}`);
      } else {
        throw new Error("path is required unless temp=true");
      }

      assertSafeSystemWritePath(target);
      await fs.mkdir(path.dirname(target), { recursive: true });

      let destExists = false;
      let existingSize = 0;
      try {
        const st = await fs.lstat(target);
        if (st.isSymbolicLink() || st.isDirectory()) {
          throw new Error(`Refusing to write to directory or symlink: ${target}`);
        }
        destExists = true;
        existingSize = st.size;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }

      if (parsedSourceUrl) {
        if (destExists && !overwrite) {
          throw new Error(`Target file already exists: ${target}. Pass overwrite=true to replace it.`);
        }
        const timeoutMs =
          typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
            ? Math.min(Math.max(Math.trunc(params.timeoutMs), 1000), 300_000)
            : 120_000;
        const response = await fetch(parsedSourceUrl.toString(), {
          redirect: "follow",
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error(`Failed to download sourceUrl: HTTP ${response.status} ${response.statusText}`);
        }
        const contentLengthHeader = response.headers.get("content-length");
        if (contentLengthHeader) {
          const declaredSize = Number(contentLengthHeader);
          if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
            await response.body?.cancel().catch(() => undefined);
            throw new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
          }
        }
        const contentType = response.headers.get("content-type")?.split(";")[0]?.trim() || undefined;
        const tmpSibling = `${target}.nomsod-bin-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`;
        const hash = createHash("sha256");
        let bytesWritten = 0;
        const ws = createWriteStream(tmpSibling);
        let streamError: Error | null = null;
        ws.on("error", err => {
          if (!streamError) streamError = err;
        });
        try {
          if (response.body) {
            const reader = response.body.getReader();
            try {
              while (true) {
                if (streamError) throw streamError;
                const { done, value } = await reader.read();
                if (done) break;
                if (!value || value.byteLength === 0) continue;
                bytesWritten += value.byteLength;
                if (bytesWritten > maxBytes) {
                  await reader.cancel().catch(() => undefined);
                  throw new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
                }
                hash.update(value);
                if (streamError) throw streamError;
                if (!ws.write(value)) {
                  await new Promise<void>((resolve, reject) => {
                    if (streamError) {
                      reject(streamError);
                      return;
                    }
                    const onDrain = () => {
                      ws.off("error", onErr);
                      resolve();
                    };
                    const onErr = (e: Error) => {
                      ws.off("drain", onDrain);
                      reject(e);
                    };
                    ws.once("drain", onDrain);
                    ws.once("error", onErr);
                  });
                }
              }
            } finally {
              reader.releaseLock();
            }
          }
          if (streamError) throw streamError;
          await new Promise<void>((resolve, reject) => {
            if (streamError) {
              reject(streamError);
              return;
            }
            const onErr = (e: Error) => reject(e);
            ws.once("error", onErr);
            ws.end(() => {
              ws.off("error", onErr);
              if (streamError) reject(streamError);
              else resolve();
            });
          });

          const actualSha256 = hash.digest("hex");
          if (expectedSha256 && actualSha256 !== expectedSha256) {
            throw new Error(`Binary write SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}. Verify expectedSha256 matches the exact decoded binary bytes.`);
          }

          let targetExistsNow = false;
          try {
            const targetStat = await fs.lstat(target);
            if (targetStat.isSymbolicLink() || targetStat.isDirectory()) {
              throw new Error(`Refusing to write to directory or symlink: ${target}`);
            }
            targetExistsNow = true;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
          }
          if (targetExistsNow && !overwrite) {
            throw new Error(`Target file already exists: ${target}. Pass overwrite=true to replace it.`);
          }

          const backup = targetExistsNow && overwrite ? await captureFileBackup(target, "fs.write") : null;
          await renameWithRetry(tmpSibling, target);
          if (isTemp) {
            const metaPath = `${target}.meta.json`;
            await fs.writeFile(
              metaPath,
              JSON.stringify({ expiresAtMs: Date.now() + ttlMinutes * 60_000 }),
              "utf8"
            ).catch(() => undefined);
          }
          return {
            ok: true,
            path: target,
            bytesWritten,
            totalBytes: bytesWritten,
            sha256: actualSha256,
            temp: isTemp,
            appended: false,
            sourceUrl: parsedSourceUrl.toString(),
            ...(contentType ? { contentType } : {}),
            ...(backup ? { backupId: backup.backupId } : {})
          };
        } catch (err) {
          await new Promise<void>(resolve => {
            if (ws.closed || ws.destroyed) {
              resolve();
              return;
            }
            ws.once("close", () => resolve());
            ws.destroy();
          });
          await fs.unlink(tmpSibling).catch(() => undefined);
          throw err;
        }
      }

      if (typeof params.contentBase64 !== "string") {
        throw new Error("contentBase64 must be a string");
      }
      const rawBase64 = params.contentBase64.trim();
      const cleanedBase64 = rawBase64.replace(/^data:[^;]+;base64,/i, "").replace(/\s+/g, "");
      if (
        cleanedBase64.length > 0 &&
        (cleanedBase64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanedBase64))
      ) {
        throw new Error(
          "contentBase64 is not valid base64. Pass raw base64 (or a data:...;base64, URI) without non-base64 characters or unpadded length."
        );
      }
      const chunk = cleanedBase64.length > 0 ? Buffer.from(cleanedBase64, "base64") : Buffer.alloc(0);

      if (append) {
        if (existingSize + chunk.length > maxBytes) {
          throw new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
        }
        if (process.platform !== "win32") {
          const flags =
            fsConstants.O_WRONLY |
            fsConstants.O_APPEND |
            fsConstants.O_CREAT |
            (fsConstants.O_NOFOLLOW ?? 0);
          const fh = await fs.open(target, flags, 0o600);
          try {
            let offset = 0;
            while (offset < chunk.length) {
              const { bytesWritten } = await fh.write(chunk, offset, chunk.length - offset);
              if (bytesWritten <= 0) break;
              offset += bytesWritten;
            }
          } finally {
            await fh.close();
          }
        } else {
          await fs.appendFile(target, chunk);
        }
        const totalBytes = existingSize + chunk.length;
        const actualSha256 = await new Promise<string>((resolve, reject) => {
          const hash = createHash("sha256");
          const stream = createReadStream(target);
          stream.on("data", (data) => hash.update(data));
          stream.on("error", reject);
          stream.on("end", () => resolve(hash.digest("hex")));
        });
        if (expectedSha256 && actualSha256 !== expectedSha256) {
          if (destExists) {
            await fs.truncate(target, existingSize).catch(() => undefined);
          } else {
            await fs.unlink(target).catch(() => undefined);
          }
          throw new Error(`Binary write SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}. Verify expectedSha256 matches the exact decoded binary bytes.`);
        }
        return {
          ok: true,
          path: target,
          bytesWritten: chunk.length,
          totalBytes,
          sha256: actualSha256,
          temp: isTemp,
          appended: true
        };
      }

      if (destExists && !overwrite) {
        throw new Error(`Target file already exists: ${target}. Pass overwrite=true to replace it.`);
      }
      if (chunk.length > maxBytes) {
        throw new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
      }

      const actualSha256 = createHash("sha256").update(chunk).digest("hex");
      if (expectedSha256 && actualSha256 !== expectedSha256) {
        throw new Error(`Binary write SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}. Verify expectedSha256 matches the exact decoded binary bytes.`);
      }

      const backup = destExists ? await captureFileBackup(target, "fs.write") : null;
      const tmpSibling = `${target}.nomsod-bin-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`;
      try {
        await fs.writeFile(tmpSibling, chunk);
        await renameWithRetry(tmpSibling, target);
        if (isTemp) {
          const metaPath = `${target}.meta.json`;
          await fs.writeFile(
            metaPath,
            JSON.stringify({ expiresAtMs: Date.now() + ttlMinutes * 60_000 }),
            "utf8"
          ).catch(() => undefined);
        }
      } catch (err) {
        await fs.unlink(tmpSibling).catch(() => undefined);
        throw err;
      }

      return {
        ok: true,
        path: target,
        bytesWritten: chunk.length,
        totalBytes: chunk.length,
        sha256: actualSha256,
        temp: isTemp,
        appended: false,
        ...(backup ? { backupId: backup.backupId } : {})
      };
    }

    case "fs.read_multiple": {
      if (!Array.isArray(params.paths) || params.paths.length === 0 || params.paths.length > 20) {
        throw new Error("paths must be a non-empty array of 1 to 20 file paths");
      }
      const targetPaths: string[] = [];
      for (const item of params.paths) {
        if (typeof item !== "string" || item.trim().length === 0) {
          throw new Error("paths must contain only non-empty strings");
        }
        targetPaths.push(item);
      }

      const maxBytesPerFile =
        typeof params.maxBytesPerFile === "number" && Number.isFinite(params.maxBytesPerFile)
          ? Math.min(Math.max(Math.trunc(params.maxBytesPerFile), 1024), 262_144)
          : 65_536;
      const maxTotalBytes =
        typeof params.maxTotalBytes === "number" && Number.isFinite(params.maxTotalBytes)
          ? Math.min(Math.max(Math.trunc(params.maxTotalBytes), 4096), 524_288)
          : 262_144;

      let succeeded = 0;
      let failed = 0;
      let totalBytesReturned = 0;
      const files: Array<
        | {
            path: string;
            ok: true;
            encoding: "utf-8";
            bom: boolean;
            sha256: string;
            bytes: number;
            content: string;
          }
        | {
            path: string;
            ok: false;
            bytes?: number;
            error: string;
          }
      > = [];

      for (const targetPath of targetPaths) {
        try {
          const stat = await fs.lstat(targetPath);
          if (stat.isSymbolicLink() || !stat.isFile()) {
            failed += 1;
            files.push({
              path: targetPath,
              ok: false,
              error: `Path must be a regular file (not a symlink or directory): ${targetPath}`
            });
            continue;
          }

          if (stat.size > maxBytesPerFile) {
            failed += 1;
            files.push({
              path: targetPath,
              ok: false,
              bytes: stat.size,
              error: `File exceeds maxBytesPerFile (${stat.size} > ${maxBytesPerFile} bytes)`
            });
            continue;
          }

          const remainingBytes = maxTotalBytes - totalBytesReturned;
          if (stat.size > remainingBytes) {
            failed += 1;
            files.push({
              path: targetPath,
              ok: false,
              bytes: stat.size,
              error: `File exceeds remaining maxTotalBytes budget (${stat.size} > ${remainingBytes} bytes remaining)`
            });
            continue;
          }

          const readLimit = Math.min(maxBytesPerFile, remainingBytes);
          const text = await readUtf8TextFile(targetPath, { maxBytes: readLimit });
          if (text.bytes > maxBytesPerFile) {
            failed += 1;
            files.push({
              path: targetPath,
              ok: false,
              bytes: text.bytes,
              error: `File exceeds maxBytesPerFile (${text.bytes} > ${maxBytesPerFile} bytes)`
            });
            continue;
          }

          const currentRemaining = maxTotalBytes - totalBytesReturned;
          if (text.bytes > currentRemaining) {
            failed += 1;
            files.push({
              path: targetPath,
              ok: false,
              bytes: text.bytes,
              error: `File exceeds remaining maxTotalBytes budget (${text.bytes} > ${currentRemaining} bytes remaining)`
            });
            continue;
          }

          totalBytesReturned += text.bytes;
          succeeded += 1;
          files.push({
            path: targetPath,
            ok: true,
            encoding: "utf-8",
            bom: text.hadBom,
            sha256: text.sha256,
            bytes: text.bytes,
            content: text.content
          });
        } catch (err) {
          failed += 1;
          files.push({
            path: targetPath,
            ok: false,
            error: err instanceof Error ? err.message : String(err)
          });
        }
      }

      return {
        totalRequested: targetPaths.length,
        succeeded,
        failed,
        totalBytesReturned,
        files
      };
    }

    case "fs.stat": {
      const target = requiredString(params, "path");
      const resolvedPath = path.resolve(target);
      try {
        const stat = await fs.lstat(resolvedPath);
        return {
          path: resolvedPath,
          exists: true,
          type: stat.isSymbolicLink()
            ? "symlink"
            : stat.isDirectory()
              ? "directory"
              : stat.isFile()
                ? "file"
                : "other",
          size: stat.size,
          mode: (stat.mode & 0o777).toString(8).padStart(3, "0"),
          isSymlink: stat.isSymbolicLink(),
          mtime: stat.mtime.toISOString(),
          birthtime: stat.birthtime.toISOString()
        };
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          return {
            path: resolvedPath,
            exists: false
          };
        }
        throw err;
      }
    }

    case "fs.mkdir": {
      const target = requiredString(params, "path");
      assertSafeSystemWritePath(target);
      const resolvedPath = path.resolve(target);
      assertSafeSystemWritePath(resolvedPath);
      const recursive = typeof params.recursive === "boolean" ? params.recursive : true;

      let existedBefore = false;
      try {
        const existing = await fs.lstat(resolvedPath);
        if (!existing.isDirectory()) {
          throw new Error(`Path already exists and is not a directory: ${resolvedPath}`);
        }
        existedBefore = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }

      if (!existedBefore) {
        await fs.mkdir(resolvedPath, { recursive });
      }
      return {
        ok: true,
        path: resolvedPath,
        created: !existedBefore
      };
    }

    case "fs.move": {
      const rawSrc = requiredString(params, "sourcePath");
      const rawDst = requiredString(params, "destinationPath");
      assertSafeSystemWritePath(rawSrc);
      assertSafeSystemWritePath(rawDst);
      const src = path.resolve(rawSrc);
      const dst = path.resolve(rawDst);
      assertSafeSystemWritePath(src);
      assertSafeSystemWritePath(dst);
      const overwrite = params.overwrite === true;

      const srcStat = await fs.lstat(src, { bigint: true });

      if (src === dst) {
        throw new Error(`sourcePath and destinationPath resolve to the same path: ${src}`);
      }

      let dstStat: Awaited<ReturnType<typeof fs.lstat>> | null = null;
      try {
        dstStat = await fs.lstat(dst, { bigint: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }

      const isCaseOnlyRename =
        dstStat !== null &&
        srcStat.ino !== 0n &&
        srcStat.dev === dstStat.dev &&
        srcStat.ino === dstStat.ino &&
        src.toLowerCase() === dst.toLowerCase();
      const destExisted = dstStat !== null && !isCaseOnlyRename;
      const destIsRegularFile =
        destExisted && dstStat !== null && dstStat.isFile() && !dstStat.isSymbolicLink();

      if (destExisted && !overwrite) {
        throw new Error("Destination already exists; pass overwrite=true to replace.");
      }

      if (destExisted && dstStat !== null) {
        if (dstStat.isDirectory()) {
          throw new Error(
            "Refusing to overwrite an existing directory; remove or move the destination directory first."
          );
        }
        if (srcStat.isDirectory() && !dstStat.isDirectory()) {
          throw new Error("Cannot overwrite a non-directory destination with a directory.");
        }
      }

      const backup =
        destExisted && overwrite && destIsRegularFile
          ? await captureFileBackup(dst, "fs.write")
          : null;

      let crossDevice = false;
      try {
        await renameWithRetry(src, dst);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EXDEV") {
          crossDevice = true;
          if (srcStat.isSymbolicLink()) {
            const linkTarget = await fs.readlink(src);
            const tmpLink = `${dst}.nomsod-move.${crypto.randomUUID()}.tmp`;
            try {
              await fs.symlink(linkTarget, tmpLink);
              await renameWithRetry(tmpLink, dst);
            } catch (linkErr) {
              await fs.unlink(tmpLink).catch(() => undefined);
              throw linkErr;
            }
            await fs.unlink(src);
          } else if (srcStat.isDirectory()) {
            const rel = path.relative(src, dst);
            if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
              throw new Error("Cannot move a directory into itself.");
            }
            await fs.cp(src, dst, {
              recursive: true,
              force: overwrite,
              errorOnExist: !overwrite,
              verbatimSymlinks: true
            });
            await fs.rm(src, { recursive: true, force: true });
          } else {
            const tmpCopy = `${dst}.nomsod-move.${crypto.randomUUID()}.tmp`;
            try {
              await fs.copyFile(src, tmpCopy);
              await renameWithRetry(tmpCopy, dst);
            } catch (copyErr) {
              await fs.unlink(tmpCopy).catch(() => undefined);
              throw copyErr;
            }
            await fs.unlink(src);
          }
        } else {
          throw err;
        }
      }

      return {
        ok: true,
        sourcePath: src,
        destinationPath: dst,
        overwritten: destExisted,
        crossDevice,
        ...(backup ? { backupId: backup.backupId } : {})
      };
    }

    case "ssh_target.exec_rpc": {
      if (isEphemeralSupportMode()) {
        throw new Error("SSH target relay is disabled in Support Mode.");
      }
      const target = params.target as SshTargetConnectionSpec | undefined;
      if (!target || typeof target !== "object") {
        throw new Error("target spec is required for ssh_target.exec_rpc.");
      }
      const rpcMethod = requiredString(params, "method");
      const rpcParams =
        params.params && typeof params.params === "object"
          ? (params.params as Record<string, unknown>)
          : {};
      const viaNodeLabel =
        typeof params.viaNodeLabel === "string" && params.viaNodeLabel.trim()
          ? params.viaNodeLabel.trim()
          : os.hostname();
      const timeoutMs =
        typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs)
          ? params.timeoutMs
          : undefined;
      return executeSshTargetRpc(target, rpcMethod, rpcParams, viaNodeLabel, timeoutMs);
    }

    case "shell.exec": {
      const command = requiredString(params, "command");
      const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : undefined;
      const timeoutMs = typeof params.timeoutMs === "number"
        ? Math.min(Math.max(params.timeoutMs, 1_000), 300_000)
        : 120_000;
      const requestedShell = typeof params.shell === "string" ? params.shell : undefined;
      const maxOutputChars =
        typeof params.maxOutputChars === "number" && Number.isFinite(params.maxOutputChars)
          ? params.maxOutputChars
          : DEFAULT_MAX_SHELL_OUTPUT_CHARS;
      const invocation = await prepareShellInvocation({ command, requestedShell });

      const buildShellResult = (
        exitCode: number,
        rawStdout: string,
        rawStderr: string,
        extra?: { timedOut?: boolean; maxBufferExceeded?: boolean }
      ) => {
        const out = truncateShellOutput(rawStdout, maxOutputChars);
        const errOut = truncateShellOutput(rawStderr, maxOutputChars);
        return {
          exitCode,
          stdout: out.text,
          stderr: errOut.text,
          ...(out.truncated ? { stdoutTruncated: true, stdoutTotalChars: out.totalChars } : {}),
          ...(errOut.truncated ? { stderrTruncated: true, stderrTotalChars: errOut.totalChars } : {}),
          ...(extra?.timedOut ? { timedOut: true } : {}),
          ...(extra?.maxBufferExceeded ? { maxBufferExceeded: true } : {}),
          shell: invocation.executable,
          encoding: "utf-8"
        };
      };

      try {
        const res = await runShellCommand({
          executable: invocation.executable,
          args: invocation.args,
          cwd,
          timeoutMs,
          maxBufferBytes: 8 * 1024 * 1024,
          windowsVerbatimArguments: invocation.windowsVerbatimArguments,
          env: buildScrubbedShellEnv(process.env, {
            NO_COLOR: process.env.NO_COLOR || "1",
            LANG: process.env.LANG || (process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8"),
            LC_ALL: process.env.LC_ALL || (process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8")
          })
        });
        return buildShellResult(res.exitCode, res.stdout, res.stderr, {
          timedOut: res.timedOut,
          maxBufferExceeded: res.maxBufferExceeded
        });
      } finally {
        await invocation.cleanup();
      }
    }

    case "fs.search": {
      const query = requiredString(params, "query");
      const targetPath = typeof params.path === "string" && params.path ? params.path : undefined;
      const pattern = typeof params.pattern === "string" && params.pattern ? params.pattern : undefined;
      const maxResults = typeof params.maxResults === "number" ? params.maxResults : undefined;
      const isRegex = typeof params.isRegex === "boolean" ? params.isRegex : undefined;
      const caseSensitive = typeof params.caseSensitive === "boolean" ? params.caseSensitive : undefined;
      const includeHidden = typeof params.includeHidden === "boolean" ? params.includeHidden : undefined;
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;

      return searchFiles({
        query,
        path: targetPath,
        pattern,
        maxResults,
        isRegex,
        caseSensitive,
        includeHidden,
        timeoutMs
      });
    }

    case "project.context": {
      const targetPath = requiredString(params, "path");
      const maxPolicyBytes =
        typeof params.maxPolicyBytes === "number" ? params.maxPolicyBytes : undefined;
      const includeNestedPolicies =
        typeof params.includeNestedPolicies === "boolean"
          ? params.includeNestedPolicies
          : undefined;
      const maxSkills = typeof params.maxSkills === "number" ? params.maxSkills : undefined;

      return getProjectContext({
        path: targetPath,
        maxPolicyBytes,
        includeNestedPolicies,
        maxSkills
      });
    }

    case "fs.read_image": {
      const target = requiredString(params, "path");
      return readImageFile(target);
    }

    case "windows.autologon": {
      return executeWindowsAutoLogon(params);
    }

    case "upstream_mcp.list_tools": {
      const spec = {
        id: requiredString(params, "id"),
        command: requiredString(params, "command"),
        args: Array.isArray(params.args) ? params.args.map(String) : undefined,
        env:
          params.env && typeof params.env === "object" && !Array.isArray(params.env)
            ? (params.env as Record<string, string>)
            : undefined,
        idleTimeoutMs: typeof params.idleTimeoutMs === "number" ? params.idleTimeoutMs : undefined
      };
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const mgr = await getUpstreamMcpManager();
      return { tools: await mgr.listTools(spec, timeoutMs) };
    }

    case "upstream_mcp.describe_tool": {
      const spec = {
        id: requiredString(params, "id"),
        command: requiredString(params, "command"),
        args: Array.isArray(params.args) ? params.args.map(String) : undefined,
        env:
          params.env && typeof params.env === "object" && !Array.isArray(params.env)
            ? (params.env as Record<string, string>)
            : undefined,
        idleTimeoutMs: typeof params.idleTimeoutMs === "number" ? params.idleTimeoutMs : undefined
      };
      const toolName = requiredString(params, "toolName");
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const mgr = await getUpstreamMcpManager();
      const tool = await mgr.describeTool(spec, toolName, timeoutMs);
      return { found: Boolean(tool), tool };
    }

    case "upstream_mcp.call_tool": {
      const spec = {
        id: requiredString(params, "id"),
        command: requiredString(params, "command"),
        args: Array.isArray(params.args) ? params.args.map(String) : undefined,
        env:
          params.env && typeof params.env === "object" && !Array.isArray(params.env)
            ? (params.env as Record<string, string>)
            : undefined,
        idleTimeoutMs: typeof params.idleTimeoutMs === "number" ? params.idleTimeoutMs : undefined
      };
      const toolName = requiredString(params, "toolName");
      const toolArgs =
        params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
          ? (params.arguments as Record<string, unknown>)
          : {};
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      const mgr = await getUpstreamMcpManager();
      return mgr.callTool(spec, toolName, toolArgs, timeoutMs);
    }

    case "upstream_mcp.close": {
      const id = requiredString(params, "id");
      return { ok: true, id, closed: upstreamMcpManagerInstance ? upstreamMcpManagerInstance.closeSession(id, "manual stop") : false };
    }

    default:
      throw new Error(`Unsupported agent method: ${method}`);
  }
}
