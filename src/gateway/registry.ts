import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import { resolveClusterKey, signClusterToken, verifyClusterToken } from "../shared/cluster-token.js";
import type { DeviceDescriptor } from "../shared/protocol.js";

export interface DeviceRecord {
  deviceId: string;
  tokenHash: string;
  credentialVersion?: number;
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
  credentialVersion?: number;
}

export class DeviceRegistry {
  private data: RegistryFile = { devices: Object.create(null) };
  private loaded = false;
  private loadError = false;
  private loadPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(
    private readonly file = path.resolve("data", "devices.json"),
    private readonly clusterKey = resolveClusterKey()
  ) {}

  private hash(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  hasLoadError(): boolean {
    return this.loadError;
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    if (this.loadPromise) return this.loadPromise;
    this.loadPromise = (async () => {
      try {
        const parsed = JSON.parse(await fs.readFile(this.file, "utf8")) as RegistryFile;
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw new Error("DeviceRegistry file root must be a JSON object");
        }
        if (
          parsed.devices !== undefined &&
          (!parsed.devices || typeof parsed.devices !== "object" || Array.isArray(parsed.devices))
        ) {
          throw new Error("DeviceRegistry devices field must be a JSON object");
        }
        const cleanDevices: Record<string, DeviceRecord> = Object.create(null);
        if (parsed.devices) {
          for (const [key, value] of Object.entries(parsed.devices)) {
            if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
            cleanDevices[key] = value;
          }
        }
        this.data = { devices: cleanDevices };
        this.loadError = false;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        this.data = { devices: Object.create(null) };
        if (code === "ENOENT") {
          this.loadError = false;
        } else {
          this.loadError = true;
          console.error(
            `[device-registry] failed to load ${this.file}; entering fail-closed mode:`,
            err instanceof Error ? err.message : String(err)
          );
        }
      }
      this.loaded = true;
    })().finally(() => {
      this.loadPromise = null;
    });
    return this.loadPromise;
  }

  private async persist(): Promise<void> {
    if (this.loadError) {
      throw new Error("Refusing to persist DeviceRegistry while in fail-closed loadError state");
    }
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
    const now = new Date().toISOString();
    const existing = Object.hasOwn(this.data.devices, device.deviceId)
      ? this.data.devices[device.deviceId]
      : undefined;
    const prevVersion =
      typeof existing?.credentialVersion === "number" && Number.isFinite(existing.credentialVersion)
        ? existing.credentialVersion
        : 0;
    const nextVersion = prevVersion + 1;
    const token = this.clusterKey
      ? signClusterToken(
          "ndt2",
          { deviceId: device.deviceId, credentialVersion: nextVersion },
          this.clusterKey
        )
      : "ndt_" + randomBytes(32).toString("base64url");
    this.data.devices[device.deviceId] = {
      deviceId: device.deviceId,
      tokenHash: this.hash(token),
      credentialVersion: nextVersion,
      firstPairedAt: existing?.firstPairedAt ?? now,
      lastSeenAt: now,
      lastDescriptor: device,
      ...(existing?.nodeRole ? { nodeRole: existing.nodeRole } : {})
    };
    await this.persist();
    return token;
  }

  async verify(deviceId: string, token: string): Promise<boolean> {
    if (typeof deviceId !== "string" || !deviceId || typeof token !== "string" || !token) {
      return false;
    }
    await this.load();
    if (this.loadError) return false;
    const record = Object.hasOwn(this.data.devices, deviceId)
      ? this.data.devices[deviceId]
      : undefined;
    if (this.clusterKey && token.startsWith("ndt2.")) {
      const payload = verifyClusterToken<ClusterDevicePayload>(token, "ndt2", this.clusterKey);
      if (!payload || payload.deviceId !== deviceId) return false;
      if (record && typeof record.credentialVersion === "number") {
        if (payload.credentialVersion !== record.credentialVersion) {
          return false;
        }
        if (record.tokenHash && record.tokenHash !== "cluster") {
          const expected = Buffer.from(record.tokenHash, "utf8");
          const actual = Buffer.from(this.hash(token), "utf8");
          if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
            return false;
          }
        }
      }
      return true;
    }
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
