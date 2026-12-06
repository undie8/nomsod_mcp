import { spawn, type ChildProcess } from "node:child_process";
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { promises as fs } from "node:fs";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";
import { expect, it } from "vitest";

function derLen(length: number): Buffer {
  if (length < 0x80) return Buffer.from([length]);
  const bytes: number[] = [];
  for (let n = length; n > 0; n >>= 8) bytes.unshift(n & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTag(tag: number, ...parts: Buffer[]): Buffer {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

function derSeq(...parts: Buffer[]): Buffer {
  return derTag(0x30, ...parts);
}

function derInt(value: Buffer): Buffer {
  let start = 0;
  while (start < value.length - 1 && value[start] === 0) start++;
  const trimmed = value.subarray(start);
  const prefixed = trimmed[0] >= 0x80 ? Buffer.concat([Buffer.from([0x00]), trimmed]) : trimmed;
  return derTag(0x02, prefixed);
}

function derUtcTime(date: Date): Buffer {
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp =
    `${String(date.getUTCFullYear()).slice(-2)}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  return derTag(0x17, Buffer.from(stamp, "ascii"));
}

function createSelfSignedLocalhostCert(): { key: string; cert: string } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const serial = randomBytes(8);
  serial[0] = (serial[0] & 0x7f) || 1;
  const sha256WithRsa = derSeq(
    derTag(0x06, Buffer.from([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b])),
    Buffer.from([0x05, 0x00]),
  );
  const subject = derSeq(
    derTag(0x31, derSeq(
      derTag(0x06, Buffer.from([0x55, 0x04, 0x03])),
      derTag(0x0c, Buffer.from("localhost", "utf8")),
    )),
  );
  const now = Date.now();
  const tbs = derSeq(
    derTag(0xa0, derInt(Buffer.from([0x02]))),
    derInt(serial),
    sha256WithRsa,
    subject,
    derSeq(derUtcTime(new Date(now - 60_000)), derUtcTime(new Date(now + 24 * 60 * 60 * 1000))),
    subject,
    publicKey.export({ type: "spki", format: "der" }) as Buffer,
  );
  const signature = sign("sha256", tbs, privateKey);
  const certDer = derSeq(tbs, sha256WithRsa, derTag(0x03, Buffer.from([0x00]), signature));
  const certBody = certDer.toString("base64").replace(/.{1,64}/g, "$&\n");
  return {
    key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    cert: `-----BEGIN CERTIFICATE-----\n${certBody}-----END CERTIFICATE-----\n`,
  };
}

async function freePort(): Promise<number> {
  const server = net.createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as net.AddressInfo).port;
  await new Promise<void>(resolve => server.close(() => resolve()));
  return port;
}

async function until(check: () => boolean, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("fallback probe condition timed out");
}

it("probes the public route and only says hello to a hub no primary route covers", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-probe-"));
  const { key, cert } = createSelfSignedLocalhostCert();

  // Local hub: the primary route.
  const local = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(local, "listening");
  const localPort = (local.address() as net.AddressInfo).port;
  let localConnections = 0;
  let localSuperseded = false;
  local.on("connection", ws => {
    localConnections++;
    ws.send(JSON.stringify({ type: "hub", hubId: "hub_LOCAL" }));
    ws.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === "hello") ws.send(JSON.stringify({ type: "ready", deviceId: "test", hubId: "hub_LOCAL" }));
      if (message.type === "heartbeat") ws.send(JSON.stringify({ type: "heartbeat", at: Date.now() }));
    });
    ws.on("close", code => { if (code === 4000) localSuperseded = true; });
  });

  // Public route: first lands on the local hub (covered), then on another node's hub.
  const tls = https.createServer({ key, cert });
  const publicHub = new WebSocketServer({ server: tls });
  tls.listen(0, "127.0.0.1");
  await once(tls, "listening");
  const publicPort = (tls.address() as net.AddressInfo).port;
  const publicConnections: Array<{ hubId: string; hello: boolean; closeCode?: number }> = [];
  publicHub.on("connection", ws => {
    const record = { hubId: publicConnections.length === 0 ? "hub_LOCAL" : "hub_OTHER", hello: false } as { hubId: string; hello: boolean; closeCode?: number };
    publicConnections.push(record);
    ws.send(JSON.stringify({ type: "hub", hubId: record.hubId }));
    ws.on("message", raw => {
      const message = JSON.parse(raw.toString());
      if (message.type === "hello") {
        record.hello = true;
        ws.send(JSON.stringify({ type: "ready", deviceId: "test", hubId: record.hubId }));
      }
      if (message.type === "heartbeat") ws.send(JSON.stringify({ type: "heartbeat", at: Date.now() }));
    });
    ws.on("close", code => { record.closeCode = code; });
  });

  const healthPort = await freePort();
  const workerPort = await freePort();
  const sparePort = await freePort();
  let child: ChildProcess | undefined;
  let diagnostics = "";
  try {
    const release = path.join(root, "data", "agent-releases", "fixture", "dist", "agent");
    await fs.mkdir(release, { recursive: true });
    await fs.writeFile(path.join(release, "worker-main.js"),
      `const http=require('node:http');const s=http.createServer((q,r)=>{r.setHeader('content-type','application/json');r.end('{"ok":true}');});s.listen(Number(process.env.NOMSOD_AGENT_WORKER_PORT),'127.0.0.1');process.on('disconnect',()=>s.close(()=>process.exit()));`);
    await fs.writeFile(path.join(root, "data", "agent-runtime-state.json"), JSON.stringify({ lastGoodReleaseId: "fixture" }));
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("NOMSOD_")));
    child = spawn(process.execPath, ["--import", pathToFileURL(path.resolve("node_modules/tsx/dist/loader.mjs")).href,
      process.env.NOMSOD_GUARDIAN_TEST_ENTRY || path.resolve("src/agent/main.ts")], {
      cwd: root, windowsHide: true, stdio: ["ignore", "pipe", "pipe", "ipc"], env: {
        ...env,
        NODE_TLS_REJECT_UNAUTHORIZED: "0",
        NOMSOD_GATEWAY_PORT: String(localPort),
        NOMSOD_GATEWAY_WS_LIST: `ws://127.0.0.1:${localPort}/agent,wss://localhost:${publicPort}/agent`,
        NOMSOD_PEER_PORT: "0", NOMSOD_IDENTITY_PATH: path.join(root, "identity.json"),
        NOMSOD_TAILSCALE_CLI: path.join(root, "missing-tailscale"),
        NOMSOD_AGENT_GUARDIAN_HEALTH_PORT: String(healthPort), NOMSOD_HEARTBEAT_MS: "1000",
        NOMSOD_AGENT_WORKER_PORT_A: String(workerPort), NOMSOD_AGENT_WORKER_PORT_B: String(sparePort)
      }
    });
    child.stdout!.on("data", data => { diagnostics += data.toString(); });
    child.stderr!.on("data", data => { diagnostics += data.toString(); });

    await until(() => publicConnections.length >= 1 && publicConnections[0].closeCode !== undefined)
      .catch(error => { throw new Error(`${error.message}
${JSON.stringify(publicConnections)}
${diagnostics}`); });
    expect(publicConnections[0].hello, diagnostics).toBe(false);
    expect(publicConnections[0].closeCode, diagnostics).toBe(4007);

    await until(() => publicConnections.length >= 2 && publicConnections[1].hello, 20_000);
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(publicConnections[1].closeCode, diagnostics).toBeUndefined();
    expect(localConnections, diagnostics).toBe(1);
    expect(localSuperseded, diagnostics).toBe(false);
  } finally {
    if (child && child.exitCode === null) {
      const exited = once(child, "exit");
      child.kill();
      await exited;
    }
    for (const ws of local.clients) ws.terminate();
    for (const ws of publicHub.clients) ws.terminate();
    await new Promise<void>(resolve => local.close(() => resolve()));
    await new Promise<void>(resolve => publicHub.close(() => resolve()));
    tls.closeAllConnections();
    await new Promise<void>(resolve => tls.close(() => resolve()));
    if (path.dirname(root) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith("nomsod-probe-")) {
      throw new Error("Unexpected temporary fixture directory");
    }
    await fs.rm(root, { recursive: true, force: true });
  }
}, 45_000);
