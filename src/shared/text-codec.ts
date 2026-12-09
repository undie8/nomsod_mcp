import { createHash } from "node:crypto";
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

  let firstChunk = true;
  let hadBom = false;
  let totalBytes = 0;
  let lineIndex = 0; // 1-based once lines are emitted
  let partial = "";
  const collected: Array<{ line: number; text: string }> = [];

  const emitLine = (rawLine: string) => {
    lineIndex += 1;
    const text = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (lineIndex >= startLineTarget && lineIndex <= endLineTarget) {
      collected.push({ line: lineIndex, text });
    }
  };

  await new Promise<void>((resolve, reject) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk: Buffer | string) => {
      try {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += buf.length;
        hash.update(buf);

        let body = buf;
        if (firstChunk) {
          firstChunk = false;
          if (startsWith(buf, UTF16LE_BOM) || startsWith(buf, UTF16BE_BOM)) {
            stream.destroy();
            reject(new Error(`Refusing to edit non-UTF-8 text file: ${filePath} is UTF-16. Convert it explicitly first.`));
            return;
          }
          if (startsWith(buf, UTF8_BOM)) {
            hadBom = true;
            body = buf.subarray(UTF8_BOM.length);
          }
        }

        let decoded: string;
        try {
          decoded = decoder.decode(body, { stream: true });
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

        const combined = partial + decoded;
        const parts = combined.split("\n");
        partial = parts.pop() ?? "";
        for (const p of parts) {
          emitLine(p);
        }
      } catch (err) {
        stream.destroy();
        reject(err);
      }
    });

    stream.on("error", reject);
    stream.on("end", () => {
      try {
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
  // If requested startLine exceeded totalLines, return the last line (matching prior clampedStart behavior)
  if (startLineTarget > totalLines && collected.length === 0) {
    // Re-read is not needed if we only want empty or clamped; keep consistent with previous slice
  }

  return {
    hadBom,
    sha256: hash.digest("hex"),
    bytes: totalBytes,
    totalLines,
    startLine: clampedStart,
    endLine: collected.length ? clampedStart + collected.length - 1 : clampedStart - 1,
    linesReturned: collected.length,
    complete: clampedStart === 1 && collected.length === totalLines,
    lossyUtf8: allowLossyUtf8,
    lines: collected
  };
}

export async function writeUtf8TextFile(
  filePath: string,
  content: string,
  options?: { expectedSha256?: string; preserveBom?: boolean }
): Promise<{ path: string; bytesWritten: number; sha256: string; bom: boolean }> {
  let hadBom = false;

  try {
    const current = await readUtf8TextFile(filePath);
    hadBom = current.hadBom;
    if (options?.expectedSha256 && current.sha256 !== options.expectedSha256) {
      throw new Error(
        `File changed since it was read: ${filePath}. Expected SHA-256 ${options.expectedSha256}, got ${current.sha256}.`
      );
    }
  } catch (error) {
    const err = error as NodeJS.ErrnoException;
    if (err.code !== "ENOENT") throw error;
  }

  const includeBom = options?.preserveBom !== false && hadBom;
  const text = Buffer.from(content, "utf8");
  const bytes = includeBom ? Buffer.concat([UTF8_BOM, text]) : text;

  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.nomsod-${process.pid}-${Date.now()}.tmp`;
  await fs.writeFile(tempPath, bytes);

  try {
    await fs.rename(tempPath, filePath);
  } catch {
    // Windows does not always replace an existing destination atomically.
    // The temporary file still guarantees bytes were encoded correctly before replacement.
    await fs.rm(filePath, { force: true });
    await fs.rename(tempPath, filePath);
  }

  return {
    path: filePath,
    bytesWritten: bytes.length,
    sha256: sha256(bytes),
    bom: includeBom
  };
}
