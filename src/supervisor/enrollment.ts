import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { GoogleAuthConfig } from "../gateway/oauth.js";
import { resolveGoogleAuthConfig } from "../gateway/oauth.js";
import { resolveClusterKey, signClusterToken, verifyClusterToken } from "../shared/cluster-token.js";
import { AsyncMutex, atomicWriteUtf8 } from "./cluster-sync-utils.js";

export type EnrollmentPlatform = "windows" | "macos" | "any";

interface EnrollmentInvitePayload {
  purpose: "bootstrap";
  platform: EnrollmentPlatform;
  role: "both";
  inviteId?: string;
}

export interface EnrollmentBootstrap {
  version: 2;
  role: "both";
  clusterId: string;
  publicBaseUrl: string;
  gatewayPort: number;
  peerPort: number;
  pairingToken: string;
  ownerKey: string;
  clusterKey: string;
  cloudflare?: {
    tunnelId: string;
    credentialsBase64: string;
    healthUrl: string;
  };
  googleAuth?: {
    clientId: string;
    clientSecret: string;
    ownerEmails: string;
  };
}

export class EnrollmentService {
  private readonly clusterKey = resolveClusterKey();
  private readonly redeemedInvites = new Map<string, number>();
  private readonly redeemedMutex = new AsyncMutex();
  private redeemedLoadPromise: Promise<void> | undefined;

  constructor(
    private readonly root: string,
    private readonly publicBaseUrl: string,
    private readonly pairingToken: string,
    private readonly ownerKey: string,
    private readonly clusterId: string,
    private readonly gatewayPort: number,
    private readonly peerPort: number,
    private readonly getGoogleAuth?: () => GoogleAuthConfig | undefined
  ) {}

  createInvite(platform: EnrollmentPlatform, ttlSeconds = 300): {
    token: string;
    expiresIn: number;
    platform: EnrollmentPlatform;
    windowsCommand: string;
    macosCommand: string;
  } {
    if (!this.clusterKey) {
      throw new Error("Cluster key is unavailable; configure NOMSOD_PAIRING_TOKEN or NOMSOD_CLUSTER_KEY.");
    }

    const expiresIn = Math.max(60, Math.min(1800, Math.floor(ttlSeconds)));
    const inviteId = randomBytes(12).toString("hex");
    const token = signClusterToken<EnrollmentInvitePayload>(
      "nen1",
      { purpose: "bootstrap", platform, role: "both", inviteId },
      this.clusterKey,
      expiresIn
    );

    const quotedPs = token.replace(/'/g, "''");
    const quotedSh = token.replace(/'/g, "'\"'\"'");
    const publicPs = this.publicBaseUrl.replace(/'/g, "''");
    const publicSh = this.publicBaseUrl.replace(/'/g, "'\"'\"'");
    const clusterPs = this.clusterId.replace(/'/g, "''");
    const clusterSh = this.clusterId.replace(/'/g, "'\"'\"'");

    return {
      token,
      expiresIn,
      platform,
      windowsCommand:
        "$env:NOMSOD_ENROLLMENT_TOKEN='" + quotedPs +
        "'; $env:NOMSOD_PUBLIC_BASE_URL='" + publicPs +
        "'; $env:NOMSOD_CLUSTER_ID='" + clusterPs +
        "'; irm " + this.publicBaseUrl + "/install/windows.ps1 | iex",
      macosCommand:
        "curl -fsSL " + this.publicBaseUrl +
        "/install/macos.sh | NOMSOD_ENROLLMENT_TOKEN='" + quotedSh +
        "' NOMSOD_PUBLIC_BASE_URL='" + publicSh +
        "' NOMSOD_CLUSTER_ID='" + clusterSh + "' sh"
    };
  }

  private redeemedFilePath(): string {
    return path.join(this.root, "data", "redeemed-invites.json");
  }

  private loadRedeemedInvites(now: number): Promise<void> {
    if (!this.redeemedLoadPromise) {
      this.redeemedLoadPromise = (async () => {
        try {
          const raw = await fs.readFile(this.redeemedFilePath(), "utf8");
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [id, exp] of Object.entries(parsed)) {
              if (typeof exp === "number" && Number.isFinite(exp) && exp > now) {
                this.redeemedInvites.set(id, exp);
              }
            }
          }
        } catch {
          // Missing or unreadable file on first run is expected
        }
      })();
    }
    return this.redeemedLoadPromise;
  }

  private async persistRedeemedInvites(): Promise<void> {
    try {
      const file = this.redeemedFilePath();
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const obj: Record<string, number> = {};
      for (const [id, exp] of this.redeemedInvites) {
        obj[id] = exp;
      }
      await atomicWriteUtf8(file, JSON.stringify(obj, null, 2));
    } catch {
      // Best-effort persistence (in-memory guard remains active)
    }
  }

  async bootstrap(token: string, requestedPlatform?: string): Promise<EnrollmentBootstrap | undefined> {
    if (!this.clusterKey) return undefined;

    const invite = verifyClusterToken<EnrollmentInvitePayload>(token, "nen1", this.clusterKey);
    if (!invite || invite.purpose !== "bootstrap" || invite.role !== "both") return undefined;

    if (
      requestedPlatform &&
      invite.platform !== "any" &&
      invite.platform !== requestedPlatform
    ) {
      return undefined;
    }

    if (invite.inviteId) {
      const inviteId = invite.inviteId;
      const accepted = await this.redeemedMutex.runExclusive(async () => {
        const now = Date.now();
        await this.loadRedeemedInvites(now);
        for (const [id, expiresAt] of this.redeemedInvites) {
          if (expiresAt <= now) this.redeemedInvites.delete(id);
        }
        if (this.redeemedInvites.has(inviteId)) {
          return false;
        }
        this.redeemedInvites.set(inviteId, now + 1_800_000);
        await this.persistRedeemedInvites();
        return true;
      });
      if (!accepted) {
        return undefined;
      }
    }

    const bundle: EnrollmentBootstrap = {
      version: 2,
      role: "both",
      clusterId: this.clusterId,
      publicBaseUrl: this.publicBaseUrl,
      gatewayPort: this.gatewayPort,
      peerPort: this.peerPort,
      pairingToken: this.pairingToken,
      ownerKey: this.ownerKey,
      clusterKey: this.clusterKey
    };

    const tunnelId = (process.env.NOMSOD_TUNNEL_ID || "").trim();
    const credentialsPath = (process.env.NOMSOD_TUNNEL_CREDENTIALS || "").trim();
    const healthUrl = (process.env.NOMSOD_TUNNEL_HEALTH_URL || (this.publicBaseUrl + "/health")).trim();

    if (tunnelId && credentialsPath) {
      try {
        const resolved = path.isAbsolute(credentialsPath)
          ? credentialsPath
          : path.resolve(this.root, credentialsPath);
        const bytes = await fs.readFile(resolved);
        bundle.cloudflare = {
          tunnelId,
          credentialsBase64: bytes.toString("base64"),
          healthUrl
        };
      } catch {
        // A node can still enroll as Gateway+Agent even if it cannot provision
        // the public tunnel connector. Another active connector remains usable.
      }
    }

    const googleAuth = this.getGoogleAuth?.() ?? resolveGoogleAuthConfig();
    if (googleAuth) {
      bundle.googleAuth = {
        clientId: googleAuth.clientId,
        clientSecret: googleAuth.clientSecret,
        ownerEmails: googleAuth.allowedEmails.join(",")
      };
    }

    return bundle;
  }
}
