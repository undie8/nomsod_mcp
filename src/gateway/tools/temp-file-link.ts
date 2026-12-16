import { createHash } from "node:crypto";
import { z } from "zod";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export const MAX_TEMP_FILE_LINK_BYTES = 15 * 1024 * 1024;
const CHUNK_LENGTH_BYTES = 512 * 1024;
const MAX_CHUNKS = 40;
const MIME_TYPE_PATTERN = /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i;

const EXTENSION_MIME_TYPES: Record<string, string> = {
  ".pdf": "application/pdf",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".rtf": "application/rtf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".markdown": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".jsonl": "application/x-ndjson",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".log": "text/plain",
  ".html": "text/html",
  ".htm": "text/html",
  ".css": "text/css",
  ".js": "text/javascript",
  ".mjs": "text/javascript",
  ".ts": "text/typescript",
  ".sql": "application/sql",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".rar": "application/vnd.rar",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".m4a": "audio/mp4",
  ".flac": "audio/flac",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".mkv": "video/x-matroska"
};

export function inferMimeType(filename: string): string {
  const base = filename.split(/[\\/]/).pop() ?? "";
  const dotIdx = base.lastIndexOf(".");
  if (dotIdx <= 0 || dotIdx === base.length - 1) {
    return "application/octet-stream";
  }
  const ext = base.slice(dotIdx).toLowerCase();
  return EXTENSION_MIME_TYPES[ext] ?? "application/octet-stream";
}

function resolveDisplayFilename(filePath: string, override?: string): string {
  const raw = (override ?? "").trim() || filePath;
  const base = (raw.split(/[\\/]/).pop() ?? "")
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, "")
    .trim();
  return base || "download";
}

interface ChunkReadResult {
  bytesRead?: number;
  nextOffset?: number;
  totalBytes?: number;
  eof?: boolean;
  dataBase64?: string;
  fileSha256?: string;
}

export function registerTempFileLinkTool(ctx: ToolRegistrationContext): void {
  const { server, hub, securedToolConfig, writeAnnotations } = ctx;
  const createTempMedia = hub.createTempMedia?.bind(hub);
  if (!createTempMedia) return;

  server.registerTool(
    "create_file_download_link",
    securedToolConfig(
      {
        title: "Create temporary file download link",
        description:
          "Read a regular file (up to 15 MiB) from a connected agent node in 512 KiB chunks with SHA-256 verification and stage it in the hub's ephemeral temp-media store (/m/<token>) without loading file contents into chat context. Anyone holding the generated capability URL can download the file until ttlSeconds elapses or maxDownloads is reached.",
        inputSchema: z.object({
          deviceId: z
            .string()
            .min(1)
            .describe("Connected agent computer deviceId from list_computers (core agent nodes supporting chunked file reads)."),
          path: z
            .string()
            .min(1)
            .describe("Path to the regular file to share temporarily (max 15 MiB, non-empty, not a symlink or directory)."),
          filename: z
            .string()
            .min(1)
            .max(160)
            .optional()
            .describe("Optional download filename override (UTF-8 supported, including Thai filenames; defaults to the source basename)."),
          mimeType: z
            .string()
            .min(3)
            .max(120)
            .optional()
            .describe("Optional MIME type override (e.g. 'application/pdf'); inferred from the filename extension when omitted."),
          ttlSeconds: z
            .number()
            .int()
            .min(10)
            .max(3600)
            .optional()
            .describe("Link expiration time in seconds (10-3600, default 600)."),
          oneTimeDownload: z
            .boolean()
            .optional()
            .describe("If true, expire the link immediately after the first GET download (equivalent to maxDownloads=1; HEAD requests do not count)."),
          maxDownloads: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe("Optional maximum GET download count before expiry (1-100). Overridden to 1 when oneTimeDownload=true.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, path, filename, mimeType, ttlSeconds, oneTimeDownload, maxDownloads }, extra) => {
      const resolvedFilename = resolveDisplayFilename(path, filename);
      let resolvedMimeType: string;
      if (mimeType !== undefined) {
        const trimmed = mimeType.split(";")[0].trim().toLowerCase();
        if (!MIME_TYPE_PATTERN.test(trimmed)) {
          throw new Error(`Invalid mimeType "${mimeType}" for "${path}".`);
        }
        resolvedMimeType = trimmed;
      } else {
        resolvedMimeType = inferMimeType(resolvedFilename);
      }

      const abortSignal =
        extra?.mcpReq?.signal ?? (extra as { signal?: AbortSignal } | undefined)?.signal;

      const chunks: Buffer[] = [];
      const hasher = createHash("sha256");
      let offset = 0;
      let totalBytes = 0;
      let cumulativeBytes = 0;
      let chunkCount = 0;
      let expectedFileSha256 = "";

      while (true) {
        if (abortSignal?.aborted) {
          throw new Error("create_file_download_link cancelled by client");
        }
        const readRes = (await hub.request(
          deviceId,
          "fs.read_chunk",
          { path, offset, length: CHUNK_LENGTH_BYTES },
          60_000
        )) as ChunkReadResult;

        if (abortSignal?.aborted) {
          throw new Error("create_file_download_link cancelled by client");
        }

        if (offset === 0) {
          if (typeof readRes?.totalBytes !== "number" || !Number.isFinite(readRes.totalBytes) || readRes.totalBytes < 0) {
            throw new Error(`Invalid file size returned while reading "${path}".`);
          }
          totalBytes = Math.trunc(readRes.totalBytes);
          if (totalBytes === 0) {
            throw new Error(`Cannot create download link for an empty file: "${path}".`);
          }
          if (totalBytes > MAX_TEMP_FILE_LINK_BYTES) {
            throw new Error(
              `File exceeds maximum temporary download link size of ${MAX_TEMP_FILE_LINK_BYTES} bytes (${totalBytes} bytes) for "${path}".`
            );
          }
          expectedFileSha256 =
            typeof readRes.fileSha256 === "string" ? readRes.fileSha256.trim().toLowerCase() : "";
        }

        if (typeof readRes?.dataBase64 !== "string") {
          throw new Error(`Invalid chunk payload while reading "${path}" at offset ${offset}.`);
        }
        const chunk = Buffer.from(readRes.dataBase64, "base64");
        cumulativeBytes += chunk.length;
        if (cumulativeBytes > MAX_TEMP_FILE_LINK_BYTES) {
          throw new Error(
            `File exceeded maximum temporary download link size of ${MAX_TEMP_FILE_LINK_BYTES} bytes while reading "${path}".`
          );
        }
        if (chunk.length > 0) {
          hasher.update(chunk);
          chunks.push(chunk);
        }

        chunkCount += 1;
        if (readRes.eof) {
          break;
        }
        if (
          typeof readRes.nextOffset !== "number" ||
          !Number.isFinite(readRes.nextOffset) ||
          readRes.nextOffset <= offset
        ) {
          throw new Error(
            `Invalid chunk progress while reading "${path}" (nextOffset=${String(readRes.nextOffset)}, offset=${offset}).`
          );
        }
        if (chunkCount >= MAX_CHUNKS) {
          throw new Error(`File read exceeded maximum chunk count (${MAX_CHUNKS}) for "${path}".`);
        }
        offset = Math.trunc(readRes.nextOffset);
      }

      if (cumulativeBytes === 0) {
        throw new Error(`Cannot create download link for an empty file: "${path}".`);
      }
      if (cumulativeBytes !== totalBytes) {
        throw new Error(
          `File size changed while reading "${path}" (expected ${totalBytes} bytes, read ${cumulativeBytes} bytes).`
        );
      }
      const actualSha256 = hasher.digest("hex");
      if (expectedFileSha256 && actualSha256 !== expectedFileSha256) {
        throw new Error(
          `SHA-256 mismatch while reading "${path}" (file may have changed during read).`
        );
      }

      const maxViews = oneTimeDownload ? 1 : maxDownloads;
      const payload = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, cumulativeBytes);
      const created = await createTempMedia({
        base64: payload.toString("base64"),
        mimeType: resolvedMimeType,
        ttlSeconds,
        maxViews,
        filename: resolvedFilename
      });

      return textResult({
        ok: true,
        deviceId,
        path,
        filename: resolvedFilename,
        mimeType: created.mimeType,
        bytes: created.bytes,
        sha256: actualSha256,
        url: created.url,
        expiresAt: new Date(created.expiresAt).toISOString(),
        ttlSeconds: created.ttlSeconds,
        ...(maxViews !== undefined ? { maxDownloads: maxViews } : {})
      });
    }
  );
}
