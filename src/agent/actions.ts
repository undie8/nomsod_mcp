import { execFile } from "node:child_process";
import { promises as fs, type Stats } from "node:fs";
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
  closeUpstreamMcpManager,
  executeShellAction,
  executeUpstreamMcpAction,
  isUpstreamMcpAction,
  movePathCrossDevice
} from "./actions-shell-and-mcp.js";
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
import { executeBinaryFsAction, isBinaryFsAction } from "./actions-binary.js";
import { cuaManager } from "./cua-helper.js";
import { shutdownCaptureHelper } from "./capture-helper.js";
import { executeWindowsAutoLogon } from "./windows-autologon.js";
import { captureFileBackup, listFileBackups, restoreFileBackup } from "./file-backup.js";
import { isEphemeralSupportMode } from "./temp-dir.js";
import { executeSshTargetRpc, type SshTargetConnectionSpec } from "./ssh-target-runner.js";
import { summarizeDirectoryTree } from "./native-helper.js";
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

export async function shutdownActions(): Promise<void> {
  await Promise.allSettled([
    closeUpstreamMcpManager(),
    browserManager.close(),
    cuaManager.close(),
    shutdownCaptureHelper()
  ]);
}

const execFileAsync = promisify(execFile);

export async function executeAction(method: string, rawParams: unknown): Promise<unknown> {
  const params = asObject(rawParams);

  if (method.startsWith("browser.")) {
    return executeBrowserAction(method, params);
  }
  if (method.startsWith("desktop.") || method.startsWith("cua.")) {
    return executeDesktopAction(method, params);
  }
  if (isBinaryFsAction(method)) {
    return executeBinaryFsAction(method, params);
  }
  if (isUpstreamMcpAction(method)) {
    return executeUpstreamMcpAction(method, params);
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
          await movePathCrossDevice(src, dst, srcStat, overwrite);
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
      return executeShellAction(params);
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

    case "fs.tree_summary": {
      const targetPath = requiredString(params, "path");
      const maxDepth = typeof params.maxDepth === "number" ? params.maxDepth : undefined;
      const maxEntries = typeof params.maxEntries === "number" ? params.maxEntries : undefined;
      const topLargest = typeof params.topLargest === "number" ? params.topLargest : undefined;
      const includeHidden = typeof params.includeHidden === "boolean" ? params.includeHidden : undefined;
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      return summarizeDirectoryTree({
        path: targetPath,
        maxDepth,
        maxEntries,
        topLargest,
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

    default:
      throw new Error(`Unsupported agent method: ${method}`);
  }
}
