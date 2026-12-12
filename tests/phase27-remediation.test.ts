import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assertSafeBinarySourceUrl } from "../src/agent/actions-binary.js";
import { archiveIncidentsFile, readIncidentsSummary } from "../src/shared/incidents.js";
import {
  createPeerRequestAuth,
  getBlockedNomsodInternalPorts,
  verifyPeerAuthRequest
} from "../src/supervisor/cluster-sync-utils.js";
import { handleDashboardActionRoute } from "../src/supervisor/dashboard-actions.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
});

describe("phase 27 audit remediation & incidents archive", () => {
  it("blocks IPv4-mapped IPv6 hex cloud metadata and worker ports in assertSafeBinarySourceUrl", async () => {
    await expect(
      assertSafeBinarySourceUrl(new URL("http://[::ffff:a9fe:a9fe]/latest/meta-data/"))
    ).rejects.toThrow(/blocked/i);
    await expect(
      assertSafeBinarySourceUrl(new URL("http://[::ffff:7f00:1]:34120/health"))
    ).rejects.toThrow(/internal port/i);
    await expect(
      assertSafeBinarySourceUrl(new URL("http://[::ffff:7f00:1]:34121/health"))
    ).rejects.toThrow(/internal port/i);
    // Valid RFC1918 LAN target on non-internal port remains allowed
    await expect(
      assertSafeBinarySourceUrl(new URL("http://[::ffff:c0a8:101]:8080/file.bin"))
    ).resolves.toEqual({ pinnedAddress: "::ffff:c0a8:101", family: 6 });
  });

  it("includes agent worker blue/green ports 34120/34121 in getBlockedNomsodInternalPorts", () => {
    const prevA = process.env.NOMSOD_AGENT_WORKER_PORT_A;
    const prevB = process.env.NOMSOD_AGENT_WORKER_PORT_B;
    try {
      process.env.NOMSOD_AGENT_WORKER_PORT_A = "35120";
      process.env.NOMSOD_AGENT_WORKER_PORT_B = "35121";
      const ports = getBlockedNomsodInternalPorts();
      expect(ports.has(34120)).toBe(true);
      expect(ports.has(34121)).toBe(true);
      expect(ports.has(35120)).toBe(true);
      expect(ports.has(35121)).toBe(true);
    } finally {
      if (prevA === undefined) delete process.env.NOMSOD_AGENT_WORKER_PORT_A;
      else process.env.NOMSOD_AGENT_WORKER_PORT_A = prevA;
      if (prevB === undefined) delete process.env.NOMSOD_AGENT_WORKER_PORT_B;
      else process.env.NOMSOD_AGENT_WORKER_PORT_B = prevB;
    }
  });

  it("fails closed in verifyPeerAuthRequest when signed bodySha256 is omitted or mismatched", () => {
    const clusterId = "cluster-test-p27";
    const clusterKey = "k".repeat(64);
    const bodyStr = JSON.stringify({ records: [{ id: "s1" }] });
    const baseUrl = "http://127.0.0.1:3222";
    const target = "/internal/support/sync";

    const makeReq = (headers: Record<string, string>) => {
      const lower: Record<string, string> = { host: "127.0.0.1:3222" };
      for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
      return {
        method: "POST",
        headers: lower,
        socket: { localAddress: "127.0.0.1", localPort: 3222 }
      } as unknown as IncomingMessage;
    };

    const auth1 = createPeerRequestAuth(clusterId, clusterKey, "POST", baseUrl, target, bodyStr);
    // Omitting body when token signed bodySha256 must fail closed
    expect(verifyPeerAuthRequest(makeReq(auth1.headers), target, clusterId, clusterKey).ok).toBe(false);

    const auth2 = createPeerRequestAuth(clusterId, clusterKey, "POST", baseUrl, target, bodyStr);
    // Tampered body must fail
    expect(verifyPeerAuthRequest(makeReq(auth2.headers), target, clusterId, clusterKey, '{"records":[]}').ok).toBe(false);

    const auth3 = createPeerRequestAuth(clusterId, clusterKey, "POST", baseUrl, target, bodyStr);
    // Exact body matches and succeeds
    const okRes = verifyPeerAuthRequest(makeReq(auth3.headers), target, clusterId, clusterKey, bodyStr);
    expect(okRes.ok).toBe(true);
  });

  it("reports truncated flag on large incidents.log and archives cleanly", () => {
    const dir = makeTempDir("nomsod-inc-");
    const file = path.join(dir, "incidents.log");
    const bigLine = "2026-12-12T00:00:00Z [WARN] [agent] disconnected code=1006 " + "x".repeat(120) + "\n";
    writeFileSync(file, bigLine.repeat(1000), "utf8"); // >128 KB

    const summary = readIncidentsSummary(dir, 5);
    expect(summary.exists).toBe(true);
    expect(summary.truncated).toBe(true);
    expect(summary.totalLines).toBeGreaterThan(100);
    expect(summary.recent.length).toBe(5);

    const arch = archiveIncidentsFile(dir);
    expect(arch.ok).toBe(true);
    expect(arch.archived).toBe(true);
    expect(arch.archivePath && existsSync(arch.archivePath)).toBe(true);
    expect(existsSync(file)).toBe(false);

    const after = readIncidentsSummary(dir, 5);
    expect(after.exists).toBe(false);
    expect(after.totalLines).toBe(0);
    expect(after.truncated).toBe(false);
  });

  it("guards POST /dashboard/api/incidents/archive with CSRF and archives incidents.log", async () => {
    const dir = makeTempDir("nomsod-dash-inc-");
    writeFileSync(path.join(dir, "incidents.log"), "2026-12-12T00:00:00Z [ERROR] sample\n", "utf8");

    const fakeDeps = {
      logDir: dir,
      publicBaseUrl: "https://mcp.nomsod.net",
      oauth: {
        verifyDashboardSession: () => ({ email: "owner@example.com" })
      }
    } as unknown as Parameters<typeof handleDashboardActionRoute>[4];

    const runAction = async (headers: Record<string, string>) => {
      let statusCode = 0;
      let bodyText = "";
      const res = {
        writeHead(code: number) {
          statusCode = code;
        },
        end(chunk?: string) {
          bodyText = chunk ?? "";
        }
      } as unknown as ServerResponse;
      const req = {
        method: "POST",
        headers
      } as unknown as IncomingMessage;
      const handled = await handleDashboardActionRoute(
        req,
        res,
        new URL("https://mcp.nomsod.net/dashboard/api/incidents/archive"),
        "POST",
        fakeDeps
      );
      return { handled, statusCode, json: JSON.parse(bodyText) };
    };

    // Missing x-nomsod-action header -> 403 CSRF rejected
    const denied = await runAction({
      host: "mcp.nomsod.net",
      origin: "https://mcp.nomsod.net"
    });
    expect(denied.handled).toBe(true);
    expect(denied.statusCode).toBe(403);
    expect(existsSync(path.join(dir, "incidents.log"))).toBe(true);

    // Valid CSRF + same-origin -> 200 archived
    const ok = await runAction({
      host: "mcp.nomsod.net",
      origin: "https://mcp.nomsod.net",
      "x-nomsod-action": "1"
    });
    expect(ok.handled).toBe(true);
    expect(ok.statusCode).toBe(200);
    expect(ok.json.ok).toBe(true);
    expect(ok.json.archived).toBe(true);
    expect(existsSync(path.join(dir, "incidents.log"))).toBe(false);
    expect(readdirSync(dir).some(f => /^incidents\.\d{8}-\d{6}\.log$/.test(f))).toBe(true);

    // Second call when already clean -> archived: false
    const second = await runAction({
      host: "mcp.nomsod.net",
      origin: "https://mcp.nomsod.net",
      "x-nomsod-action": "1"
    });
    expect(second.statusCode).toBe(200);
    expect(second.json.archived).toBe(false);
  });
});
