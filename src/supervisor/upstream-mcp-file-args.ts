import { promises as fs } from "node:fs";
import path from "node:path";
import type { UpstreamFileBase64Field } from "../shared/upstream-mcp-types.js";

export const MAX_UPSTREAM_FILE_BASE64_BYTES = 50 * 1024 * 1024;
const UNSAFE_ARG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const EXTENSION_MIME_MAP: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".tif": "image/tiff",
  ".tiff": "image/tiff",
  ".avif": "image/avif",
  ".heic": "image/heic",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".csv": "text/csv",
  ".json": "application/json",
  ".xml": "application/xml",
  ".html": "text/html",
  ".htm": "text/html",
  ".md": "text/markdown",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tar": "application/x-tar",
  ".7z": "application/x-7z-compressed",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".mp4": "video/mp4",
  ".webm": "video/webm"
};

export function inferMimeTypeFromFilename(filename: string): string {
  const ext = path.extname(filename).toLowerCase();
  return EXTENSION_MIME_MAP[ext] || "application/octet-stream";
}

function extractBaseFilename(filePath: string): string {
  return filePath.includes("\\") ? path.win32.basename(filePath) : path.posix.basename(filePath);
}

const MAX_NESTED_ARRAY_INDEX = 1000;
type ArgPathSegment = string | number;

function parseArgPath(rawPath: string, label: string): ArgPathSegment[] {
  const trimmed = rawPath.trim();
  if (!trimmed) {
    throw new Error(`${label} must be a non-empty string`);
  }
  const segments: ArgPathSegment[] = [];
  let i = 0;
  const len = trimmed.length;

  while (i < len) {
    if (trimmed[i] === ".") {
      throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
    }
    if (trimmed[i] === "[") {
      const closeIdx = trimmed.indexOf("]", i + 1);
      if (closeIdx === -1) {
        throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
      }
      const inside = trimmed.slice(i + 1, closeIdx);
      if (!/^\d+$/.test(inside)) {
        throw new Error(`Invalid ${label}: array index must be a non-negative integer in "${trimmed}"`);
      }
      const idx = Number(inside);
      if (!Number.isSafeInteger(idx) || idx > MAX_NESTED_ARRAY_INDEX) {
        throw new Error(`Invalid ${label}: array index out of range (${idx}) in "${trimmed}"`);
      }
      segments.push(idx);
      i = closeIdx + 1;
      if (i < len) {
        if (trimmed[i] === ".") {
          i += 1;
          if (i >= len || trimmed[i] === "[" || trimmed[i] === ".") {
            throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
          }
        } else if (trimmed[i] !== "[") {
          throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
        }
      }
      continue;
    }

    let end = i;
    while (end < len && trimmed[end] !== "." && trimmed[end] !== "[" && trimmed[end] !== "]") {
      end += 1;
    }
    if (trimmed[end] === "]") {
      throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
    }
    const token = trimmed.slice(i, end);
    if (!token) {
      throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
    }
    if (UNSAFE_ARG_KEYS.has(token)) {
      throw new Error(`Invalid ${label}: "${token}" is not allowed`);
    }
    if (/^\d+$/.test(token)) {
      const idx = Number(token);
      if (!Number.isSafeInteger(idx) || idx > MAX_NESTED_ARRAY_INDEX) {
        throw new Error(`Invalid ${label}: array index out of range (${idx}) in "${trimmed}"`);
      }
      segments.push(idx);
    } else {
      segments.push(token);
    }

    i = end;
    if (i < len && trimmed[i] === ".") {
      i += 1;
      if (i >= len || trimmed[i] === "[" || trimmed[i] === ".") {
        throw new Error(`Invalid ${label}: malformed path "${trimmed}"`);
      }
    }
  }

  if (segments.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (typeof segments[0] === "number") {
    throw new Error(`Invalid ${label}: top-level segment cannot be an array index ("${trimmed}")`);
  }
  return segments;
}

function getNestedArgValue(root: Record<string, unknown>, segments: ArgPathSegment[]): unknown {
  let current: unknown = root;
  for (const seg of segments) {
    if (current === null || typeof current !== "object") {
      return undefined;
    }
    if (typeof seg === "number") {
      if (!Array.isArray(current)) return undefined;
      current = current[seg];
    } else {
      if (Array.isArray(current)) return undefined;
      if (!Object.prototype.hasOwnProperty.call(current, seg)) return undefined;
      current = (current as Record<string, unknown>)[seg];
    }
  }
  return current;
}

function setNestedArgValue(
  root: Record<string, unknown>,
  segments: ArgPathSegment[],
  value: unknown,
  label: string
): void {
  let current: unknown = root;
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    const nextSeg = segments[i + 1]!;
    const expectArray = typeof nextSeg === "number";

    if (typeof seg === "number") {
      if (!Array.isArray(current)) {
        throw new Error(`Invalid ${label}: expected array before index [${seg}]`);
      }
      let next = current[seg];
      if (next === undefined || next === null) {
        next = expectArray ? [] : {};
        current[seg] = next;
      } else if (
        typeof next !== "object" ||
        (expectArray && !Array.isArray(next)) ||
        (!expectArray && Array.isArray(next))
      ) {
        throw new Error(`Invalid ${label}: conflicting container type at index [${seg}]`);
      }
      current = next;
    } else {
      if (current === null || typeof current !== "object" || Array.isArray(current)) {
        throw new Error(`Invalid ${label}: expected object before property "${seg}"`);
      }
      const obj = current as Record<string, unknown>;
      let next = Object.prototype.hasOwnProperty.call(obj, seg) ? obj[seg] : undefined;
      if (next === undefined || next === null) {
        next = expectArray ? [] : {};
        obj[seg] = next;
      } else if (
        typeof next !== "object" ||
        (expectArray && !Array.isArray(next)) ||
        (!expectArray && Array.isArray(next))
      ) {
        throw new Error(`Invalid ${label}: conflicting container type at property "${seg}"`);
      }
      current = next;
    }
  }

  const last = segments[segments.length - 1]!;
  if (typeof last === "number") {
    if (!Array.isArray(current)) {
      throw new Error(`Invalid ${label}: expected array for final index [${last}]`);
    }
    current[last] = value;
  } else {
    if (current === null || typeof current !== "object" || Array.isArray(current)) {
      throw new Error(`Invalid ${label}: expected object for final property "${last}"`);
    }
    (current as Record<string, unknown>)[last] = value;
  }
}

function cloneBaseArgs(baseArgs?: Record<string, unknown>): Record<string, unknown> {
  if (!baseArgs || typeof baseArgs !== "object" || Array.isArray(baseArgs)) {
    return {};
  }
  return structuredClone(baseArgs);
}

export interface RemoteFileChunkResponse {
  bytesRead: number;
  nextOffset: number;
  totalBytes: number;
  eof: boolean;
  dataBase64: string;
}

export interface ResolveUpstreamFileBase64Options {
  baseArgs?: Record<string, unknown>;
  fields?: UpstreamFileBase64Field[];
  defaultDeviceId?: string;
  readRemoteChunk?: (
    deviceId: string,
    filePath: string,
    offset: number,
    length: number
  ) => Promise<RemoteFileChunkResponse>;
  maxBytes?: number;
}

const BLOCKED_LOCAL_UPSTREAM_BASENAMES = new Set([
  ".env",
  "control.key",
  "oauth.json",
  "ssh-mesh.json",
  "gemini-client.secret",
  "devices.json",
  "device.json",
  "runtime-state.json",
  "redeemed-invites.json",
  "tool-audit.jsonl",
  "credentials",
  "credentials.json",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  ".npmrc",
  ".netrc"
]);

function hasUnsafeNtfsPathSyntax(filePath: string): boolean {
  const slashNormalized = filePath.replace(/\\/g, "/");
  // Strip optional leading Windows drive letter (including extended-length //?/C: prefix)
  const withoutDrive = slashNormalized.replace(/^(?:\/\/[?.]\/)?[A-Za-z]:/, "");
  if (withoutDrive.includes(":")) {
    return true;
  }
  const segments = withoutDrive.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") continue;
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      return true;
    }
  }
  return false;
}

function normalizePathForBlockCheck(filePath: string): string {
  const slashNormalized = path.resolve(filePath).replace(/\\/g, "/");
  const driveMatch = slashNormalized.match(/^((?:\/\/[?.]\/)?[A-Za-z]:)(.*)$/);
  const prefix = driveMatch ? driveMatch[1]! : "";
  const rest = driveMatch ? driveMatch[2]! : slashNormalized;
  const cleanedRest = rest
    .split("/")
    .map(seg => {
      if (!seg || seg === "." || seg === "..") return seg;
      return seg.replace(/:.*$/, "").replace(/[. ]+$/, "");
    })
    .join("/");
  return `${prefix}${cleanedRest}`.toLowerCase();
}

export function isBlockedLocalUpstreamPath(filePath: string): boolean {
  const normalized = path.resolve(filePath).replace(/\\/g, "/");
  if (hasUnsafeNtfsPathSyntax(filePath) || hasUnsafeNtfsPathSyntax(normalized)) {
    return true;
  }
  const lower = normalizePathForBlockCheck(filePath);
  const base = path.posix.basename(lower);
  if (BLOCKED_LOCAL_UPSTREAM_BASENAMES.has(base) || base.startsWith(".env.")) {
    return true;
  }
  const nomsodDataDir = path.resolve(process.cwd(), "data").replace(/\\/g, "/").toLowerCase();
  if (lower === nomsodDataDir || lower.startsWith(`${nomsodDataDir}/`)) {
    return true;
  }
  for (const envKey of [
    "NOMSOD_TUNNEL_CREDENTIALS",
    "NOMSOD_CONTROL_KEY_PATH",
    "NOMSOD_OAUTH_STORE_PATH",
    "NOMSOD_OAUTH_CLIENT_SECRET_PATH",
    "NOMSOD_IDENTITY_PATH",
    "NOMSOD_SSH_MESH_PATH"
  ]) {
    const envPath = (process.env[envKey] || "").trim();
    if (envPath) {
      const normEnv = path.resolve(envPath).replace(/\\/g, "/").toLowerCase();
      if (lower === normEnv) return true;
    }
  }
  for (const dirEnvKey of [
    "NOMSOD_SECRETS_DIR",
    "NOMSOD_PROFILE_DIR",
    "NOMSOD_SESSIONS_DIR",
    "NOMSOD_MEMORIES_DIR",
    "NOMSOD_UPSTREAM_MCPS_DIR"
  ]) {
    const dirPath = (process.env[dirEnvKey] || "").trim();
    if (dirPath) {
      const normDir = path.resolve(dirPath).replace(/\\/g, "/").toLowerCase();
      if (lower === normDir || lower.startsWith(`${normDir}/`)) return true;
    }
  }
  if (
    lower.includes("/data/cluster-secrets/") ||
    lower.endsWith("/data/cluster-secrets") ||
    lower.includes("/.ssh/") ||
    lower.includes("/.aws/") ||
    lower.includes("/.cloudflared/") ||
    lower.includes("/.nomsod-mcp/") ||
    lower.includes("/.gnupg/") ||
    lower.includes("/.kube/")
  ) {
    return true;
  }
  return false;
}

export async function resolveUpstreamFileBase64Fields(
  options: ResolveUpstreamFileBase64Options
): Promise<Record<string, unknown>> {
  const resolvedArgs = cloneBaseArgs(options.baseArgs);
  const fields = options.fields;
  if (!Array.isArray(fields) || fields.length === 0) {
    return resolvedArgs;
  }

  const MAX_UPSTREAM_FILE_BASE64_FIELDS = 10;
  if (fields.length > MAX_UPSTREAM_FILE_BASE64_FIELDS) {
    throw new Error(
      `fileBase64Fields exceeds maximum entry count of ${MAX_UPSTREAM_FILE_BASE64_FIELDS} (${fields.length} provided).`
    );
  }

  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.min(Math.trunc(options.maxBytes), MAX_UPSTREAM_FILE_BASE64_BYTES)
      : MAX_UPSTREAM_FILE_BASE64_BYTES;
  let cumulativeBytes = 0;

  for (const entry of fields) {
    if (!entry || typeof entry !== "object") {
      throw new Error("Each fileBase64Fields entry must be an object");
    }
    const rawFieldName = String(entry.field || "").trim();
    const fieldSegments = parseArgPath(rawFieldName, "fileBase64Fields.field");
    const rawPath = typeof entry.path === "string" ? entry.path.trim() : "";
    if (!rawPath) {
      throw new Error(`fileBase64Fields.path is required for field "${rawFieldName}"`);
    }
    const filenameSegments =
      typeof entry.filenameField === "string" && entry.filenameField.trim().length > 0
        ? parseArgPath(entry.filenameField, "fileBase64Fields.filenameField")
        : undefined;
    const mimeTypeSegments =
      typeof entry.mimeTypeField === "string" && entry.mimeTypeField.trim().length > 0
        ? parseArgPath(entry.mimeTypeField, "fileBase64Fields.mimeTypeField")
        : undefined;

    const sourceDeviceId =
      (typeof entry.deviceId === "string" && entry.deviceId.trim()) ||
      (typeof options.defaultDeviceId === "string" && options.defaultDeviceId.trim()) ||
      undefined;

    let fileBuffer: Buffer;
    if (sourceDeviceId) {
      if (!options.readRemoteChunk) {
        throw new Error(
          `Cannot read "${rawPath}" from device "${sourceDeviceId}": remote chunk reader is unavailable`
        );
      }
      const chunks: Buffer[] = [];
      let offset = 0;
      let totalDecoded = 0;
      const CHUNK_SIZE = 512 * 1024;
      while (true) {
        const res = await options.readRemoteChunk(sourceDeviceId, rawPath, offset, CHUNK_SIZE);
        if (offset === 0 && typeof res.totalBytes === "number" && (res.totalBytes > maxBytes || cumulativeBytes + res.totalBytes > maxBytes)) {
          throw new Error(
            `File "${rawPath}" exceeds maximum base64 injection size of ${maxBytes} bytes (cumulative limit).`
          );
        }
        const part = res.dataBase64 ? Buffer.from(res.dataBase64, "base64") : Buffer.alloc(0);
        totalDecoded += part.length;
        if (totalDecoded > maxBytes || cumulativeBytes + totalDecoded > maxBytes) {
          throw new Error(
            `File "${rawPath}" exceeds maximum base64 injection size of ${maxBytes} bytes (cumulative limit).`
          );
        }
        if (part.length > 0) {
          chunks.push(part);
        }
        if (res.eof) {
          break;
        }
        if (typeof res.nextOffset !== "number" || res.nextOffset <= offset) {
          throw new Error(`Invalid chunk progress while reading "${rawPath}" from device "${sourceDeviceId}"`);
        }
        offset = res.nextOffset;
      }
      fileBuffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks);
    } else {
      if (hasUnsafeNtfsPathSyntax(entry.path as string) || hasUnsafeNtfsPathSyntax(rawPath)) {
        throw new Error(
          `Invalid local file path in fileBase64Fields (NTFS alternate data streams and trailing dots/spaces are not allowed): ${rawPath}`
        );
      }
      const resolvedPath = path.resolve(rawPath);
      if (hasUnsafeNtfsPathSyntax(resolvedPath)) {
        throw new Error(
          `Invalid local file path in fileBase64Fields (NTFS alternate data streams and trailing dots/spaces are not allowed): ${resolvedPath}`
        );
      }
      if (isBlockedLocalUpstreamPath(resolvedPath)) {
        throw new Error(`Reading sensitive Nomsod runtime file via local fileBase64Fields is not allowed: ${resolvedPath}`);
      }
      const st = await fs.lstat(resolvedPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`Source must be a regular file (not a symlink or directory): ${resolvedPath}`);
      }
      const realPath = await fs.realpath(resolvedPath).catch(() => resolvedPath);
      if (isBlockedLocalUpstreamPath(realPath)) {
        throw new Error(`Reading sensitive Nomsod runtime file via local fileBase64Fields is not allowed: ${resolvedPath}`);
      }
      if (st.size > maxBytes || cumulativeBytes + st.size > maxBytes) {
        throw new Error(
          `File "${resolvedPath}" exceeds maximum base64 injection size of ${maxBytes} bytes (cumulative ${cumulativeBytes + st.size} bytes).`
        );
      }
      fileBuffer = await fs.readFile(resolvedPath);
    }

    cumulativeBytes += fileBuffer.length;
    if (cumulativeBytes > maxBytes) {
      throw new Error(
        `Cumulative fileBase64Fields size exceeds maximum of ${maxBytes} bytes.`
      );
    }

    const filename = extractBaseFilename(rawPath) || "file.bin";
    const mimeType = inferMimeTypeFromFilename(filename);
    const base64 = fileBuffer.toString("base64");
    setNestedArgValue(
      resolvedArgs,
      fieldSegments,
      entry.dataUri ? `data:${mimeType};base64,${base64}` : base64,
      "fileBase64Fields.field"
    );

    if (filenameSegments) {
      const existingFilename = getNestedArgValue(resolvedArgs, filenameSegments);
      if (existingFilename === undefined || existingFilename === null || existingFilename === "") {
        setNestedArgValue(resolvedArgs, filenameSegments, filename, "fileBase64Fields.filenameField");
      }
    }
    if (mimeTypeSegments) {
      const existingMime = getNestedArgValue(resolvedArgs, mimeTypeSegments);
      if (existingMime === undefined || existingMime === null || existingMime === "") {
        setNestedArgValue(resolvedArgs, mimeTypeSegments, mimeType, "fileBase64Fields.mimeTypeField");
      }
    }
  }

  return resolvedArgs;
}
