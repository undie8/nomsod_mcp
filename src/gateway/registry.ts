import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveClusterKey, signClusterToken, verifyClusterToken } from "../shared/cluster-token.js";
import type { DeviceDescriptor } from "../shared/protocol.js";

export interface DeviceRecord {
  deviceId: string;
  tokenHash: string;
  firstPairedAt: string;
  lastSeenAt: string;
  lastDescriptor: DeviceDescriptor;
  nodeRole?: "cluster" | "agent";
}

interface RegistryFile {
  devices: Record<string, DeviceRecord>;
}

interface ClusterDevicePayload {
  deviceId: string;
}

export class DeviceRegistry {
  private data: RegistryFile = { devices: Object.create(null) };
  private loaded = false;
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly file = path.resolve("data", "devices.json"),
    private readonly clusterKey = resolveClusterKey()
  ) {}

  private hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as RegistryFile;
        const cleanDevices: Record<string, DeviceRecord> = Object.create(null);
        if (parsed?.devices && typeof parsed.devices === "object") {
          for (const [key, value] of Object.entries(parsed.devices)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
            cleanDevices[key] = value;
          }
        }
        this.data = { devices: cleanDevices };
      } catch {
        this.data = { devices: Object.create(null) };
      }
      this.loaded = true;
    })().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async persist(): Promise<void> {
    const snapshot = JSON.stringify(this.data, null, 2);
    const nextWrite = this.writeChain
      .catch(() => {})
      .then(async () => {
        await fs.mkdir(path.dirname(this.file), { recursive: true });
        const tmp = `${this.file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
        await fs.writeFile(tmp, snapshot, { encoding: "utf8", mode: 0o600 });
        try {
          let lastErr: unknown;
          for (let attempt = 0; attempt < 5; attempt++) {
            try {
              await fs.rename(tmp, this.file);
              lastErr = undefined;
              break;
            } catch (err) {
              const code = (err as NodeJS.ErrnoException)?.code;
              if ((code === "EBUSY" || code === "EPERM" || code === "EACCES") && attempt < 4) {
                lastErr = err;
                await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)));
                continue;
              }
              throw err;
            }
          }
          if (lastErr) throw lastErr;
        } catch (err) {
          try { await fs.unlink(tmp); } catch {}
          throw err;
        }
      });
    this.writeChain = nextWrite.catch(() => {});
    return nextWrite;
  }

  async pair(device: DeviceDescriptor): Promise<string> {
    await this.load();
    const token = this.clusterKey
      ? signClusterToken("ndt2", { deviceId: device.deviceId }, this.clusterKey)
      : "ndt_" + randomBytes(32).toString("base64url");
    const now = new Date().toISOString();
    const existing = Object.hasOwn(this.data.devices, device.deviceId)
      ? this.data.devices[device.deviceId]
      : undefined;
    this.data.devices[device.deviceId] = {
      deviceId: device.deviceId,
      tokenHash: this.hash(token),
      firstPairedAt: existing?.firstPairedAt ?? now,
      lastSeenAt: now,
      lastDescriptor: device
    };
    await this.persist();
    return token;
  }

  async verify(deviceId: string, token: string): Promise<boolean> {
    if (typeof deviceId !== "string" || !deviceId || typeof token !== "string" || !token) {
      return false;
    }
    await this.load();
    if (this.clusterKey && token.startsWith("ndt2.")) {
      const payload = verifyClusterToken<{ deviceId: string }>(token, "ndt2", this.clusterKey);
      return payload?.deviceId === deviceId;
    }
    const record = Object.hasOwn(this.data.devices, deviceId)
      ? this.data.devices[deviceId]
      : undefined;
    if (!record || typeof record.tokenHash !== "string") return false;
    const expected = Buffer.from(record.tokenHash, "utf8");
    const actual = Buffer.from(this.hash(token), "utf8");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  async seen(device: DeviceDescriptor): Promise<void> {
    await this.load();
    const now = new Date().toISOString();
    const record = Object.hasOwn(this.data.devices, device.deviceId)
      ? this.data.devices[device.deviceId]
      : undefined;
    if (record) {
      record.lastSeenAt = now;
      record.lastDescriptor = device;
    } else {
      this.data.devices[device.deviceId] = {
        deviceId: device.deviceId,
        tokenHash: "cluster",
        firstPairedAt: now,
        lastSeenAt: now,
        lastDescriptor: device
      };
    }
    await this.persist();
  }

  listRecords(): DeviceRecord[] {
    return Object.values(this.data.devices).map(r => ({
      ...r,
      lastDescriptor: { ...r.lastDescriptor }
    }));
  }

  async markClusterRole(deviceId: string): Promise<void> {
    await this.setNodeRole(deviceId, "cluster");
  }

  async setNodeRole(deviceId: string, role: "cluster" | "agent"): Promise<void> {
    if (!deviceId) return;
    await this.load();
    const record = Object.hasOwn(this.data.devices, deviceId)
      ? this.data.devices[deviceId]
      : undefined;
    if (!record || record.nodeRole === role) return;
    record.nodeRole = role;
    await this.persist();
  }
}
