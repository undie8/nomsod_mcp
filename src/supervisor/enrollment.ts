import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import type { URL } from "node:url";
import type { GoogleAuthConfig } from "../gateway/oauth.js";
import { resolveGoogleAuthConfig } from "../gateway/oauth.js";
import { resolveClusterKey, signClusterToken, verifyClusterToken } from "../shared/cluster-token.js";
import {
  AsyncMutex,
  atomicWriteUtf8,
  createPeerRequestAuth,
  httpRequestBuffer,
  signPeerResponse,
  verifyPeerAuthRequest,
  verifyPeerResponseSig
} from "./cluster-sync-utils.js";

const PEER_ENROLL_REDEEM_PATH = "/internal/enroll/redeem";
const MAX_PEER_BUNDLE_BYTES = 64 * 1024;
const MAX_REDEEMED_INVITES = 10_000;

export type EnrollmentPlatform = "windows" | "macos" | "any";

interface EnrollmentInvitePayload {
  purpose: "bootstrap";
  platform: EnrollmentPlatform;
  role: "both";
  inviteId?: string;
  issuerNode?: string;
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
    private readonly getGoogleAuth?: () => GoogleAuthConfig | undefined,
    private readonly nodeName = (process.env.NOMSOD_NODE_NAME || os.hostname()).trim(),
    private readonly resolvePeers?: () => Promise<string[]>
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
      {
        purpose: "bootstrap",
        platform,
        role: "both",
        inviteId,
        issuerNode: this.nodeName || undefined
      },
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
        const file = this.redeemedFilePath();
        try {
          const raw = await fs.readFile(file, "utf8");
          const parsed = JSON.parse(raw) as Record<string, unknown>;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            for (const [id, exp] of Object.entries(parsed)) {
              if (typeof exp === "number" && Number.isFinite(exp) && exp > now) {
                this.redeemedInvites.set(id, exp);
              }
            }
          }
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            return;
          }
          if (err instanceof SyntaxError) {
            const quarantinePath = `${file}.corrupt-${Date.now()}`;
            console.warn(
              `[enrollment] Corrupt redeemed-invites.json (${err.message}); quarantining to ${path.basename(quarantinePath)} and starting with empty redeemed set.`
            );
            try {
              await fs.rename(file, quarantinePath);
            } catch (renameErr) {
              console.warn(
                `[enrollment] Failed to quarantine corrupt redeemed-invites.json: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}`
              );
            }
            return;
          }
          this.redeemedLoadPromise = undefined;
          throw err;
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

    if (invite.issuerNode && invite.issuerNode !== this.nodeName) {
      return this.forwardBootstrapToIssuer(token, requestedPlatform);
    }

    if (invite.platform !== "any" && invite.platform !== requestedPlatform) {
      return undefined;
    }

    if (typeof invite.inviteId !== "string" || invite.inviteId.length === 0) {
      return undefined;
    }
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
      while (this.redeemedInvites.size >= MAX_REDEEMED_INVITES) {
        const oldestKey = this.redeemedInvites.keys().next().value;
        if (oldestKey === undefined) break;
        this.redeemedInvites.delete(oldestKey);
      }
      this.redeemedInvites.set(inviteId, now + 1_800_000);
      await this.persistRedeemedInvites();
      return true;
    });
    if (!accepted) {
      return undefined;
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

  private async forwardBootstrapToIssuer(
    token: string,
    requestedPlatform?: string
  ): Promise<EnrollmentBootstrap | undefined> {
    if (!this.resolvePeers || !this.clusterKey) return undefined;
    let peers: string[];
    try {
      peers = await this.resolvePeers();
    } catch {
      return undefined;
    }
    for (const baseUrl of peers) {
      try {
        const auth = createPeerRequestAuth(
          this.clusterId,
          this.clusterKey,
          "POST",
          baseUrl,
          PEER_ENROLL_REDEEM_PATH
        );
        const res = await httpRequestBuffer(
          baseUrl.replace(/\/+$/, "") + PEER_ENROLL_REDEEM_PATH,
          "POST",
          MAX_PEER_BUNDLE_BYTES,
          5_000,
          {
            ...auth.headers,
            "x-nomsod-enroll-token": token,
            ...(requestedPlatform ? { "x-nomsod-enroll-platform": requestedPlatform } : {})
          }
        );
        if (!res) continue;
        const sig = typeof res.headers["x-nomsod-peer-sig"] === "string"
          ? res.headers["x-nomsod-peer-sig"]
          : undefined;
        if (!verifyPeerResponseSig(this.clusterId, this.clusterKey, auth.reqNonce, res.status, res.body, sig)) {
          continue;
        }
        if (res.status === 200) {
          const parsed = JSON.parse(res.body.toString("utf8")) as { ok?: boolean; bundle?: EnrollmentBootstrap };
          if (parsed?.ok && parsed.bundle) {
            return parsed.bundle;
          }
          return undefined;
        }
        if (res.status === 401) {
          // Authoritative issuer node rejected the token (already redeemed, expired, or platform mismatch).
          return undefined;
        }
        // 404 (wrong_issuer_node) or other status -> try next peer.
      } catch {
        // Peer unreachable -> try next peer.
      }
    }
    return undefined;
  }

  async servePeerHttp(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    if (url.pathname !== PEER_ENROLL_REDEEM_PATH) {
      return false;
    }
    if (!this.clusterKey) {
      res.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "cluster_key_unavailable" }));
      return true;
    }
    const requestTarget = url.pathname + url.search;
    const auth = verifyPeerAuthRequest(req, requestTarget, this.clusterId, this.clusterKey);
    if (!auth.ok) {
      res.writeHead(401, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
      res.end(JSON.stringify({ error: "unauthorized" }));
      return true;
    }
    const sendSigned = (status: number, value: unknown): boolean => {
      const body = JSON.stringify(value);
      const sig = signPeerResponse(this.clusterId, this.clusterKey!, auth.reqNonce, status, body);
      res.writeHead(status, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "x-nomsod-peer-sig": sig
      });
      res.end(body);
      return true;
    };
    if (req.method !== "POST") {
      return sendSigned(405, { error: "method_not_allowed" });
    }

    const rawToken = typeof req.headers["x-nomsod-enroll-token"] === "string"
      ? req.headers["x-nomsod-enroll-token"].trim()
      : "";
    if (!rawToken || rawToken.length > 4096) {
      return sendSigned(400, { error: "missing_token" });
    }

    const invite = verifyClusterToken<EnrollmentInvitePayload>(rawToken, "nen1", this.clusterKey);
    if (!invite || invite.purpose !== "bootstrap" || invite.role !== "both") {
      return sendSigned(401, { error: "invalid_or_expired_enrollment_token" });
    }
    if (invite.issuerNode && invite.issuerNode !== this.nodeName) {
      return sendSigned(404, { error: "wrong_issuer_node" });
    }

    const platform = typeof req.headers["x-nomsod-enroll-platform"] === "string"
      ? req.headers["x-nomsod-enroll-platform"].trim().toLowerCase() || undefined
      : undefined;
    const bundle = await this.bootstrap(rawToken, platform);
    if (!bundle) {
      return sendSigned(401, { error: "invalid_or_expired_enrollment_token" });
    }
    return sendSigned(200, { ok: true, bundle });
  }
}
