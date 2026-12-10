import { createHash, randomBytes } from "node:crypto";
import { createReadStream, promises as fs } from "node:fs";
import path from "node:path";

export const DEFAULT_MAX_READ_TEXT_BYTES = 2 * 1024 * 1024; // 2MB
export const MAX_READ_TEXT_BYTES = 8 * 1024 * 1024; // 8MB
export const MAX_READ_RANGE_BYTES = 16 * 1024 * 1024; // 16MB

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const UTF16LE_BOM = Buffer.from([0xff, 0xfe]);
const UTF16BE_BOM = Buffer.from([0xfe, 0xff]);

export interface Utf8TextFile {
  content: string;
  hadBom: boolean;
  sha256: string;
  bytes: number;
}

function startsWith(buffer: Buffer, prefix: Buffer): boolean {
  return buffer.length >= prefix.length && buffer.subarray(0, prefix.length).equals(prefix);
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

export function decodeStrictUtf8(buffer: Buffer, filePath = "file"): Utf8TextFile {
  if (startsWith(buffer, UTF16LE_BOM) || startsWith(buffer, UTF16BE_BOM)) {
    throw new Error(`Refusing to edit non-UTF-8 text file: ${filePath} is UTF-16. Convert it explicitly first.`);
  }

  const hadBom = startsWith(buffer, UTF8_BOM);
  const body = hadBom ? buffer.subarray(UTF8_BOM.length) : buffer;

  let content: string;
  try {
    content = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    throw new Error(
      `Refusing to edit text file with invalid UTF-8 bytes: ${filePath}. ` +
      "This prevents mojibake/data loss from Windows ANSI or legacy code pages."
    );
  }

  return { content, hadBom, sha256: sha256(buffer), bytes: buffer.length };
}

export async function readUtf8TextFile(
  filePath: string,
  options?: { maxBytes?: number }
): Promise<Utf8TextFile> {
  if (typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0) {
    const stat = await fs.stat(filePath);
    if (stat.size > options.maxBytes) {
      throw new Error(
        `File exceeds maxBytes limit (${stat.size} > ${options.maxBytes} bytes): ${filePath}. ` +
        `Use read_text_range for large files or pass a larger maxBytes (up to ${MAX_READ_TEXT_BYTES}).`
      );
    }
  }
  return decodeStrictUtf8(await fs.readFile(filePath), filePath);
}

export interface StreamingTextRangeResult {
  hadBom: boolean;
  sha256: string;
  bytes: number;
  totalLines: number;
  startLine: number;
  endLine: number;
  linesReturned: number;
  complete: boolean;
  lossyUtf8: boolean;
  lines: Array<{ line: number; text: string }>;
}

export async function readTextRangeStreaming(
  filePath: string,
  options: {
    startLine?: number;
    maxLines?: number;
    allowLossyUtf8?: boolean;
    maxFileBytes?: number;
  } = {}
): Promise<StreamingTextRangeResult> {
  const maxFileBytes = options.maxFileBytes ?? MAX_READ_RANGE_BYTES;
  const stat = await fs.stat(filePath);
  if (stat.size > maxFileBytes) {
    throw new Error(
      `File exceeds read_text_range size limit (${stat.size} > ${maxFileBytes} bytes): ${filePath}.`
    );
  }

  const allowLossyUtf8 = options.allowLossyUtf8 === true;
  const requestedStart = typeof options.startLine === "number" ? Math.trunc(options.startLine) : 1;
  const startLineTarget = Math.max(requestedStart, 1);
  const requestedMax = typeof options.maxLines === "number" ? Math.trunc(options.maxLines) : 200;
  const maxLines = Math.min(Math.max(requestedMax, 1), 500);
  const endLineTarget = startLineTarget + maxLines - 1;

  const hash = createHash("sha256");
  const decoder = new TextDecoder("utf-8", { fatal: !allowLossyUtf8, ignoreBOM: true });

  let bomChecked = false;
  let bomPending: Buffer = Buffer.alloc(0);
  let hadBom = false;
  let totalBytes = 0;
  let lineIndex = 0; // 1-based once lines are emitted
  let partial = "";
  let lastLine: { line: number; text: string } | undefined;
  const collected: Array<{ line: number; text: string }> = [];

  const emitLine = (rawLine: string) => {
    lineIndex += 1;
    const text = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const entry = { line: lineIndex, text };
    lastLine = entry;
    if (lineIndex >= startLineTarget && lineIndex <= endLineTarget) {
      collected.push(entry);
    }
  };

  const decodeAndEmit = (body: Buffer) => {
    if (body.length === 0) return;
    const decoded = decoder.decode(body, { stream: true });
    const combined = partial + decoded;
    const parts = combined.split("\n");
    partial = parts.pop() ?? "";
    for (const p of parts) {
      emitLine(p);
    }
  };

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        if (totalBytes > maxFileBytes) {
          stream.destroy();
          reject(
            new Error(
              `File exceeds read_text_range size limit (${totalBytes} > ${maxFileBytes} bytes): ${filePath}.`
            )
          );
          return;
        }
        hash.update(buf);

        let body: Buffer = buf;
        if (!bomChecked) {
          bomPending = bomPending.length ? Buffer.concat([bomPending, buf]) : buf;
          if (bomPending.length < 3) {
            return;
          }
          bomChecked = true;
          if (startsWith(bomPending, UTF16LE_BOM) || startsWith(bomPending, UTF16BE_BOM)) {
            stream.destroy();
            reject(new Error(`Refusing to edit non-UTF-8 text file: ${filePath} is UTF-16. Convert it explicitly first.`));
            return;
          }
          if (startsWith(bomPending, UTF8_BOM)) {
            hadBom = true;
            body = bomPending.subarray(UTF8_BOM.length);
          } else {
            body = bomPending;
          }
          bomPending = Buffer.alloc(0);
        }

        try {
          decodeAndEmit(body);
        } catch {
          stream.destroy();
          reject(
            new Error(
              `Refusing to edit text file with invalid UTF-8 bytes: ${filePath}. ` +
              "This prevents mojibake/data loss from Windows ANSI or legacy code pages. " +
              "(For read-only inspection of mixed-encoding logs, pass allowLossyUtf8: true.)"
            )
          );
          return;
        }
      } catch (err) {
        stream.destroy();
        reject(err);
      }
    });

    stream.on("error", reject);
    stream.on("end", () => {
      try {
        if (!bomChecked && bomPending.length > 0) {
          bomChecked = true;
          if (startsWith(bomPending, UTF16LE_BOM) || startsWith(bomPending, UTF16BE_BOM)) {
            reject(new Error(`Refusing to edit non-UTF-8 text file: ${filePath} is UTF-16. Convert it explicitly first.`));
            return;
          }
          try {
            decodeAndEmit(bomPending);
          } catch {
            reject(
              new Error(
                `Refusing to edit text file with invalid UTF-8 bytes: ${filePath}. ` +
                "This prevents mojibake/data loss from Windows ANSI or legacy code pages. " +
                "(For read-only inspection of mixed-encoding logs, pass allowLossyUtf8: true.)"
              )
            );
            return;
          }
          bomPending = Buffer.alloc(0);
        }

        let tail = "";
        try {
          tail = decoder.decode();
        } catch {
          reject(
            new Error(
              `Refusing to edit text file with invalid UTF-8 bytes: ${filePath}. ` +
              "This prevents mojibake/data loss from Windows ANSI or legacy code pages. " +
              "(For read-only inspection of mixed-encoding logs, pass allowLossyUtf8: true.)"
            )
          );
          return;
        }
        const remaining = partial + tail;
        // Match String.prototype.split("\n") semantics: even empty file has 1 empty line,
        // and trailing newline produces a final empty line segment.
        emitLine(remaining);
        resolve();
      } catch (err) {
        reject(err);
      }
    });
  });

  const totalLines = Math.max(lineIndex, 1);
  const clampedStart = Math.min(startLineTarget, totalLines);
  if (startLineTarget > totalLines && collected.length === 0 && lastLine) {
    collected.push(lastLine);
  }

  return {
    hadBom,
    sha256: hash.digest("hex"),
    bytes: totalBytes,
    totalLines,
    startLine: clampedStart,
    endLine: collected.length ? clampedStart + collected.length - 1 : clampedStart,
    linesReturned: collected.length,
    complete: clampedStart === 1 && collected.length === totalLines,
    lossyUtf8: allowLossyUtf8,
    lines: collected
  };
}

export async function writeUtf8TextFile(
  filePath: string,
  content: string,
  options?: { expectedSha256?: string; preserveBom?: boolean; maxExistingBytes?: number; mode?: number }
): Promise<{ path: string; bytesWritten: number; sha256: string; bom: boolean }> {
  let hadBom = false;
  let prevMode: number | undefined;

  try {
    const lstat = await fs.lstat(filePath);
    if (lstat.isSymbolicLink()) {
      throw new Error(`Refusing to write UTF-8 text file through symlink: ${filePath}`);
    }
    if (lstat.isDirectory()) {
      throw new Error(`Refusing to overwrite directory with text file: ${filePath}`);
    }
    prevMode = lstat.mode & 0o777;
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") throw error;
  }

  try {
    const current = await readUtf8TextFile(filePath, {
      maxBytes: options?.maxExistingBytes ?? 16 * 1024 * 1024
    });
    hadBom = current.hadBom;
    if (options?.expectedSha256 && current.sha256 !== options.expectedSha256) {
      throw new Error(
        `File changed since it was read: ${filePath}. Expected SHA-256 ${options.expectedSha256}, got ${current.sha256}.`
      );
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") throw error;
    if (options?.expectedSha256) {
      throw new Error(
        `File does not exist for expected SHA-256 ${options.expectedSha256}: ${filePath}.`
      );
    }
  }

  const includeBom = options?.preserveBom !== false && hadBom;
  const text = Buffer.from(content, "utf8");
  const bytes = includeBom ? Buffer.concat([UTF8_BOM, text]) : text;
  const targetMode = options?.mode ?? prevMode;

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.nomsod-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`;
  await fs.writeFile(tempPath, bytes, targetMode !== undefined ? { mode: targetMode } : undefined);

  try {
    if (targetMode !== undefined && process.platform !== "win32") {
      await fs.chmod(tempPath, targetMode);
    }
    let lastErr: unknown;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await fs.rename(tempPath, filePath);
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
    await fs.unlink(tempPath).catch(() => undefined);
    throw err;
  }

  return {
    path: filePath,
    bytesWritten: bytes.length,
    sha256: sha256(bytes),
    bom: includeBom
  };
}
