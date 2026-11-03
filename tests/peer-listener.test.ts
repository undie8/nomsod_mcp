import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import { afterEach, describe, expect, it } from "vitest";
import { PeerListener, isAllowedPeerRemote, isTailscaleIpv4 } from "../src/supervisor/peer-listener.js";

const listeners: PeerListener[] = [];
const blockers: net.Server[] = [];

afterEach(async () => {
  await Promise.all(listeners.splice(0).map(listener => listener.stop()));
  await Promise.all(blockers.splice(0).map(server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

function healthServer(): http.Server {
  return http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"ok":true}');
  });
}

async function get(port: number): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${port}/health`);
  await response.text();
  return response.status;
}

function make(port: number, resolveHost: () => string, extra: Partial<ConstructorParameters<typeof PeerListener>[0]> = {}) {
  const listener = new PeerListener({
    port,
    resolveHost,
    createServer: healthServer,
    intervalMs: 50,
    initialBackoffMs: 50,
    maxBackoffMs: 200,
    log: () => undefined,
    ...extra
  });
  listeners.push(listener);
  return listener;
}

async function until(check: () => boolean, timeout = 3_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error("condition timed out");
}

describe("Tailscale address helpers", () => {
  it("accepts only 100.64.0.0/10", () => {
    expect(isTailscaleIpv4("100.63.255.255")).toBe(false);
    expect(isTailscaleIpv4("100.64.0.0")).toBe(true);
    expect(isTailscaleIpv4("100.127.255.255")).toBe(true);
    expect(isTailscaleIpv4("100.128.0.0")).toBe(false);
    expect(isTailscaleIpv4("192.168.1.10")).toBe(false);
  });

  it("allows loopback and Tailscale peers, including IPv4-mapped forms", () => {
    expect(isAllowedPeerRemote("127.0.0.1")).toBe(true);
    expect(isAllowedPeerRemote("::ffff:100.97.208.25")).toBe(true);
    expect(isAllowedPeerRemote("::1")).toBe(true);
    expect(isAllowedPeerRemote("192.168.1.50")).toBe(false);
    expect(isAllowedPeerRemote("")).toBe(false);
  });
});

describe("PeerListener", () => {
  it("binds once the Tailscale address appears after startup", async () => {
    const port = await freePort();
    let host = "";
    const listener = make(port, () => host);
    listener.start();
    await until(() => listener.status().state === "waiting_for_tailscale");
    host = "127.0.0.1";
    await until(() => listener.status().state === "listening");
    expect(await get(port)).toBe(200);
  });

  it("survives EADDRINUSE and binds after the port is freed", async () => {
    const port = await freePort();
    const blocker = net.createServer();
    blocker.listen(port, "127.0.0.1");
    await once(blocker, "listening");
    const listener = make(port, () => "127.0.0.1");
    listener.start();
    await until(() => listener.status().state === "retrying");
    expect(listener.status().lastErrorCode).toBe("EADDRINUSE");
    await new Promise<void>(resolve => blocker.close(() => resolve()));
    await until(() => listener.status().state === "listening");
    expect(listener.status().lastErrorCode).toBe("");
    expect(await get(port)).toBe(200);
  });

  it("records EADDRNOTAVAIL for an unassigned address instead of throwing", async () => {
    const port = await freePort();
    const listener = make(port, () => "192.0.2.1");
    listener.start();
    await until(() => listener.status().state === "retrying");
    expect(listener.status().lastErrorCode).toMatch(/EADDRNOTAVAIL|EACCES|EINVAL/);
  });

  it("rebinds when the desired address changes", async () => {
    const port = await freePort();
    let host = "127.0.0.1";
    const listener = make(port, () => host);
    listener.start();
    await until(() => listener.status().boundHost === "127.0.0.1");
    host = "localhost";
    await until(() => listener.status().boundHost === "localhost");
    expect(listener.status().state).toBe("listening");
  });

  it("drops connections from disallowed remotes", async () => {
    const port = await freePort();
    const listener = make(port, () => "127.0.0.1", { allowRemote: () => false });
    listener.start();
    await until(() => listener.status().state === "listening");
    await expect(get(port)).rejects.toThrow();
  });

  it("does not expose addresses in public status and releases the port on stop", async () => {
    const port = await freePort();
    const listener = make(port, () => "127.0.0.1");
    listener.start();
    await until(() => listener.status().state === "listening");
    expect(JSON.stringify(listener.publicStatus())).not.toContain("127.0.0.1");
    await listener.stop();
    expect(listener.status().state).toBe("disabled");
    const probe = net.createServer();
    probe.listen(port, "127.0.0.1");
    await once(probe, "listening");
    blockers.push(probe);
  });
});
