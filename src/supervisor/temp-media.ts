import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { URL } from "node:url";

export type TempMediaPeerProvider = () => Promise<string[]>;

export interface TempMediaStoreOptions {
  publicBase: string;
  defaultTtlSeconds?: number;
  minTtlSeconds?: number;
  maxTtlSeconds?: number;
  maxItems?: number;
  maxTotalBytes?: number;
  maxItemBytes?: number;
  sweepIntervalMs?: number;
  now?: () => number;
}

export interface TempMediaCreateInput {
  base64: string;
  mimeType: string;
  ttlSeconds?: number;
  maxViews?: number;
  filename?: string;
}

export interface TempMediaCreated {
  token: string;
  url: string;
  mimeType: string;
  bytes: number;
  expiresAt: number;
  ttlSeconds: number;
}

interface TempMediaEntry {
  token: string;
  data: Buffer;
  mimeType: string;
  bytes: number;
  createdAt: number;
  expiresAt: number;
  views: number;
  maxViews?: number;
  filename?: string;
  utf8Filename?: string;
}

const INLINE_IMAGE_MIME_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif"
]);

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{16,128}$/;

function extractBasename(raw?: string): string {
  if (!raw) return "";
  const parts = raw.split(/[\\/]/);
  return parts[parts.length - 1] ?? "";
}

function sanitizeAsciiFilename(raw?: string, fallback = "download"): string {
  const base = extractBasename(raw);
  const extMatch = base.match(/(\.[A-Za-z0-9]{1,16})$/);
  const ext = extMatch ? extMatch[1] : "";
  const rawStem = ext ? base.slice(0, -ext.length) : base;
  const stem = rawStem
    .replace(/[^A-Za-z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._]+|[._]+$/g, "");
  const safeStem = (stem || fallback).slice(0, Math.max(1, 80 - ext.length));
  return `${safeStem}${ext}`;
}

function sanitizeUtf8Filename(raw?: string): string | undefined {
  const base = extractBasename(raw)
    .replace(/[\u0000-\u001f\u007f-\u009f"'\\;]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "");
  if (!base) return undefined;
  const chars = Array.from(base);
  if (chars.length <= 160) return base;
  const extMatch = base.match(/(\.[A-Za-z0-9]{1,16})$/);
  const ext = extMatch ? extMatch[1] : "";
  const stemChars = Array.from(ext ? base.slice(0, -ext.length) : base);
  const clippedStem = stemChars.slice(0, Math.max(1, 160 - ext.length)).join("").trim();
  return clippedStem ? `${clippedStem}${ext}` : undefined;
}

function encodeRfc5987ValueChars(value: string): string {
  return encodeURIComponent(value).replace(
    /['()*]/g,
    ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

function buildContentDisposition(
  dispositionType: "inline" | "attachment",
  asciiFilename?: string,
  utf8Filename?: string
): string {
  const safeAscii = sanitizeAsciiFilename(asciiFilename || utf8Filename, "download");
  const safeUtf8 = sanitizeUtf8Filename(utf8Filename);
  if (safeUtf8 && safeUtf8 !== safeAscii) {
    return `${dispositionType}; filename="${safeAscii}"; filename*=UTF-8''${encodeRfc5987ValueChars(safeUtf8)}`;
  }
  return `${dispositionType}; filename="${safeAscii}"`;
}

function normalizeMimeType(raw: string): string {
  const normalized = (raw || "").split(";")[0].trim().toLowerCase();
  if (!/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(normalized)) {
    return "application/octet-stream";
  }
  return normalized;
}

const MEDIA_SECURITY_HEADERS: Record<string, string> = {
  "cache-control": "private, no-store, max-age=0",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
  "referrer-policy": "no-referrer",
  "content-security-policy": "default-src 'none'; img-src 'self'; style-src 'none'; script-src 'none'; sandbox"
};

const MEDIA_HOP_HEADER = "x-nomsod-media-hop";

function proxyPeerMedia(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  base: string,
  maxItemBytes: number
): Promise<boolean> {
  return new Promise(resolve => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const upstream = http.request(
      base.replace(/\/$/, "") + pathname,
      {
        method: req.method,
        timeout: 2_500,
        headers: {
          [MEDIA_HOP_HEADER]: "1"
        }
      },
      upstreamRes => {
        if (upstreamRes.statusCode !== 200) {
          upstreamRes.resume();
          finish(false);
          return;
        }

        const contentType = normalizeMimeType(
          String(upstreamRes.headers["content-type"] || "application/octet-stream")
        );
        const headers: Record<string, string> = {
          "content-type": contentType,
          ...MEDIA_SECURITY_HEADERS
        };
        const rawLength = upstreamRes.headers["content-length"];
        if (rawLength !== undefined) {
          const lenStr = String(rawLength).trim();
          if (!/^\d+$/.test(lenStr) || Number(lenStr) > maxItemBytes) {
            upstreamRes.resume();
            upstream.destroy();
            finish(false);
            return;
          }
          headers["content-length"] = lenStr;
        }
        const rawDisposition = upstreamRes.headers["content-disposition"];
        if (rawDisposition) {
          const dispStr = String(rawDisposition).replace(/[\r\n]/g, "");
          const filenameMatch = dispStr.match(/(?:^|;)\s*filename="([^"\\;\r\n]{1,120})"/i);
          const safeFilename = filenameMatch
            ? sanitizeAsciiFilename(filenameMatch[1], "download")
            : "download";
          const extMatch = dispStr.match(/(?:^|;)\s*filename\*=utf-8''([A-Za-z0-9!#$&+\-.^_`|~%]{1,640})/i);
          let safeUtf8: string | undefined;
          if (extMatch) {
            try {
              safeUtf8 = sanitizeUtf8Filename(decodeURIComponent(extMatch[1]));
            } catch {
              safeUtf8 = undefined;
            }
          }
          const isInline = INLINE_IMAGE_MIME_TYPES.has(contentType) && /^\s*inline\b/i.test(dispStr);
          headers["content-disposition"] = buildContentDisposition(
            isInline ? "inline" : "attachment",
            safeFilename,
            safeUtf8
          );
        } else if (!INLINE_IMAGE_MIME_TYPES.has(contentType)) {
          headers["content-disposition"] = "attachment; filename=\"download\"";
        }

        res.writeHead(200, headers);
        if (req.method === "HEAD") {
          upstreamRes.resume();
          res.end();
          finish(true);
          return;
        }

        upstream.setTimeout(30_000);
        let streamedBytes = 0;
        upstreamRes.on("data", (chunk: Buffer | string) => {
          streamedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
          if (streamedBytes > maxItemBytes) {
            upstream.destroy();
            upstreamRes.destroy();
            if (!res.destroyed) res.destroy();
          }
        });
        res.on("close", () => {
          if (!res.writableEnded && !upstream.destroyed) upstream.destroy();
        });
        upstreamRes.on("aborted", () => res.destroy());
        upstreamRes.on("error", () => res.destroy());
        upstreamRes.on("close", () => {
          if (!upstreamRes.complete && !res.writableEnded && !res.destroyed) {
            res.destroy();
          }
        });
        upstreamRes.pipe(res);
        finish(true);
      }
    );

    upstream.on("timeout", () => {
      upstream.destroy();
      if (res.headersSent) res.destroy();
      finish(false);
    });
    upstream.on("error", () => {
      if (res.headersSent && !res.writableEnded) res.destroy();
      finish(false);
    });
    upstream.end();
  });
}

export class TempMediaStore {
  private readonly publicBase: string;
  private readonly defaultTtlSeconds: number;
  private readonly minTtlSeconds: number;
  private readonly maxTtlSeconds: number;
  private readonly maxItems: number;
  private readonly maxTotalBytes: number;
  private readonly maxItemBytes: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, TempMediaEntry>();
  private totalBytes = 0;
  private sweepTimer: NodeJS.Timeout | null = null;

  constructor(options: TempMediaStoreOptions) {
    this.publicBase = options.publicBase.replace(/\/$/, "");
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? 600;
    this.minTtlSeconds = options.minTtlSeconds ?? 10;
    this.maxTtlSeconds = options.maxTtlSeconds ?? 3600;
    this.maxItems = options.maxItems ?? 50;
    this.maxTotalBytes = options.maxTotalBytes ?? 50 * 1024 * 1024;
    this.maxItemBytes = options.maxItemBytes ?? 15 * 1024 * 1024;
    this.now = options.now ?? (() => Date.now());

    const sweepIntervalMs = options.sweepIntervalMs ?? 60_000;
    if (sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => this.sweep(), sweepIntervalMs);
      this.sweepTimer.unref();
    }
  }

  create(input: TempMediaCreateInput): TempMediaCreated {
    if (!input.base64 || typeof input.base64 !== "string") {
      throw new Error("base64 image data is required");
    }

    const maxBase64Chars = Math.ceil((this.maxItemBytes * 4) / 3) + 64;
    if (input.base64.length > maxBase64Chars) {
      throw new Error(`media exceeds maximum size of ${this.maxItemBytes} bytes`);
    }

    const data = Buffer.from(input.base64, "base64");
    if (data.length === 0) {
      throw new Error("decoded media data is empty");
    }
    if (data.length > this.maxItemBytes) {
      throw new Error(`media exceeds maximum size of ${this.maxItemBytes} bytes`);
    }

    const rawTtl =
      typeof input.ttlSeconds === "number" && Number.isFinite(input.ttlSeconds)
        ? Math.floor(input.ttlSeconds)
        : this.defaultTtlSeconds;
    const ttlSeconds = Math.max(this.minTtlSeconds, Math.min(this.maxTtlSeconds, rawTtl));

    const maxViews =
      typeof input.maxViews === "number" && Number.isFinite(input.maxViews) && input.maxViews >= 1
        ? Math.floor(input.maxViews)
        : undefined;

    this.sweep();

    while (
      this.entries.size > 0 &&
      (this.entries.size >= this.maxItems || this.totalBytes + data.length > this.maxTotalBytes)
    ) {
      const oldestKey = this.entries.keys().next().value;
      if (!oldestKey) break;
      this.deleteEntry(oldestKey);
    }

    if (data.length > this.maxTotalBytes) {
      throw new Error(`media exceeds store capacity of ${this.maxTotalBytes} bytes`);
    }

    const token = randomBytes(24).toString("base64url");
    const createdAt = this.now();
    const expiresAt = createdAt + ttlSeconds * 1000;
    const mimeType = normalizeMimeType(input.mimeType);

    const utf8Filename = input.filename ? sanitizeUtf8Filename(input.filename) : undefined;
    const asciiFallback = INLINE_IMAGE_MIME_TYPES.has(mimeType) ? "image" : "download";
    this.entries.set(token, {
      token,
      data,
      mimeType,
      bytes: data.length,
      createdAt,
      expiresAt,
      views: 0,
      maxViews,
      filename: input.filename ? sanitizeAsciiFilename(input.filename, asciiFallback) : undefined,
      utf8Filename
    });
    this.totalBytes += data.length;

    return {
      token,
      url: `${this.publicBase}/m/${token}`,
      mimeType,
      bytes: data.length,
      expiresAt,
      ttlSeconds
    };
  }

  get(token: string, consumeView = true): { data: Buffer; mimeType: string; bytes: number; expiresAt: number; filename?: string; utf8Filename?: string } | null {
    if (!TOKEN_PATTERN.test(token)) return null;
    const entry = this.entries.get(token);
    if (!entry) return null;

    if (this.now() >= entry.expiresAt) {
      this.deleteEntry(token);
      return null;
    }

    if (consumeView) {
      entry.views += 1;
      if (entry.maxViews !== undefined && entry.views >= entry.maxViews) {
        this.deleteEntry(token);
      }
    }

    return {
      data: entry.data,
      mimeType: entry.mimeType,
      bytes: entry.bytes,
      expiresAt: entry.expiresAt,
      filename: entry.filename,
      utf8Filename: entry.utf8Filename
    };
  }

  async serveHttp(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    peerProvider?: TempMediaPeerProvider
  ): Promise<boolean> {
    if (!url.pathname.startsWith("/m/")) return false;

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
        allow: "GET, HEAD"
      });
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return true;
    }

    const token = url.pathname.slice(3);
    const isHead = req.method === "HEAD";
    const item = this.get(token, !isHead);

    if (!item) {
      const isPeerHop = Boolean(req.headers[MEDIA_HOP_HEADER]);
      if (!isPeerHop && TOKEN_PATTERN.test(token) && peerProvider) {
        const peers = await peerProvider().catch(() => []);
        for (const peer of peers) {
          if (await proxyPeerMedia(req, res, url.pathname, peer, this.maxItemBytes)) {
            return true;
          }
        }
      }

      res.writeHead(404, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
        "x-robots-tag": "noindex, nofollow"
      });
      if (!isHead) {
        res.end(JSON.stringify({ error: "media_not_found_or_expired" }));
      } else {
        res.end();
      }
      return true;
    }

    const isInlineSafe = INLINE_IMAGE_MIME_TYPES.has(item.mimeType);
    const headers: Record<string, string> = {
      "content-type": item.mimeType,
      "content-length": String(item.bytes),
      ...MEDIA_SECURITY_HEADERS
    };

    if (!isInlineSafe) {
      headers["content-disposition"] = buildContentDisposition(
        "attachment",
        item.filename || "download",
        item.utf8Filename
      );
    }

    res.writeHead(200, headers);
    if (isHead) {
      res.end();
    } else {
      res.end(item.data);
    }
    return true;
  }

  sweep(): number {
    const current = this.now();
    let removed = 0;
    for (const [token, entry] of this.entries) {
      if (current >= entry.expiresAt) {
        this.deleteEntry(token);
        removed += 1;
      }
    }
    return removed;
  }

  stats(): { items: number; totalBytes: number } {
    return {
      items: this.entries.size,
      totalBytes: this.totalBytes
    };
  }

  stop(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.entries.clear();
    this.totalBytes = 0;
  }

  private deleteEntry(token: string): void {
    const existing = this.entries.get(token);
    if (!existing) return;
    this.entries.delete(token);
    this.totalBytes = Math.max(0, this.totalBytes - existing.bytes);
  }
}
