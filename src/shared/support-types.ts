export type SupportSessionStatus = "pending" | "active" | "revoked";
export type SupportMode = "persistent" | "ephemeral";

export interface SupportSessionRecord {
  sessionId: string;
  deviceId: string;
  label: string;
  persistent: boolean;
  redeemTokenHash: string | null;
  redeemExpiresAtMs: number;
  supportTokenHash: string | null;
  expiresAtMs: number | null;
  status: SupportSessionStatus;
  createdAtMs: number;
  updatedAtMs: number;
  revokedAtMs?: number;
  originNode: string;
}

export interface SupportSessionPublicView {
  sessionId: string;
  deviceId: string;
  label: string;
  persistent: boolean;
  supportMode: SupportMode;
  status: SupportSessionStatus;
  createdAt: string;
  updatedAt: string;
  redeemExpiresAt: string;
  expiresAt: string | null;
  revokedAt?: string;
  originNode: string;
  online?: boolean;
  hostNode?: string;
  sessionType?: "interactive" | "service_session0";
}

export interface SupportSessionCreateParams {
  label?: string;
  persistent?: boolean;
  ttlMinutes?: number | null;
}

export interface SupportSessionCreateResult {
  sessionId: string;
  deviceId: string;
  label: string;
  persistent: boolean;
  supportMode: SupportMode;
  status: SupportSessionStatus;
  originNode: string;
  redeemExpiresAt: string;
  expiresAt: string | null;
  cmdUrl: string;
  ps1Url: string;
  oneLiner: string;
}

export interface SupportSessionListResult {
  sessions: SupportSessionPublicView[];
}

export interface SupportSessionEndParams {
  sessionIdOrDeviceId: string;
  reason?: string;
}

export interface SupportSessionEndResult {
  ok: boolean;
  sessionId?: string;
  deviceId?: string;
  status?: SupportSessionStatus;
  disconnected?: boolean;
  hostNode?: string;
  error?: string;
}

export interface SupportSessionRenameParams {
  sessionIdOrDeviceId: string;
  label: string;
}

export interface SupportSessionRenameResult {
  ok: boolean;
  sessionId?: string;
  deviceId?: string;
  label?: string;
  status?: SupportSessionStatus;
  error?: string;
}

export type SupportRedeemResult =
  | {
      ok: true;
      session: SupportSessionRecord;
      supportToken: string;
    }
  | {
      ok: false;
      reason: "invalid" | "expired" | "revoked" | "already_redeemed";
    };

export type SupportVerifyResult =
  | {
      ok: true;
      session: SupportSessionRecord;
    }
  | {
      ok: false;
      reason: "revoked" | "expired" | "invalid";
    };
