import { createHash, randomBytes } from "node:crypto";
import dns from "node:dns/promises";
import { constants as fsConstants, createReadStream, createWriteStream, promises as fs } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { captureFileBackup } from "./file-backup.js";
import { assertSafeSystemWritePath } from "./file-safety-and-lint.js";
import { renameWithRetry, requiredString } from "./system-info-helper.js";
import { resolveAgentTempDir } from "./temp-dir.js";

const BLOCKED_METADATA_HOSTS = new Set([
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data"
]);

function getNomsodInternalPorts(): Set<number> {
  const ports = new Set<number>([
    3219, 3220, 3221, 3222, 3223, 3224, 3225, 3230, 3231, 3232,
    34100, 34101, 34102, 34103, 34104, 34105, 34106, 34120, 34121, 34122
  ]);
  for (const key of [
    "NOMSOD_GATEWAY_PORT",
    "NOMSOD_INTERNAL_PORT",
    "NOMSOD_CONTROL_PORT",
    "NOMSOD_PEER_PORT",
    "NOMSOD_AGENT_PORT",
    "NOMSOD_RUNTIME_PORT_A",
    "NOMSOD_RUNTIME_PORT_B",
    "NOMSOD_AGENT_WORKER_PORT",
    "NOMSOD_AGENT_WORKER_PORT_A",
    "NOMSOD_AGENT_WORKER_PORT_B",
    "NOMSOD_CLOUDFLARED_METRICS_PORT",
    "NOMSOD_AGENT_GUARDIAN_HEALTH_PORT"
  ]) {
    const val = Number(process.env[key]);
    if (Number.isInteger(val) && val > 0 && val <= 65535) {
      ports.add(val);
      if (key === "NOMSOD_GATEWAY_PORT") {
        for (const offset of [1, 2, 3, 5]) {
          if (val + offset <= 65535) ports.add(val + offset);
        }
      }
    }
  }
  return ports;
}

function classifyBinarySourceIp(rawIp: string): "blocked" | "internal" | "public" {
  let ip = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith("::ffff:")) {
    const mapped = ip.slice(7);
    if (net.isIPv4(mapped)) {
      ip = mapped;
    } else {
      const hexParts = mapped.split(":");
      if (hexParts.length === 2 && /^[0-9a-f]{1,4}$/.test(hexParts[0]) && /^[0-9a-f]{1,4}$/.test(hexParts[1])) {
        const hi = parseInt(hexParts[0], 16);
        const lo = parseInt(hexParts[1], 16);
        ip = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      } else {
        return "blocked";
      }
    }
  }

  if (net.isIPv4(ip)) {
    const parts = ip.split(".").map(Number);
    const [a, b] = parts;
    if (a === 0) return "blocked";
    if (a === 169 && b === 254) return "blocked"; // Cloud metadata & link-local
    if (a === 100 && b >= 64 && b <= 127) return "blocked"; // CGNAT / Tailscale
    if (a >= 224) return "blocked"; // Multicast & reserved
    if (a === 127) return "internal"; // Loopback
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) {
      return "internal"; // RFC1918 LAN
    }
    return "public";
  }

  if (net.isIPv6(ip)) {
    if (ip === "::" || ip === "0:0:0:0:0:0:0:0") return "blocked";
    if (ip === "::1") return "internal";
    // Block deprecated IPv4-compatible IPv6 addresses (::a.b.c.d or ::/96)
    if (ip.startsWith("::") && ip !== "::1") {
      return "blocked";
    }
    if (ip.startsWith("0:0:0:0:0:0:")) {
      return "blocked";
    }
    if (ip.startsWith("fe8") || ip.startsWith("fe9") || ip.startsWith("fea") || ip.startsWith("feb")) {
      return "blocked"; // Link-local fe80::/10
    }
    if (ip.startsWith("fc") || ip.startsWith("fd")) return "blocked"; // ULA / AWS EC2 IMDSv2 fd00:ec2::254
    if (ip.startsWith("ff")) return "blocked"; // Multicast
    if (ip.startsWith("64:ff9b:")) return "blocked"; // NAT64 well-known / local-use prefix (RFC 6052 / 8215)
    if (ip.startsWith("2002:")) return "blocked"; // 6to4 tunnel prefix (RFC 3056)
    if (ip.startsWith("2001:0:") || ip.startsWith("2001::")) return "blocked"; // Teredo (RFC 4380)
    return "public";
  }

  return "blocked";
}

export async function assertSafeBinarySourceUrl(
  parsedUrl: URL
): Promise<{ pinnedAddress: string; family: 4 | 6 }> {
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    throw new Error(`sourceUrl must use http:// or https:// protocol (got ${parsedUrl.protocol})`);
  }
  const hostname = parsedUrl.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (!hostname) {
    throw new Error("sourceUrl must specify a valid hostname");
  }
  if (BLOCKED_METADATA_HOSTS.has(hostname) || hostname.endsWith(".internal")) {
    throw new Error(`Blocked sourceUrl metadata/internal host: ${hostname}`);
  }
  const effectivePort = parsedUrl.port
    ? Number(parsedUrl.port)
    : parsedUrl.protocol === "https:"
      ? 443
      : 80;
  const blockedPorts = getNomsodInternalPorts();

  const ips: string[] = [];
  if (net.isIP(hostname)) {
    ips.push(hostname);
  } else {
    try {
      const records = await dns.lookup(hostname, { all: true, verbatim: true });
      for (const r of records) {
        if (r.address) ips.push(r.address);
      }
    } catch {
      throw new Error(`Failed to resolve sourceUrl hostname: ${hostname}`);
    }
  }
  if (ips.length === 0) {
    throw new Error(`No IP addresses resolved for sourceUrl hostname: ${hostname}`);
  }
  for (const ip of ips) {
    const kind = classifyBinarySourceIp(ip);
    if (kind === "blocked") {
      throw new Error(`Blocked sourceUrl address (${ip}) for host ${hostname}`);
    }
    if (kind === "internal" && blockedPorts.has(effectivePort)) {
      throw new Error(
        `Blocked sourceUrl targeting Nomsod internal port ${effectivePort} on ${hostname} (${ip})`
      );
    }
  }
  const pinnedAddress = ips[0];
  const family: 4 | 6 = net.isIPv6(pinnedAddress) ? 6 : 4;
  return { pinnedAddress, family };
}

interface PinnedHttpResponse {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  stream: http.IncomingMessage;
}

function requestWithPinnedAddress(
  targetUrl: URL,
  pinnedAddress: string,
  family: 4 | 6,
  timeoutMs: number
): Promise<PinnedHttpResponse> {
  return new Promise((resolve, reject) => {
    const isHttps = targetUrl.protocol === "https:";
    const transport = isHttps ? https : http;
    const pinnedLookup: http.RequestOptions["lookup"] = ((
      _hostname: string,
      options: unknown,
      callback?: (...args: unknown[]) => void
    ) => {
      const cb = typeof options === "function" ? options : callback;
      if (typeof cb !== "function") return;
      const wantsAll = typeof options === "object" && options !== null && Boolean((options as { all?: boolean }).all);
      if (wantsAll) {
        cb(null, [{ address: pinnedAddress, family }]);
      } else {
        cb(null, pinnedAddress, family);
      }
    }) as http.RequestOptions["lookup"];

    const req = transport.request(
      targetUrl,
      {
        method: "GET",
        lookup: pinnedLookup,
        timeout: timeoutMs,
        ...(isHttps && !net.isIP(targetUrl.hostname)
          ? { servername: targetUrl.hostname }
          : {})
      },
      res => {
        resolve({
          status: res.statusCode ?? 0,
          statusText: res.statusMessage ?? "",
          headers: res.headers,
          stream: res
        });
      }
    );

    req.on("timeout", () => {
      req.destroy(new Error(`sourceUrl request timed out after ${timeoutMs}ms`));
    });
    req.on("error", err => {
      reject(err);
    });
    req.end();
  });
}

async function fetchValidatedSourceUrl(
  initialUrl: URL,
  timeoutMs: number
): Promise<{ response: PinnedHttpResponse; finalUrl: URL }> {
  const MAX_REDIRECTS = 5;
  const deadline = Date.now() + timeoutMs;
  let currentUrl = initialUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const { pinnedAddress, family } = await assertSafeBinarySourceUrl(currentUrl);
    const remainingMs = Math.max(1_000, deadline - Date.now());
    const response = await requestWithPinnedAddress(currentUrl, pinnedAddress, family, remainingMs);
    if (response.status >= 300 && response.status < 400) {
      const rawLocation = response.headers.location;
      const location = Array.isArray(rawLocation) ? rawLocation[0] : rawLocation;
      response.stream.resume();
      response.stream.destroy();
      if (!location) {
        throw new Error(`Redirect response (HTTP ${response.status}) missing Location header`);
      }
      if (hop >= MAX_REDIRECTS) {
        throw new Error(`sourceUrl exceeded maximum redirects (${MAX_REDIRECTS})`);
      }
      try {
        currentUrl = new URL(location, currentUrl);
      } catch {
        throw new Error(`Invalid redirect Location URL: ${location}`);
      }
      continue;
    }
    return { response, finalUrl: currentUrl };
  }

  throw new Error(`sourceUrl exceeded maximum redirects (${MAX_REDIRECTS})`);
}

export function isBinaryFsAction(method: string): boolean {
  return method === "fs.read_chunk" || method === "fs.write_chunk" || method === "fs.write_binary";
}

export async function executeBinaryFsAction(
  method: string,
  params: Record<string, unknown>
): Promise<unknown> {
  switch (method) {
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
        const { response } = await fetchValidatedSourceUrl(parsedSourceUrl, timeoutMs);
        if (response.status < 200 || response.status >= 300) {
          response.stream.resume();
          response.stream.destroy();
          throw new Error(`Failed to download sourceUrl: HTTP ${response.status} ${response.statusText}`);
        }
        const rawContentLength = response.headers["content-length"];
        const contentLengthHeader = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
        if (contentLengthHeader) {
          const declaredSize = Number(contentLengthHeader);
          if (Number.isFinite(declaredSize) && declaredSize > maxBytes) {
            response.stream.resume();
            response.stream.destroy();
            throw new Error(`File exceeds maximum size of ${maxBytes} bytes.`);
          }
        }
        const rawContentType = response.headers["content-type"];
        const contentTypeStr = Array.isArray(rawContentType) ? rawContentType[0] : rawContentType;
        const contentType = contentTypeStr?.split(";")[0]?.trim() || undefined;
        const tmpSibling = `${target}.nomsod-bin-${process.pid}-${Date.now()}-${randomBytes(4).toString("hex")}.tmp`;
        const hash = createHash("sha256");
        let bytesWritten = 0;
        const ws = createWriteStream(tmpSibling);
        let streamError: Error | null = null;
        ws.on("error", err => {
          if (!streamError) streamError = err;
        });
        try {
          for await (const rawChunk of response.stream) {
            if (streamError) throw streamError;
            const value = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
            if (value.byteLength === 0) continue;
            bytesWritten += value.byteLength;
            if (bytesWritten > maxBytes) {
              response.stream.destroy();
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

    default:
      throw new Error(`Unsupported agent method: ${method}`);
  }
}
