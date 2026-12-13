import http from "node:http";
import type { AddressInfo } from "node:net";
import { describe, expect, it } from "vitest";
import { createNomsodMcpHandler } from "../src/gateway/mcp.js";
import {
  type ClassifiableDevice,
  classifyDevice,
  filterAndSummarizeDevices,
  formatMiniDeviceId,
  parseIncludeQueryParam,
  parseMiniDeviceId
} from "../src/shared/device-visibility.js";
import { createControlHttpServer } from "../src/supervisor/control-http-server.js";
import { createPublicHttpServer } from "../src/supervisor/public-http-server.js";

const SAMPLE_DEVICES: ClassifiableDevice[] = [
  { deviceId: "dev_b", displayName: "Office PC", hostname: "OFFICE-PC", online: true, clusterId: "nomsod-main-v1" },
  { deviceId: "dev_a", displayName: "Studio Mac", hostname: "STUDIO-MAC", online: true, clusterId: "nomsod-main-v1" },
  { deviceId: "dev_off", displayName: "Offline Node", hostname: "OFF-NODE", online: false, clusterId: "nomsod-main-v1" },
  { deviceId: "ssh_nas1", displayName: "NAS Main", hostname: "NAS1", online: true, isSshTarget: true },
  { deviceId: "ssh_nas_off", displayName: "NAS Backup", hostname: "NAS2", online: false, isSshTarget: true },
  { deviceId: "support_111", displayName: "งานธุรการ", hostname: "DESK-1", online: true, isSupportGuest: true },
  { deviceId: "support_222", displayName: "Support Old", hostname: "DESK-2", online: false, isSupportGuest: true },
  {
    deviceId: "mini_abc123def456:pc1",
    displayName: "ครูเอ PC",
    hostname: "TEACHER-A",
    online: true,
    isMiniNode: true,
    miniClusterId: "mini_abc123def456",
    miniClusterSlug: "teacher-a"
  },
  {
    deviceId: "mini_abc123def456:pc2",
    displayName: "ครูเอ Mac",
    hostname: "TEACHER-A-MAC",
    online: false,
    isMiniNode: true,
    miniClusterId: "mini_abc123def456",
    miniClusterSlug: "teacher-a"
  },
  {
    deviceId: "mini_999888777666:lab1",
    displayName: "Office PC Spoof",
    hostname: "LAB-1",
    online: false,
    isMiniNode: true,
    miniClusterId: "mini_999888777666",
    miniClusterSlug: "lab-one"
  }
];

async function callMcpTool(handler: ReturnType<typeof createNomsodMcpHandler>, name: string, args?: Record<string, unknown>) {
  const params: Record<string, unknown> = args === undefined ? { name } : { name, arguments: args };
  const res = await handler.fetch(
    new Request("http://localhost/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18"
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params })
    })
  );
  expect(res.status).toBe(200);
  const raw = await res.text();
  const dataLine = raw
    .split("\n")
    .map(l => l.trim())
    .find(l => l.startsWith("data:"));
  const payload = JSON.parse(dataLine ? dataLine.slice(5).trim() : raw) as {
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  };
  expect(payload.result?.isError).not.toBe(true);
  return JSON.parse(payload.result?.content?.[0]?.text || "{}") as Record<string, unknown>;
}

async function listenServer(server: http.Server): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => server.close(() => resolve()))
  };
}

describe("device-visibility shared helper", () => {
  it("formats and parses composite mini device IDs without double prefix or colon truncation", () => {
    const id = formatMiniDeviceId("mini_abc123def456", "aa:bb:cc:dd:ee:ff");
    expect(id).toBe("mini_abc123def456:aa:bb:cc:dd:ee:ff");
    expect(parseMiniDeviceId(id)).toEqual({
      clusterId: "mini_abc123def456",
      innerDeviceId: "aa:bb:cc:dd:ee:ff",
      isNestedExternal: false
    });
    expect(parseMiniDeviceId("mini_abc123def456:ssh_nas")?.isNestedExternal).toBe(true);
    expect(parseMiniDeviceId("mini_abc123def456:support_1")?.isNestedExternal).toBe(true);
    expect(parseMiniDeviceId("mini_bad:pc1")).toBeNull();
    expect(parseMiniDeviceId("mini_abc123def456:")).toBeNull();
    expect(() => formatMiniDeviceId("bad_cluster", "pc1")).toThrow();
    expect(() => formatMiniDeviceId("mini_abc123def456", "pc 1")).toThrow();
  });

  it("evaluates authoritative flags before prefix heuristics", () => {
    expect(classifyDevice({ deviceId: "mini_nas", isSshTarget: true })).toBe("ssh");
    expect(classifyDevice({ deviceId: "support_box", isSshTarget: true })).toBe("ssh");
    expect(classifyDevice({ deviceId: "mini_desktop" })).toBe("core");
    expect(classifyDevice({ deviceId: "ssh_box", deviceKind: "core" })).toBe("core");
    expect(classifyDevice({ deviceId: "mini_abc123def456:node1" })).toBe("mini");
    expect(classifyDevice({ deviceId: "support_guest1" })).toBe("support");
    expect(classifyDevice({ deviceId: "ssh_nas1" })).toBe("ssh");
  });

  it("hides support and mini behind summary counts and passive hint by default", () => {
    const result = filterAndSummarizeDevices(SAMPLE_DEVICES);
    expect(result.computers.map(d => d.deviceId)).toEqual(["dev_b", "dev_a", "dev_off", "ssh_nas1", "ssh_nas_off"]);
    expect(result.summary).toEqual({
      core: { total: 3, online: 2 },
      ssh: { total: 2, online: 1 },
      support: { total: 2, online: 1 },
      mini: { total: 3, online: 1, clusters: 2, onlineClusters: 1 }
    });
    expect(result.hidden).toEqual({ support: 2, mini: 3 });
    expect(result.hiddenMatches).toBeUndefined();
    expect(result.hint).toContain("2 support guests, 3 mini nodes across 2 clusters");
    expect(result.hint).toContain("do not re-call list_computers");
    expect(result.hint).not.toContain("\"all\"");
  });

  it("keeps query scoped to core+ssh by default and reports hiddenMatches without leaking spoofed names", () => {
    const spoofCheck = filterAndSummarizeDevices(SAMPLE_DEVICES, { query: "office" });
    expect(spoofCheck.computers.map(d => d.deviceId)).toEqual(["dev_b"]);
    expect(spoofCheck.hiddenMatches).toEqual({ support: 0, mini: 1 });
    expect(spoofCheck.hint).toContain("1 mini node");

    const thaiHidden = filterAndSummarizeDevices(SAMPLE_DEVICES, { query: "ธุรการ" });
    expect(thaiHidden.computers).toEqual([]);
    expect(thaiHidden.hiddenMatches).toEqual({ support: 1, mini: 0 });

    const thaiExpanded = filterAndSummarizeDevices(SAMPLE_DEVICES, { include: ["support"], query: "ธุรการ" });
    expect(thaiExpanded.computers.map(d => d.deviceId)).toEqual(["support_111"]);
    expect(thaiExpanded.hidden).toEqual({ support: 0, mini: 3 });
    expect(thaiExpanded.hint).toBeUndefined();
  });

  it("expands by explicit include or clusterId and clamps pagination", () => {
    const byCluster = filterAndSummarizeDevices(SAMPLE_DEVICES, { clusterId: "mini_abc123def456" });
    expect(byCluster.computers.map(d => d.deviceId)).toEqual(["mini_abc123def456:pc1", "mini_abc123def456:pc2"]);
    expect(byCluster.hidden).toEqual({ support: 0, mini: 0 });
    expect(byCluster.hint).toBeUndefined();

    const paged = filterAndSummarizeDevices(SAMPLE_DEVICES, { include: ["all"], limit: 2, offset: 1 });
    expect(paged.totalMatched).toBe(SAMPLE_DEVICES.length);
    expect(paged.returned).toBe(2);
    expect(paged.truncated).toBe(true);
    expect(paged.computers.map(d => d.deviceId)).toEqual(["dev_a", "dev_off"]);

    const blankQuery = filterAndSummarizeDevices(SAMPLE_DEVICES, { query: "   ", clusterId: "  " });
    expect(blankQuery.returned).toBe(5);
    expect(blankQuery.hint).toBeDefined();
  });

  it("parses repeated and comma-separated include query params and rejects invalid or empty values", () => {
    const absent = parseIncludeQueryParam(new URLSearchParams(), ["core"]);
    expect(absent.ok && !absent.explicit && Array.from(absent.categories)).toEqual(["core"]);

    const merged = parseIncludeQueryParam(new URLSearchParams("include=Core, support&include=MINI"), ["core"]);
    expect(merged.ok && merged.explicit && Array.from(merged.categories).sort()).toEqual(["core", "mini", "support"]);

    const empty = parseIncludeQueryParam(new URLSearchParams("include="), ["core"]);
    expect(empty.ok).toBe(false);

    const invalid = parseIncludeQueryParam(new URLSearchParams("include=core,bogus"), ["core"]);
    expect(invalid).toEqual({ ok: false, invalidTokens: ["bogus"] });
  });
});

describe("MCP list_computers and ping_device progressive disclosure", () => {
  it("supports empty/omitted args on list_computers and defaults ping_device to online core agents sorted & capped", async () => {
    const pinged: string[] = [];
    const manyCore: ClassifiableDevice[] = Array.from({ length: 52 }, (_, i) => ({
      deviceId: `core_${String(52 - i).padStart(2, "0")}`,
      displayName: `Core ${i}`,
      online: true
    }));
    const devices = [...SAMPLE_DEVICES, ...manyCore];
    const handler = createNomsodMcpHandler({
      listDevices: async () => devices,
      request: async (deviceId, method) => {
        if (method === "agent.ping") pinged.push(deviceId);
        return { pong: true, uptimeSeconds: 10 };
      }
    });

    try {
      const listed = await callMcpTool(handler, "list_computers", {});
      expect((listed.computers as ClassifiableDevice[]).length).toBe(50);
      expect(listed.totalMatched).toBe(57);
      expect(listed.truncated).toBe(true);
      expect(listed.hidden).toEqual({ support: 2, mini: 3 });

      const listedMini = await callMcpTool(handler, "list_computers", { include: ["mini"] });
      expect((listedMini.computers as ClassifiableDevice[]).map(d => d.deviceId)).toEqual([
        "mini_abc123def456:pc1",
        "mini_abc123def456:pc2",
        "mini_999888777666:lab1"
      ]);

      const pingAll = await callMcpTool(handler, "ping_device", {});
      expect(pingAll.count).toBe(50);
      expect(pingAll.truncated).toBe(true);
      expect(pingAll.capSkippedCount).toBe(4);
      expect(pingAll.skippedByCategory).toEqual({ core: 0, ssh: 1, support: 1, mini: 1 });
      expect(pinged[0]).toBe("core_01");
      expect(pinged[49]).toBe("core_50");
      expect(pinged.some(id => id.startsWith("support_") || id.startsWith("mini_") || id.startsWith("ssh_"))).toBe(false);

      pinged.length = 0;
      const pingSingle = await callMcpTool(handler, "ping_device", { deviceId: "support_111", include: ["core"] });
      expect(pingSingle.ok).toBe(true);
      expect(pingSingle.deviceId).toBe("support_111");
      expect(pinged).toEqual(["support_111"]);

      pinged.length = 0;
      const pingWithAll = await callMcpTool(handler, "ping_device", { include: ["all"] });
      expect((pingWithAll.skippedByCategory as Record<string, number>).ssh).toBe(1);
    } finally {
      await handler.close();
    }
  });
});

describe("control and public HTTP server /devices and /jobs filtering", () => {
  const localDevices = [
    { deviceId: "core_2", hostname: "C2", online: true },
    { deviceId: "core_1", hostname: "C1", online: true },
    { deviceId: "core_off", hostname: "COFF", online: false },
    { deviceId: "support_1", hostname: "SUP1", online: true, isSupportGuest: true },
    { deviceId: "mini_abc123def456:pc1", hostname: "M1", online: true, isMiniNode: true }
  ];

  it("keeps control GET /devices full by default, filters when ?include= is given, and scopes GET /jobs to online core", async () => {
    const queriedJobs: string[] = [];
    const server = createControlHttpServer({
      controlKey: "secret",
      controlPort: 0,
      nodeName: "MAIN",
      root: ".",
      version: "0.0.0",
      clusterId: "nomsod-main-v1",
      clusterKey: "ck",
      hub: {
        id: "hub-1",
        listDevices: () => localDevices,
        hasDevice: () => true,
        isSupportGuestDevice: (id: string) => id.startsWith("support_"),
        request: async (id: string) => {
          queriedJobs.push(id);
          return { jobs: [] };
        }
      },
      fetchPeerSupportDevices: async () => [],
      buildVirtualSshDevices: () => [{ deviceId: "ssh_1", hostname: "NAS", online: true, isSshTarget: true }]
    } as unknown as Parameters<typeof createControlHttpServer>[0]);

    const { baseUrl, close } = await listenServer(server);
    const headers = { "x-nomsod-control-key": "secret" };
    try {
      const devAll = await fetch(`${baseUrl}/devices`, { headers }).then(r => r.json() as Promise<{ devices: unknown[] }>);
      expect(devAll.devices).toHaveLength(6);

      const devCore = await fetch(`${baseUrl}/devices?include=core`, { headers }).then(r => r.json() as Promise<{ devices: Array<{ deviceId: string }> }>);
      expect(devCore.devices.map(d => d.deviceId)).toEqual(["core_2", "core_1", "core_off"]);

      const badInc = await fetch(`${baseUrl}/devices?include=nope`, { headers });
      expect(badInc.status).toBe(400);

      const jobsDefault = await fetch(`${baseUrl}/jobs`, { headers }).then(r => r.json() as Promise<{ devicesCount: number }>);
      expect(jobsDefault.devicesCount).toBe(2);
      expect(queriedJobs).toEqual(["core_1", "core_2"]);

      queriedJobs.length = 0;
      const jobsSupport = await fetch(`${baseUrl}/jobs?include=support`, { headers }).then(r => r.json() as Promise<{ devicesCount: number }>);
      expect(jobsSupport.devicesCount).toBe(1);
      expect(queriedJobs).toEqual(["support_1"]);

      queriedJobs.length = 0;
      const jobsDevice = await fetch(`${baseUrl}/jobs?deviceId=support_1&include=core`, { headers }).then(r => r.json() as Promise<{ devicesCount: number }>);
      expect(jobsDevice.devicesCount).toBe(1);
      expect(queriedJobs).toEqual(["support_1"]);

      queriedJobs.length = 0;
      const jobsSsh = await fetch(`${baseUrl}/jobs?include=ssh`, { headers }).then(r => r.json() as Promise<{ devicesCount: number }>);
      expect(jobsSsh.devicesCount).toBe(0);
      expect(queriedJobs).toEqual([]);
    } finally {
      await close();
    }
  });

  it("filters offline and non-core devices on public GET /jobs and validates ?include=", async () => {
    const queriedJobs: string[] = [];
    const server = createPublicHttpServer({
      hub: {
        id: "hub-1",
        listDevices: () => localDevices,
        request: async (id: string) => {
          queriedJobs.push(id);
          return { jobs: [] };
        },
        handleUpgrade: () => {}
      },
      oauth: {
        handle: async () => false,
        isAuthorized: async () => true,
        challenge: (res: http.ServerResponse) => {
          res.statusCode = 401;
          res.end();
        },
        verifyBearerRequest: async () => null
      },
      tempMedia: { serveHttp: async () => false },
      dashboard: { handle: async () => false }
    } as unknown as Parameters<typeof createPublicHttpServer>[0]);

    const { baseUrl, close } = await listenServer(server);
    try {
      const jobsRes = await fetch(`${baseUrl}/jobs`).then(r => r.json() as Promise<{ devicesCount: number }>);
      expect(jobsRes.devicesCount).toBe(2);
      expect(queriedJobs).toEqual(["core_1", "core_2"]);

      const badJobs = await fetch(`${baseUrl}/jobs?include=`);
      expect(badJobs.status).toBe(400);

      const devMini = await fetch(`${baseUrl}/devices?include=mini`).then(r => r.json() as Promise<{ devices: Array<{ deviceId: string }> }>);
      expect(devMini.devices.map(d => d.deviceId)).toEqual(["mini_abc123def456:pc1"]);
    } finally {
      await close();
    }
  });
});
