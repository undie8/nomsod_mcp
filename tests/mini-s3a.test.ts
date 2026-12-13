import {
  createHash,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject
} from "node:crypto";
import { promises as fs } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { gunzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import { parseMiniServerEnv } from "../src/bootstrap/mini.js";
import {
  AUDIT_GENESIS_HASH,
  HashChainedAuditLog,
  MiniAuditHub,
  redactMiniSecrets,
  redactMiniValue
} from "../src/mini/audit-log.js";
import {
  JwksCache,
  verifyAsymmetricJwt,
  verifyCloudflareAccessJwt,
  verifyGoogleIdToken,
  type JwkKeyEntry
} from "../src/mini/jwt-jwks.js";
import {
  ADMIN_BIND_COOKIE,
  ADMIN_SESSION_COOKIE,
  MINI_BIND_COOKIE,
  parseStrictSingleCookie,
  validateSafeNextPath
} from "../src/mini/mini-oauth.js";
import { computePkceS256 } from "../src/mini/mini-oauth-store.js";
import {
  MiniSsrfError,
  assertSafeMiniHttpsUrl,
  isBlockedMiniIp,
  resolveAndPinMiniHttpsUrl,
  testMiniRelayEndpoint
} from "../src/mini/mini-ssrf.js";
import { MiniRuntimeGuardError } from "../src/mini/runtime-guard.js";
import { MiniServer, isDisabledMiniRoute } from "../src/mini/server.js";
import {
  ExportTicketStore,
  MiniExportError,
  streamClusterTarGz
} from "../src/mini/streaming-export.js";
import { TenantManager } from "../src/mini/tenant-manager.js";

const MINI_ORIGIN = "https://mini.nomsod.net";
const ADMIN_ORIGIN = "https://admin-mini.nomsod.net";
const MINI_HOST = "mini.nomsod.net";
const ADMIN_HOST = "admin-mini.nomsod.net";
const GOOGLE_CLIENT_ID = "test-google-client-id.apps.googleusercontent.com";
const GOOGLE_CLIENT_SECRET = "test-google-client-secret-value";
const CF_TEAM_DOMAIN = "nomsod-test.cloudflareaccess.com";
const CF_ACCESS_AUD = "cf-access-audience-tag-0123456789abcdef";
const ADMIN_EMAIL = "admin@example.com";
const ADMIN_ACTOR = "admin:admin@example.com" as const;
const ADMIN_SESSION_SECRET = "s".repeat(48);
const REDIRECT_URI = "http://127.0.0.1:45678/callback";

const tempDirs: string[] = [];
const activeServers: MiniServer[] = [];
const activeSockets: WebSocket[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createRsaSigner(kid: string): {
  privateKey: KeyObject;
  jwk: JwkKeyEntry;
  signJwt: (payload: Record<string, unknown>, headerOverrides?: Record<string, unknown>) => string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const exported = publicKey.export({ format: "jwk" }) as JwkKeyEntry;
  const jwk: JwkKeyEntry = { ...exported, kid, use: "sig", alg: "RS256" };
  const signJwt = (
    payload: Record<string, unknown>,
    headerOverrides?: Record<string, unknown>
  ): string => {
    const header = { alg: "RS256", typ: "JWT", kid, ...headerOverrides };
    const h = Buffer.from(JSON.stringify(header)).toString("base64url");
    const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const sig = cryptoSign("RSA-SHA256", Buffer.from(`${h}.${p}`, "ascii"), privateKey).toString(
      "base64url"
    );
    return `${h}.${p}.${sig}`;
  };
  return { privateKey, jwk, signJwt };
}

interface RawHttpResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
  json: <T = Record<string, unknown>>() => T;
}

function rawRequest(params: {
  port: number;
  hostHeader: string;
  method?: string;
  path: string;
  headers?: Record<string, string | string[]>;
  body?: string;
}): Promise<RawHttpResponse> {
  return new Promise((resolve, reject) => {
    const reqHeaders: Record<string, string | string[]> = {
      host: params.hostHeader,
      connection: "close",
      ...params.headers
    };
    if (params.body !== undefined) {
      reqHeaders["content-length"] = String(Buffer.byteLength(params.body, "utf8"));
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port: params.port,
        method: params.method ?? "GET",
        path: params.path,
        headers: reqHeaders,
        agent: false
      },
      res => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: <T = Record<string, unknown>>() => JSON.parse(body) as T
          });
        });
      }
    );
    req.on("error", reject);
    if (params.body !== undefined) req.write(params.body);
    req.end();
  });
}

function extractSetCookieValue(
  setCookie: string[] | string | undefined,
  name: string
): string | null {
  const list = Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : [];
  for (const item of list) {
    const first = item.split(";")[0]?.trim() ?? "";
    const eq = first.indexOf("=");
    if (eq > 0 && first.slice(0, eq) === name) {
      return first.slice(eq + 1);
    }
  }
  return null;
}

function parseUstarEntries(tarBuf: Buffer): Array<{ name: string; content: Buffer }> {
  const entries: Array<{ name: string; content: Buffer }> = [];
  let offset = 0;
  while (offset + 512 <= tarBuf.byteLength) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every(b => b === 0)) break;
    const rawName = header.subarray(0, 100).toString("utf8").replace(/\0.*$/, "");
    const rawPrefix = header.subarray(345, 500).toString("utf8").replace(/\0.*$/, "");
    const name = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const sizeOctal = header.subarray(124, 136).toString("ascii").replace(/\0.*$/, "").trim();
    const size = parseInt(sizeOctal, 8);
    const start = offset + 512;
    entries.push({ name, content: Buffer.from(tarBuf.subarray(start, start + size)) });
    offset = start + Math.ceil(size / 512) * 512;
  }
  return entries;
}

afterEach(async () => {
  while (activeSockets.length > 0) {
    const ws = activeSockets.pop();
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.on("error", () => undefined);
      ws.terminate();
    }
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("HashChainedAuditLog and secret redaction", () => {
  it("chains entries across reopen and detects hash or sequence tampering", async () => {
    const dir = await makeTempDir("nomsod-mini-audit-");
    const logPath = path.join(dir, "audit.jsonl");

    const log1 = new HashChainedAuditLog(logPath, () => 1_700_000_000_000);
    const r1 = await log1.append({ event: "invite_user", outcome: "ok", actorId: ADMIN_ACTOR });
    const r2 = await log1.append({ event: "suspend_user", outcome: "ok", actorId: ADMIN_ACTOR });
    expect(r1.prevHash).toBe(AUDIT_GENESIS_HASH);
    expect(r2.prevHash).toBe(r1.entryHash);

    const log2 = new HashChainedAuditLog(logPath, () => 1_700_000_001_000);
    const r3 = await log2.append({ event: "resume_user", outcome: "ok", actorId: ADMIN_ACTOR });
    expect(r3.seq).toBe(3);
    expect(r3.prevHash).toBe(r2.entryHash);
    expect(await HashChainedAuditLog.verifyFile(logPath)).toEqual({
      ok: true,
      count: 3,
      headHash: r3.entryHash
    });

    const lines = (await fs.readFile(logPath, "utf8")).trim().split("\n");
    const tamperedHash = lines.slice();
    tamperedHash[1] = tamperedHash[1]!.replace("suspend_user", "tampered_evt");
    await fs.writeFile(logPath, `${tamperedHash.join("\n")}\n`, "utf8");
    expect(await HashChainedAuditLog.verifyFile(logPath)).toMatchObject({
      ok: false,
      errorLine: 2,
      reason: "hash_mismatch"
    });

    const tamperedSeq = lines.slice();
    tamperedSeq[2] = tamperedSeq[2]!.replace('"seq":3', '"seq":9');
    await fs.writeFile(logPath, `${tamperedSeq.join("\n")}\n`, "utf8");
    expect(await HashChainedAuditLog.verifyFile(logPath)).toMatchObject({
      ok: false,
      errorLine: 3,
      reason: "chain_broken"
    });
  });

  it("redacts prefixed tokens, auth headers, __Host- cookies, sensitive keys, and writes owner-visible logs", async () => {
    const dir = await makeTempDir("nomsod-mini-redact-");
    const raw =
      "enroll=nme_AbCdEf123456 dev=nmd_ZyXwVu987654 acc=nma_QwErTy112233 " +
      "Authorization: Bearer superSecretBearer123 Cookie: __Host-nomsod_mini_portal=sess_secret_99 raw=myCustomSecret42";
    const redacted = redactMiniSecrets(raw, ["myCustomSecret42"]);
    for (const leaked of [
      "nme_AbCdEf123456",
      "nmd_ZyXwVu987654",
      "nma_QwErTy112233",
      "superSecretBearer123",
      "sess_secret_99",
      "myCustomSecret42"
    ]) {
      expect(redacted).not.toContain(leaked);
    }

    const obj = redactMiniValue({
      label: "relay",
      botToken: "12345:secret",
      authorization: "Bearer abcdefgh1234",
      nested: { clientSecret: "topsecret", ok: true }
    }) as Record<string, unknown>;
    expect(obj.label).toBe("relay");
    expect(obj.botToken).toBe("[REDACTED]");
    expect(obj.authorization).toBe("[REDACTED]");
    expect(obj.nested).toEqual({ clientSecret: "[REDACTED]", ok: true });

    const hub = new MiniAuditHub(dir, () => 1_700_000_000_000);
    const cid = "mini_abcdef012345";
    await hub.appendTenantOwnerVisibleEvent(cid, {
      event: "access_mode_override",
      outcome: "ok",
      detail: { reason: "local break-glass", apiKey: "should-not-leak" }
    });
    const ownerLogPath = path.join(dir, "tenants", cid, "audit", "owner-visible.jsonl");
    expect(await HashChainedAuditLog.verifyFile(ownerLogPath)).toMatchObject({ ok: true, count: 1 });
    expect(await fs.readFile(ownerLogPath, "utf8")).not.toContain("should-not-leak");
  });
});

describe("mini-ssrf strict outbound HTTPS guard", () => {
  it("blocks private, loopback, Tailscale, link-local, mapped IPv6, and NAT64 ranges", () => {
    for (const ip of [
      "0.0.0.0",
      "10.0.0.1",
      "100.64.0.5",
      "127.0.0.1",
      "169.254.169.254",
      "172.17.0.1",
      "192.168.1.10",
      "198.18.0.1",
      "224.0.0.1",
      "::",
      "::1",
      "fe80::1",
      "fd7a:115c:a1e0::1",
      "::ffff:127.0.0.1",
      "64:ff9b::10.0.0.1"
    ]) {
      expect(isBlockedMiniIp(ip), ip).toBe(true);
    }
    expect(isBlockedMiniIp("93.184.216.34")).toBe(false);
    expect(isBlockedMiniIp("93.184.216.34", new Set(["93.184.216.34"]))).toBe(true);

    for (const badUrl of [
      "http://example.com/hook",
      "https://example.com:8443/hook",
      "https://user:pass@example.com/hook",
      "https://localhost/hook",
      "https://metadata.google.internal/computeMetadata",
      "https://127.0.0.1/hook",
      "https://10.0.0.1/hook"
    ]) {
      expect(() => assertSafeMiniHttpsUrl(badUrl), badUrl).toThrow(MiniSsrfError);
    }
  });

  it("pins resolved public DNS addresses, denies blocked/empty DNS, and redacts relay probe results", async () => {
    const pinned = await resolveAndPinMiniHttpsUrl("https://hooks.example.com/notify", {
      lookupHost: async () => [{ address: "93.184.216.34", family: 4 }]
    });
    expect(pinned.address).toBe("93.184.216.34");
    expect(pinned.family).toBe(4);

    await expect(
      resolveAndPinMiniHttpsUrl("https://dual.example.com/notify", {
        lookupHost: async () => [
          { address: "93.184.216.34", family: 4 },
          { address: "100.64.0.12", family: 4 }
        ]
      })
    ).rejects.toMatchObject({ code: "ip_forbidden" });

    await expect(
      resolveAndPinMiniHttpsUrl("https://empty.example.com", { lookupHost: async () => [] })
    ).rejects.toMatchObject({ code: "dns_empty" });

    await expect(
      resolveAndPinMiniHttpsUrl("https://fail.example.com", {
        lookupHost: async () => {
          throw new Error("ENOTFOUND");
        }
      })
    ).rejects.toMatchObject({ code: "dns_failed" });

    const probe = await testMiniRelayEndpoint("https://192.168.1.50/secret-path", {
      now: () => 5_000
    });
    expect(probe).toEqual({ ok: false, errorClass: "ip_forbidden", latencyMs: 0 });
    expect(Object.keys(probe).sort()).toEqual(["errorClass", "latencyMs", "ok"]);
  });
});

describe("jwt-jwks asymmetric verifier", () => {
  it("verifies RS256 Google ID tokens and CF Access JWTs while rejecting weak/tampered tokens", async () => {
    const signer = createRsaSigner("kid-1");
    const jwks = JwksCache.fromStaticKeys([signer.jwk]);
    const nowSec = 1_700_000_000;

    const noneTok = `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(
      JSON.stringify({ exp: nowSec + 300 })
    ).toString("base64url")}.sig`;
    expect(await verifyAsymmetricJwt(noneTok, jwks, nowSec)).toMatchObject({
      ok: false,
      reason: "disallowed_alg"
    });
    const hsTok = signer.signJwt({ exp: nowSec + 300 }, { alg: "HS256" });
    expect(await verifyAsymmetricJwt(hsTok, jwks, nowSec)).toMatchObject({
      ok: false,
      reason: "disallowed_alg"
    });

    const validGoogle = signer.signJwt({
      iss: "https://accounts.google.com",
      aud: GOOGLE_CLIENT_ID,
      sub: "google-sub-1",
      email: "Alice@Example.com",
      email_verified: true,
      nonce: "nonce-123",
      exp: nowSec + 300
    });
    expect(
      await verifyGoogleIdToken({
        idToken: validGoogle,
        expectedClientId: GOOGLE_CLIENT_ID,
        expectedNonce: "nonce-123",
        jwks,
        nowSec
      })
    ).toEqual({
      ok: true,
      email: "alice@example.com",
      googleSub: "google-sub-1",
      emailVerified: true
    });

    const parts = validGoogle.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${parts[2]!.slice(0, -4)}AAAA`;
    expect(
      await verifyGoogleIdToken({
        idToken: tampered,
        expectedClientId: GOOGLE_CLIENT_ID,
        expectedNonce: "nonce-123",
        jwks,
        nowSec
      })
    ).toMatchObject({ ok: false, reason: "invalid_signature" });

    expect(
      await verifyGoogleIdToken({
        idToken: signer.signJwt({
          iss: "https://evil.example",
          aud: GOOGLE_CLIENT_ID,
          sub: "s",
          email: "a@example.com",
          email_verified: true,
          nonce: "n",
          exp: nowSec + 300
        }),
        expectedClientId: GOOGLE_CLIENT_ID,
        expectedNonce: "n",
        jwks,
        nowSec
      })
    ).toMatchObject({ ok: false, reason: "invalid_issuer" });

    expect(
      await verifyGoogleIdToken({
        idToken: signer.signJwt({
          iss: "https://accounts.google.com",
          aud: "wrong-aud",
          sub: "s",
          email: "a@example.com",
          email_verified: true,
          nonce: "n",
          exp: nowSec + 300
        }),
        expectedClientId: GOOGLE_CLIENT_ID,
        expectedNonce: "n",
        jwks,
        nowSec
      })
    ).toMatchObject({ ok: false, reason: "invalid_audience" });

    expect(
      await verifyGoogleIdToken({
        idToken: validGoogle,
        expectedClientId: GOOGLE_CLIENT_ID,
        expectedNonce: "wrong-nonce",
        jwks,
        nowSec
      })
    ).toMatchObject({ ok: false, reason: "nonce_mismatch" });

    expect(
      await verifyGoogleIdToken({
        idToken: validGoogle,
        expectedClientId: GOOGLE_CLIENT_ID,
        expectedNonce: "nonce-123",
        jwks,
        nowSec: nowSec + 400
      })
    ).toMatchObject({ ok: false, reason: "token_expired" });

    expect(
      await verifyGoogleIdToken({
        idToken: signer.signJwt({
          iss: "https://accounts.google.com",
          aud: GOOGLE_CLIENT_ID,
          sub: "s",
          email: "a@example.com",
          email_verified: false,
          nonce: "n",
          exp: nowSec + 300
        }),
        expectedClientId: GOOGLE_CLIENT_ID,
        expectedNonce: "n",
        jwks,
        nowSec
      })
    ).toMatchObject({ ok: false, reason: "email_unverified" });

    const validCf = signer.signJwt({
      iss: `https://${CF_TEAM_DOMAIN}`,
      aud: ["other-aud", CF_ACCESS_AUD],
      email: ADMIN_EMAIL,
      sub: "cf-sub-1",
      exp: nowSec + 300
    });
    expect(
      await verifyCloudflareAccessJwt({
        token: validCf,
        teamDomain: CF_TEAM_DOMAIN,
        expectedAud: CF_ACCESS_AUD,
        jwks,
        nowSec
      })
    ).toEqual({ ok: true, email: ADMIN_EMAIL, sub: "cf-sub-1" });
  });
});

describe("streaming-export tar.gz archives and single-use tickets", () => {
  it("streams verified tar.gz excluding secrets, scrubs relay configs, and aborts cleanly mid-stream", async () => {
    const dir = await makeTempDir("nomsod-mini-export-");
    const cid = "mini_112233445566";
    const cRoot = path.join(dir, cid);
    await fs.mkdir(path.join(cRoot, "notes"), { recursive: true });
    await fs.mkdir(path.join(cRoot, "relays"), { recursive: true });
    await fs.mkdir(path.join(cRoot, "secrets"), { recursive: true });
    await fs.writeFile(path.join(cRoot, "notes", "hello.txt"), "hello mini world\n", "utf8");
    await fs.writeFile(
      path.join(cRoot, "relays", "tg.json"),
      JSON.stringify({
        name: "Alerts",
        botToken: "999:tg-secret-token",
        secret: "webhook-secret",
        authorization: "Bearer secret-auth-value"
      }),
      "utf8"
    );
    await fs.writeFile(path.join(cRoot, "secrets.json"), "nope", "utf8");
    await fs.writeFile(path.join(cRoot, "cluster-secrets.enc.json"), "nope", "utf8");
    await fs.writeFile(path.join(cRoot, "secrets", "a.txt"), "nope", "utf8");
    await fs.writeFile(path.join(cRoot, "temp.tmp"), "nope", "utf8");
    await fs.writeFile(path.join(cRoot, "tls.key"), "nope", "utf8");

    const manager = new TenantManager<{ id: string }>({
      tenantsRoot: dir,
      maxExportsPerCluster: 1,
      openBundle: async id => ({ id })
    });
    try {
      const okChunks: Buffer[] = [];
      const okDest = new Writable({
        write(chunk: Buffer, _enc, cb) {
          okChunks.push(Buffer.from(chunk));
          cb();
        }
      });
      await streamClusterTarGz({
        tenantsRoot: dir,
        clusterId: cid,
        tenantManager: manager,
        destination: okDest,
        nowMs: 1_700_000_000_000
      });
      const tarBuf = gunzipSync(Buffer.concat(okChunks));
      const entries = parseUstarEntries(tarBuf);
      const names = entries.map(e => e.name);
      expect(names).toEqual(["notes/hello.txt", "relays/tg.json", "manifest.json"]);

      const relayJson = JSON.parse(entries[1]!.content.toString("utf8")) as Record<string, unknown>;
      expect(relayJson).toEqual({
        name: "Alerts",
        botToken: "[REDACTED]",
        secret: "[REDACTED]",
        authorization: "[REDACTED]"
      });
      const manifest = JSON.parse(entries[2]!.content.toString("utf8")) as {
        clusterId: string;
        entries: Array<{ path: string; size: number; sha256: string }>;
      };
      expect(manifest.clusterId).toBe(cid);
      for (const m of manifest.entries) {
        const entry = entries.find(e => e.name === m.path)!;
        expect(entry.content.byteLength).toBe(m.size);
        expect(createHash("sha256").update(entry.content).digest("hex")).toBe(m.sha256);
      }

      // Mid-stream failure destroys destination stream and releases pinned export slot.
      const failChunks: Buffer[] = [];
      const failDest = new Writable({
        write(chunk: Buffer, _enc, cb) {
          failChunks.push(Buffer.from(chunk));
          cb();
        }
      });
      let seen = 0;
      await expect(
        streamClusterTarGz({
          tenantsRoot: dir,
          clusterId: cid,
          tenantManager: manager,
          destination: failDest,
          beforeFileRead: () => {
            seen += 1;
            if (seen === 2) throw new Error("simulated_io_error");
          }
        })
      ).rejects.toThrow("simulated_io_error");
      expect(failDest.destroyed).toBe(true);
      expect(() => gunzipSync(Buffer.concat(failChunks))).toThrow();
      expect(manager.getEntryState(cid)?.pinCount ?? 0).toBe(0);
      const slotAfterFail = await manager.acquireExportSlot(cid);
      slotAfterFail.release();
    } finally {
      await manager.closeAll();
    }

    const tickets = new ExportTicketStore(() => 10_000);
    const issued = tickets.issue({
      clusterId: cid,
      claimedActorEmail: ADMIN_EMAIL,
      surface: "admin-rpc",
      keyId: "key-a"
    });
    expect(issued.ticketId.startsWith("nmx_")).toBe(true);
    expect(() =>
      tickets.consume({
        ticketId: issued.ticketId,
        claimedActorEmail: "other@example.com",
        surface: "admin-rpc",
        keyId: "key-a"
      })
    ).toThrow(MiniExportError);
    expect(() =>
      tickets.consume({
        ticketId: issued.ticketId,
        claimedActorEmail: ADMIN_EMAIL,
        surface: "mini-admin",
        keyId: "key-a"
      })
    ).toThrow(MiniExportError);
    expect(() =>
      tickets.consume({
        ticketId: issued.ticketId,
        claimedActorEmail: ADMIN_EMAIL,
        surface: "admin-rpc",
        keyId: "key-b"
      })
    ).toThrow(MiniExportError);

    const consumed = tickets.consume({
      ticketId: issued.ticketId,
      claimedActorEmail: ADMIN_EMAIL,
      surface: "admin-rpc",
      keyId: "key-a"
    });
    expect(consumed.clusterId).toBe(cid);
    expect(() =>
      tickets.consume({
        ticketId: issued.ticketId,
        claimedActorEmail: ADMIN_EMAIL,
        surface: "admin-rpc",
        keyId: "key-a"
      })
    ).toThrow(MiniExportError);
  });
});

describe("parseStrictSingleCookie and validateSafeNextPath", () => {
  it("fails closed on duplicate cookies across rawHeaders or within one Cookie header", () => {
    expect(
      parseStrictSingleCookie({ rawHeaders: ["Cookie", "a=1; b=2"], headers: {} }, "a")
    ).toEqual({ ok: true, value: "1" });
    expect(parseStrictSingleCookie({ rawHeaders: [], headers: {} }, "a")).toEqual({
      ok: true,
      value: null
    });
    expect(
      parseStrictSingleCookie(
        { rawHeaders: ["Cookie", "a=1", "cookie", "a=2"], headers: {} },
        "a"
      )
    ).toEqual({ ok: false, reason: "duplicate_cookie" });
    expect(
      parseStrictSingleCookie({ rawHeaders: ["Cookie", "a=1; a=2"], headers: {} }, "a")
    ).toEqual({ ok: false, reason: "duplicate_cookie" });
  });

  it("blocks open redirects, backslashes, login loops, and out-of-prefix paths", () => {
    for (const bad of [
      "//evil.com",
      "/\\evil",
      "https://evil.com/portal",
      "/portal\r\nX-Injected: 1",
      "/portal/login",
      "/portal/logout",
      "/admin"
    ]) {
      expect(validateSafeNextPath(bad, "mini-portal"), bad).toBe("/portal");
    }
    expect(validateSafeNextPath("/portal/devices?tab=1", "mini-portal")).toBe(
      "/portal/devices?tab=1"
    );
    expect(validateSafeNextPath("/admin/login", "mini-admin")).toBe("/");
    expect(validateSafeNextPath("/admin/google/callback", "mini-admin")).toBe("/");
    expect(validateSafeNextPath("/u/usr_1234567890ab", "mini-admin")).toBe("/u/usr_1234567890ab");
  });
});

describe("MiniServer dual-origin isolation, invite-only OAuth, MCP binding, and WS /agent", () => {
  async function createHarness() {
    const dataDir = await makeTempDir("nomsod-mini-srv-");
    const googleSigner = createRsaSigner("google-k1");
    const cfSigner = createRsaSigner("cf-k1");
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    let nextGoogleClaims: Record<string, unknown> = {};

    const fetchImpl: typeof fetch = (async () => {
      const idToken = googleSigner.signJwt({
        iss: "https://accounts.google.com",
        aud: GOOGLE_CLIENT_ID,
        exp: nowSec + 300,
        ...nextGoogleClaims
      });
      return new Response(JSON.stringify({ id_token: idToken }), {
        status: 200,
        headers: { "content-type": "application/json" }
      });
    }) as typeof fetch;

    const server = await MiniServer.create({
      dataDir,
      bindHost: "127.0.0.1",
      port: 0,
      miniPublicUrl: MINI_ORIGIN,
      adminMiniPublicUrl: ADMIN_ORIGIN,
      googleClientId: GOOGLE_CLIENT_ID,
      googleClientSecret: GOOGLE_CLIENT_SECRET,
      googleJwks: JwksCache.fromStaticKeys([googleSigner.jwk]),
      cfTeamDomain: CF_TEAM_DOMAIN,
      cfAccessAud: CF_ACCESS_AUD,
      cfAccessJwks: JwksCache.fromStaticKeys([cfSigner.jwk]),
      adminEmails: [ADMIN_EMAIL],
      adminSessionSecret: ADMIN_SESSION_SECRET,
      minAgentVersion: "0.4.147",
      pingIntervalMs: 0,
      fetchImpl,
      now: () => nowMs,
      env: { NODE_ENV: "test" },
      onAdminRequest: (req, res, _url, cfEmail, ctx) => {
        const auth = ctx.oauth.authenticateAdminSession(req, cfEmail);
        res.statusCode = auth.ok ? 200 : 401;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify(auth.ok ? { ok: true, email: auth.session.email } : { error: auth.code }));
      }
    });
    activeServers.push(server);
    const { port } = await server.start();

    const makeCfJwt = (email: string) =>
      cfSigner.signJwt({
        iss: `https://${CF_TEAM_DOMAIN}`,
        aud: [CF_ACCESS_AUD],
        email,
        exp: nowSec + 300
      });

    return {
      server,
      port,
      nowMs,
      makeCfJwt,
      setGoogleClaims: (claims: Record<string, unknown>) => {
        nextGoogleClaims = claims;
      }
    };
  }

  it("enforces host splitting, security headers, disabled routes, and admin CF Access + Google sub pinning", async () => {
    const { port, makeCfJwt, setGoogleClaims } = await createHarness();

    const unknownHost = await rawRequest({ port, hostHeader: "evil.example.com", path: "/healthz" });
    expect(unknownHost.status).toBe(421);
    expect(unknownHost.headers["cache-control"]).toBe("private, no-store");
    expect(unknownHost.headers["x-content-type-options"]).toBe("nosniff");
    expect(unknownHost.headers["x-frame-options"]).toBe("DENY");

    const disabledPaths = [
      "/workers",
      "/workers/api",
      "/ssh-mesh",
      "/ssh-targets",
      "/support/create",
      "/cluster/sync-repos",
      "/incidents/archive"
    ];
    for (const p of disabledPaths) {
      expect(isDisabledMiniRoute(p), p).toBe(true);
      expect((await rawRequest({ port, hostHeader: MINI_HOST, path: p })).status, `mini ${p}`).toBe(404);
      expect((await rawRequest({ port, hostHeader: ADMIN_HOST, path: p })).status, `admin ${p}`).toBe(404);
    }

    expect((await rawRequest({ port, hostHeader: MINI_HOST, path: "/admin/login" })).status).toBe(404);
    expect((await rawRequest({ port, hostHeader: ADMIN_HOST, path: "/portal/login" })).status).toBe(404);
    expect((await rawRequest({ port, hostHeader: ADMIN_HOST, path: "/mcp" })).status).toBe(404);
    expect(
      (await rawRequest({ port, hostHeader: ADMIN_HOST, method: "POST", path: "/oauth/register", body: "{}" }))
        .status
    ).toBe(404);

    // Admin surface requires valid CF Access JWT for an allowlisted email.
    expect((await rawRequest({ port, hostHeader: ADMIN_HOST, path: "/admin/login" })).status).toBe(403);
    expect(
      (
        await rawRequest({
          port,
          hostHeader: ADMIN_HOST,
          path: "/admin/login",
          headers: { "cf-access-jwt-assertion": "not.a.jwt" }
        })
      ).status
    ).toBe(403);
    expect(
      (
        await rawRequest({
          port,
          hostHeader: ADMIN_HOST,
          path: "/admin/login",
          headers: { "cf-access-jwt-assertion": makeCfJwt("stranger@example.com") }
        })
      ).status
    ).toBe(403);

    const adminCf = makeCfJwt(ADMIN_EMAIL);
    const startLogin = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: "/admin/login?next=/u/usr_1234567890ab",
      headers: { "cf-access-jwt-assertion": adminCf }
    });
    expect(startLogin.status).toBe(302);
    const googleUrl = new URL(startLogin.headers.location!);
    const bindVal = extractSetCookieValue(startLogin.headers["set-cookie"], ADMIN_BIND_COOKIE)!;
    expect(bindVal).toBeTruthy();

    setGoogleClaims({
      email: ADMIN_EMAIL,
      sub: "admin-sub-1",
      email_verified: true,
      nonce: googleUrl.searchParams.get("nonce")
    });
    const cb = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: `/admin/google/callback?code=g-code-1&state=${encodeURIComponent(googleUrl.searchParams.get("state")!)}`,
      headers: {
        "cf-access-jwt-assertion": adminCf,
        cookie: `${ADMIN_BIND_COOKIE}=${bindVal}`
      }
    });
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe("/u/usr_1234567890ab");
    const adminSession = extractSetCookieValue(cb.headers["set-cookie"], ADMIN_SESSION_COOKIE)!;
    expect(adminSession).toBeTruthy();

    const authed = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: "/api/check",
      headers: {
        "cf-access-jwt-assertion": adminCf,
        cookie: `${ADMIN_SESSION_COOKIE}=${adminSession}`
      }
    });
    expect(authed.status).toBe(200);
    expect(authed.json()).toEqual({ ok: true, email: ADMIN_EMAIL });

    const dupSession = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: "/api/check",
      headers: {
        "cf-access-jwt-assertion": adminCf,
        cookie: `${ADMIN_SESSION_COOKIE}=${adminSession}; ${ADMIN_SESSION_COOKIE}=shadow`
      }
    });
    expect(dupSession.status).toBe(401);
    expect(dupSession.json()).toEqual({ error: "duplicate_cookie" });

    // Admin google_sub drift is rejected fail-closed.
    const startLogin2 = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: "/admin/login",
      headers: { "cf-access-jwt-assertion": adminCf }
    });
    const googleUrl2 = new URL(startLogin2.headers.location!);
    const bindVal2 = extractSetCookieValue(startLogin2.headers["set-cookie"], ADMIN_BIND_COOKIE)!;
    setGoogleClaims({
      email: ADMIN_EMAIL,
      sub: "admin-sub-hijack",
      email_verified: true,
      nonce: googleUrl2.searchParams.get("nonce")
    });
    const driftCb = await rawRequest({
      port,
      hostHeader: ADMIN_HOST,
      path: `/admin/google/callback?code=g-code-2&state=${encodeURIComponent(googleUrl2.searchParams.get("state")!)}`,
      headers: {
        "cf-access-jwt-assertion": adminCf,
        cookie: `${ADMIN_BIND_COOKIE}=${bindVal2}`
      }
    });
    expect(driftCb.status).toBe(403);
    expect(driftCb.json()).toEqual({ error: "identity_mismatch" });
  });

  it("runs RFC 8414/9728, invite-only OAuth PKCE, audience binding, refresh reuse revocation, and /mcp 409", async () => {
    const { server, port, nowMs, setGoogleClaims } = await createHarness();
    const { user, cluster: c1 } = await server.context.registry.inviteUser({
      email: "alice@example.com",
      displayName: "Alice",
      initialSlug: "home",
      actorId: ADMIN_ACTOR,
      nowMs
    });

    const asMeta = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: "/.well-known/oauth-authorization-server"
    });
    expect(asMeta.status).toBe(200);
    expect(asMeta.json().issuer).toBe(MINI_ORIGIN);

    // Deterministic non-oracle PRM for nonexistent valid hex cluster vs 404 for malformed.
    const prmMissing = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: "/.well-known/oauth-protected-resource/c/mini_deadbeef1234/mcp"
    });
    expect(prmMissing.status).toBe(200);
    expect(prmMissing.json().resource).toBe(`${MINI_ORIGIN}/c/mini_deadbeef1234/mcp`);
    expect(
      (
        await rawRequest({
          port,
          hostHeader: MINI_HOST,
          path: "/.well-known/oauth-protected-resource/c/invalid_id/mcp"
        })
      ).status
    ).toBe(404);

    // ?cluster= query selector rejected unconditionally.
    for (const req of [
      { method: "GET", path: `/oauth/authorize?cluster=${c1.clusterId}` },
      { method: "POST", path: `/oauth/token?cluster=${c1.clusterId}`, body: "" },
      { method: "POST", path: `/mcp?cluster=${c1.clusterId}`, body: "{}" }
    ]) {
      const resp = await rawRequest({ port, hostHeader: MINI_HOST, ...req });
      expect(resp.status).toBe(400);
      expect(resp.json()).toEqual({ error: "invalid_cluster_selector" });
    }

    const dcr = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/oauth/register",
      body: JSON.stringify({ client_name: "Test MCP", redirect_uris: [REDIRECT_URI] })
    });
    expect(dcr.status).toBe(201);
    const clientId = String(dcr.json().client_id);

    const startAuth = async (resource: string, verifier: string) => {
      const qs = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        state: "client-state-1",
        code_challenge: computePkceS256(verifier),
        code_challenge_method: "S256",
        resource
      });
      const r = await rawRequest({
        port,
        hostHeader: MINI_HOST,
        path: `/oauth/authorize?${qs.toString()}`
      });
      expect(r.status).toBe(302);
      const loc = new URL(r.headers.location!);
      const bind = extractSetCookieValue(r.headers["set-cookie"], MINI_BIND_COOKIE)!;
      return {
        state: loc.searchParams.get("state")!,
        nonce: loc.searchParams.get("nonce")!,
        bind
      };
    };

    const c1Resource = `${MINI_ORIGIN}/c/${c1.clusterId}/mcp`;
    const verifier = "v".repeat(64);

    // Unlisted email rejected.
    const aUnlisted = await startAuth(c1Resource, verifier);
    setGoogleClaims({
      email: "stranger@example.com",
      sub: "sub-stranger",
      email_verified: true,
      nonce: aUnlisted.nonce
    });
    const rUnlisted = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/oauth/google/callback?code=g1&state=${encodeURIComponent(aUnlisted.state)}`,
      headers: { cookie: `${MINI_BIND_COOKIE}=${aUnlisted.bind}` }
    });
    expect(rUnlisted.status).toBe(403);
    expect(rUnlisted.json()).toEqual({ error: "access_denied" });

    // Unverified email rejected.
    const aUnverified = await startAuth(c1Resource, verifier);
    setGoogleClaims({
      email: "alice@example.com",
      sub: "sub-alice-1",
      email_verified: false,
      nonce: aUnverified.nonce
    });
    const rUnverified = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/oauth/google/callback?code=g2&state=${encodeURIComponent(aUnverified.state)}`,
      headers: { cookie: `${MINI_BIND_COOKIE}=${aUnverified.bind}` }
    });
    expect(rUnverified.status).toBe(403);
    expect(rUnverified.json()).toEqual({ error: "email_unverified" });

    // Duplicate bind cookie rejected.
    const aDup = await startAuth(c1Resource, verifier);
    const rDup = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/oauth/google/callback?code=g3&state=${encodeURIComponent(aDup.state)}`,
      headers: { cookie: `${MINI_BIND_COOKIE}=${aDup.bind}; ${MINI_BIND_COOKIE}=evil` }
    });
    expect(rDup.status).toBe(403);
    expect(rDup.json()).toEqual({ error: "duplicate_cookie" });

    // Invited user activates and pins google_sub.
    const aOk = await startAuth(c1Resource, verifier);
    setGoogleClaims({
      email: "alice@example.com",
      sub: "sub-alice-1",
      email_verified: true,
      nonce: aOk.nonce
    });
    const rOk = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/oauth/google/callback?code=g4&state=${encodeURIComponent(aOk.state)}`,
      headers: { cookie: `${MINI_BIND_COOKIE}=${aOk.bind}` }
    });
    expect(rOk.status).toBe(200);
    expect(server.context.registry.findUserById(user.userId)?.status).toBe("active");

    // Approve the interactive OAuth consent screen.
    const consentId = /name="consent_id"\s+value="([^"]+)"/.exec(rOk.body)?.[1] ?? "";
    const consentCsrf = /name="csrf"\s+value="([^"]+)"/.exec(rOk.body)?.[1] ?? "";
    const setCookies = Array.isArray(rOk.headers["set-cookie"])
      ? rOk.headers["set-cookie"]
      : rOk.headers["set-cookie"]
        ? [rOk.headers["set-cookie"]]
        : [];
    const consentCookie = setCookies.find(c => c.startsWith("__Host-nomsod_mini_consent="))?.split(";")[0] ?? "";
    expect(consentId.length).toBeGreaterThan(10);
    expect(consentCsrf.length).toBeGreaterThan(10);
    expect(consentCookie).toContain("__Host-nomsod_mini_consent=");

    const rConsent = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/oauth/consent",
      headers: {
        cookie: consentCookie,
        origin: `https://${MINI_HOST}`,
        "content-type": "application/x-www-form-urlencoded"
      },
      body: new URLSearchParams({
        consent_id: consentId,
        csrf: consentCsrf,
        decision: "approve"
      }).toString()
    });
    expect(rConsent.status).toBe(302);
    const code = new URL(rConsent.headers.location!).searchParams.get("code")!;
    expect(code.startsWith("nmc_")).toBe(true);

    // Drifted google_sub rejected.
    const aDrift = await startAuth(c1Resource, verifier);
    setGoogleClaims({
      email: "alice@example.com",
      sub: "sub-alice-hijack",
      email_verified: true,
      nonce: aDrift.nonce
    });
    const rDrift = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/oauth/google/callback?code=g5&state=${encodeURIComponent(aDrift.state)}`,
      headers: { cookie: `${MINI_BIND_COOKIE}=${aDrift.bind}` }
    });
    expect(rDrift.status).toBe(403);
    expect(rDrift.json()).toEqual({ error: "identity_mismatch" });

    // Exchange code for access + refresh token pair.
    const tokResp = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/oauth/token",
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code,
        code_verifier: verifier,
        resource: c1Resource
      }).toString()
    });
    expect(tokResp.status).toBe(200);
    const pair1 = tokResp.json<{ access_token: string; refresh_token: string }>();
    expect(pair1.access_token.startsWith("nma_")).toBe(true);
    expect(pair1.refresh_token.startsWith("nmr_")).toBe(true);

    const c2 = await server.context.registry.createCluster({
      ownerUserId: user.userId,
      slug: "work",
      displayName: "Work",
      actorId: ADMIN_ACTOR,
      nowMs: nowMs + 100
    });

    // Missing bearer triggers 401 with RFC 9728 resource_metadata challenge.
    const noAuth = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `/c/${c1.clusterId}/mcp`,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1 })
    });
    expect(noAuth.status).toBe(401);
    expect(noAuth.headers["www-authenticate"]).toContain(
      `resource_metadata="${MINI_ORIGIN}/.well-known/oauth-protected-resource/c/${c1.clusterId}/mcp"`
    );

    // Valid bearer succeeds and clamps disallowed toolsets.
    const mcpOk = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `/c/${c1.clusterId}/mcp?toolsets=all,support,ssh-targets`,
      headers: { authorization: `Bearer ${pair1.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 7 })
    });
    expect(mcpOk.status).toBe(200);
    expect(mcpOk.headers["mcp-session-id"]).toBeTruthy();
    const mcpResult = mcpOk.json<{ result: { clusterId: string; toolsets: string[] } }>().result;
    expect(mcpResult.clusterId).toBe(c1.clusterId);
    expect(mcpResult.toolsets).not.toContain("support");
    expect(mcpResult.toolsets).not.toContain("ssh-targets");

    // Cross-cluster bearer replay rejected with 403 audience_mismatch.
    const crossCluster = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `/c/${c2.clusterId}/mcp`,
      headers: { authorization: `Bearer ${pair1.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2 })
    });
    expect(crossCluster.status).toBe(403);
    expect(crossCluster.json()).toEqual({ error: "audience_mismatch" });

    // Refresh rejects resource swap, rotates cleanly, and revokes entire family on reuse.
    const swapRefresh = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/oauth/token",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: pair1.refresh_token,
        resource: `${MINI_ORIGIN}/c/${c2.clusterId}/mcp`
      }).toString()
    });
    expect(swapRefresh.status).toBe(400);
    expect(swapRefresh.json()).toEqual({ error: "invalid_target" });

    const rotResp = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/oauth/token",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: pair1.refresh_token
      }).toString()
    });
    expect(rotResp.status).toBe(200);
    const pair2 = rotResp.json<{ access_token: string; refresh_token: string }>();

    const reuseResp = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/oauth/token",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: pair1.refresh_token
      }).toString()
    });
    expect(reuseResp.status).toBe(401);
    expect(reuseResp.json()).toEqual({ error: "refresh_token_reused" });

    const revokedAfterReuse = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: `/c/${c1.clusterId}/mcp`,
      headers: { authorization: `Bearer ${pair2.access_token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 8 })
    });
    expect(revokedAfterReuse.status).toBe(401);

    // Revoking default cluster c1 clears defaultClusterId without reassigning to c2 -> /mcp returns 409.
    await server.context.registry.setClusterStatus({
      userId: user.userId,
      clusterId: c1.clusterId,
      status: "revoked",
      actorId: ADMIN_ACTOR,
      nowMs: nowMs + 200
    });
    expect(server.context.registry.findUserById(user.userId)?.defaultClusterId).toBeNull();
    const aShortcut = await startAuth(`${MINI_ORIGIN}/mcp`, verifier);
    setGoogleClaims({
      email: "alice@example.com",
      sub: "sub-alice-1",
      email_verified: true,
      nonce: aShortcut.nonce
    });
    const rShortcut = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      path: `/oauth/google/callback?code=g6&state=${encodeURIComponent(aShortcut.state)}`,
      headers: { cookie: `${MINI_BIND_COOKIE}=${aShortcut.bind}` }
    });
    expect(rShortcut.status).toBe(409);
    expect(rShortcut.json()).toEqual({ error: "default_cluster_unset" });
  });

  it("enforces single-use /enroll/bootstrap, WS agentVersion floor (4009), and revocation close codes (4003/4004)", async () => {
    const { server, port, nowMs } = await createHarness();
    const { user, cluster } = await server.context.registry.inviteUser({
      email: "bob@example.com",
      displayName: "Bob",
      initialSlug: "lab",
      actorId: ADMIN_ACTOR,
      nowMs
    });
    await server.context.registry.completeVerifiedGoogleLogin({
      email: "bob@example.com",
      googleSub: "sub-bob",
      emailVerified: true,
      nowMs: nowMs + 50
    });
    const enroll = await server.context.registry.createEnrollToken({
      userId: user.userId,
      clusterId: cluster.clusterId,
      actorId: ADMIN_ACTOR,
      nowMs: nowMs + 100
    });

    const boot = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/bootstrap",
      body: JSON.stringify({
        enrollToken: enroll.plaintextToken,
        innerDeviceId: "box-1",
        displayName: "Box 1",
        platform: "linux"
      })
    });
    expect(boot.status).toBe(200);
    const bootJson = boot.json<{ deviceToken: string; wireDeviceId: string; clusterId: string }>();
    expect(bootJson.deviceToken.startsWith("nmd_")).toBe(true);
    expect(bootJson.clusterId).toBe(cluster.clusterId);

    const replay = await rawRequest({
      port,
      hostHeader: MINI_HOST,
      method: "POST",
      path: "/enroll/bootstrap",
      body: JSON.stringify({
        enrollToken: enroll.plaintextToken,
        innerDeviceId: "box-2",
        displayName: "Box 2",
        platform: "linux"
      })
    });
    expect(replay.status).toBe(403);
    expect(replay.json()).toEqual({ error: "enroll_token_used" });

    // Agent below minAgentVersion closed with 4009.
    const oldCloseCode = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`, {
        headers: { host: MINI_HOST, authorization: `Bearer ${bootJson.deviceToken}` }
      });
      activeSockets.push(ws);
      ws.once("open", () => {
        ws.send(JSON.stringify({ type: "hello", agentVersion: "0.1.0", protocolVersion: 1 }));
      });
      ws.once("close", code => resolve(code));
      ws.once("error", reject);
    });
    expect(oldCloseCode).toBe(4009);

    // Valid agent connects, receives welcome, then gets synchronously closed with 4003 on suspend.
    const currentVersion = (await fs.readFile(path.resolve("VERSION"), "utf8")).trim();
    const liveWs = new WebSocket(`ws://127.0.0.1:${port}/agent`, {
      headers: { host: MINI_HOST, authorization: `Bearer ${bootJson.deviceToken}` }
    });
    activeSockets.push(liveWs);
    const welcome = await new Promise<Record<string, unknown>>((resolve, reject) => {
      liveWs.once("open", () => {
        liveWs.send(JSON.stringify({ type: "hello", agentVersion: currentVersion, protocolVersion: 1 }));
      });
      liveWs.once("message", data => resolve(JSON.parse(data.toString("utf8")) as Record<string, unknown>));
      liveWs.once("error", reject);
    });
    expect(welcome).toMatchObject({
      type: "welcome",
      wireDeviceId: bootJson.wireDeviceId,
      clusterId: cluster.clusterId,
      innerDeviceId: "box-1",
      outdated: false
    });

    const suspendClosePromise = new Promise<number>(resolve => {
      liveWs.once("close", code => resolve(code));
    });
    await server.context.registry.setClusterStatus({
      userId: user.userId,
      clusterId: cluster.clusterId,
      status: "suspended",
      actorId: ADMIN_ACTOR,
      nowMs: nowMs + 200
    });
    expect(await suspendClosePromise).toBe(4003);

    const expectUpgradeReject = (token: string) =>
      new Promise<{ statusCode: number; closeCodeHeader: string | undefined }>((resolve, reject) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/agent`, {
          headers: { host: MINI_HOST, authorization: `Bearer ${token}` }
        });
        ws.on("error", () => undefined);
        ws.once("unexpected-response", (_req, res) => {
          res.resume();
          resolve({
            statusCode: res.statusCode ?? 0,
            closeCodeHeader: res.headers["x-nomsod-close-code"] as string | undefined
          });
        });
        ws.once("open", () => reject(new Error("expected upgrade rejection")));
      });

    expect(await expectUpgradeReject(bootJson.deviceToken)).toEqual({
      statusCode: 403,
      closeCodeHeader: "4003"
    });

    await server.context.registry.setClusterStatus({
      userId: user.userId,
      clusterId: cluster.clusterId,
      status: "revoked",
      actorId: ADMIN_ACTOR,
      nowMs: nowMs + 300
    });
    expect(await expectUpgradeReject(bootJson.deviceToken)).toEqual({
      statusCode: 403,
      closeCodeHeader: "4004"
    });
  });
});

describe("parseMiniServerEnv bootstrap guard", () => {
  const validEnv: Record<string, string> = {
    NOMSOD_MINI_GOOGLE_CLIENT_ID: GOOGLE_CLIENT_ID,
    NOMSOD_MINI_GOOGLE_CLIENT_SECRET: GOOGLE_CLIENT_SECRET,
    NOMSOD_MINI_ADMIN_EMAILS: ADMIN_EMAIL,
    NOMSOD_MINI_ADMIN_SESSION_SECRET: ADMIN_SESSION_SECRET,
    NOMSOD_MINI_CF_TEAM_DOMAIN: CF_TEAM_DOMAIN,
    NOMSOD_MINI_CF_ACCESS_AUD: CF_ACCESS_AUD
  };

  it("parses valid env, rejects Workers env vars, and requires distinct hostnames", () => {
    const parsed = parseMiniServerEnv(validEnv);
    expect(parsed.miniPublicUrl).toBe(MINI_ORIGIN);
    expect(parsed.adminMiniPublicUrl).toBe(ADMIN_ORIGIN);
    expect(parsed.cfJwksUrl).toBe(`https://${CF_TEAM_DOMAIN}/cdn-cgi/access/certs`);

    expect(() =>
      parseMiniServerEnv({ ...validEnv, NOMSOD_WORKERS_TOKEN: "secret-val" })
    ).toThrow(MiniRuntimeGuardError);
    expect(() =>
      parseMiniServerEnv({ ...validEnv, WORKERS_DASHBOARD_TOKEN: "secret-val" })
    ).toThrow(MiniRuntimeGuardError);
    expect(() =>
      parseMiniServerEnv({
        ...validEnv,
        NOMSOD_MINI_PUBLIC_URL: MINI_ORIGIN,
        NOMSOD_MINI_ADMIN_URL: MINI_ORIGIN
      })
    ).toThrow(/distinct hostnames/i);
  });
});
