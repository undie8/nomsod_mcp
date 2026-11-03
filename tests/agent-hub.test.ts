import http from "node:http";
import net from "node:net";
import { once } from "node:events";
import WebSocket from "ws";
import { afterEach, describe, expect, it } from "vitest";
import { AgentHub } from "../src/gateway/agent-hub.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const registry = {
  verify: async (_id: string, token: string) => token === "good",
  pair: async () => "good",
  seen: async () => undefined
} as any;

async function startHub(): Promise<{ hub: AgentHub; url: string }> {
  const hub = new AgentHub(registry, "", "cluster-test");
  const server = http.createServer();
  server.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  }));
  return { hub, url: `ws://127.0.0.1:${(server.address() as net.AddressInfo).port}/agent` };
}

function client(url: string) {
  const ws = new WebSocket(url);
  const messages: any[] = [];
  ws.on("message", raw => messages.push(JSON.parse(raw.toString())));
  cleanups.push(() => ws.terminate());
  return { ws, messages };
}

async function until(check: () => boolean, timeout = 3_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("condition timed out");
}

const device = {
  deviceId: "dev-1",
  displayName: "Test",
  hostname: "test",
  platform: "win32",
  arch: "x64",
  version: "0.0.0",
  capabilities: []
};

function hello(ws: WebSocket) {
  ws.send(JSON.stringify({ type: "hello", device, deviceToken: "good" }));
}

describe("AgentHub", () => {
  it("announces its hub id before authentication and repeats it in ready", async () => {
    const { hub, url } = await startHub();
    const { ws, messages } = client(url);
    await until(() => messages.length >= 1);
    expect(messages[0]).toEqual({ type: "hub", hubId: hub.id });
    hello(ws);
    await until(() => messages.some(m => m.type === "ready"));
    expect(messages.find(m => m.type === "ready").hubId).toBe(hub.id);
    expect(hub.listDevices().map(d => d.deviceId)).toEqual(["dev-1"]);
  });

  it("registers nothing for a probe socket that closes without hello", async () => {
    const { hub, url } = await startHub();
    const { ws, messages } = client(url);
    await until(() => messages.length >= 1);
    ws.close(4007, "hub covered");
    await once(ws, "close");
    expect(hub.listDevices()).toEqual([]);
  });

  it("supersedes the previous socket of the same device and rejects its pending requests", async () => {
    const { hub, url } = await startHub();
    const first = client(url);
    await once(first.ws, "open");
    hello(first.ws);
    await until(() => first.messages.some(m => m.type === "ready"));
    const pending = hub.request("dev-1", "noop", undefined, 5_000).catch((error: Error) => error);
    const closed = once(first.ws, "close");
    const second = client(url);
    await once(second.ws, "open");
    hello(second.ws);
    const [code] = await closed;
    expect(code).toBe(4000);
    expect(String(await pending)).toMatch(/disconnected/);
    await until(() => second.messages.some(m => m.type === "ready"));
    expect(hub.listDevices()).toHaveLength(1);
  });
});
