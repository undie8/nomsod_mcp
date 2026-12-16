import type { BrowserTabOwnershipErrorCode } from "../shared/browser-types.js";

export class BrowserTabOwnershipError extends Error {
  public readonly code: BrowserTabOwnershipErrorCode;
  public readonly targetId: string;
  public readonly currentOwnerId?: string;
  public readonly requestedOwnerId?: string;

  constructor(
    code: BrowserTabOwnershipErrorCode,
    targetId: string,
    message: string,
    extra?: { currentOwnerId?: string; requestedOwnerId?: string }
  ) {
    super(`[${code}] ${message}`);
    this.name = "BrowserTabOwnershipError";
    this.code = code;
    this.targetId = targetId;
    this.currentOwnerId = extra?.currentOwnerId;
    this.requestedOwnerId = extra?.requestedOwnerId;
  }
}

export interface OopifSessionInfo {
  sessionId: string;
  targetId: string;
  url: string;
  title: string;
  parentSessionId?: string;
}

export interface PopupTargetInfo {
  targetId: string;
  openerId?: string;
  url: string;
  title: string;
  createdAt: number;
}

export class BrowserTabSessionRegistry {
  private owners = new Map<string, { ownerId: string; acquiredAt: number }>();
  private closedTargets = new Set<string>();
  private popups = new Map<string, PopupTargetInfo>();
  private oopifSessions = new Map<string, OopifSessionInfo>();

  public reset(): void {
    this.owners.clear();
    this.closedTargets.clear();
    this.popups.clear();
    this.oopifSessions.clear();
  }

  public claimTab(targetId: string, ownerId?: string, force = false): void {
    if (!targetId) return;
    if (this.closedTargets.has(targetId)) {
      throw new BrowserTabOwnershipError(
        "tab-closed",
        targetId,
        `Tab ${targetId} has already been closed`
      );
    }
    const cleanOwner = typeof ownerId === "string" ? ownerId.trim() : "";
    if (!cleanOwner) return;
    const existing = this.owners.get(targetId);
    if (existing && existing.ownerId !== cleanOwner && !force) {
      throw new BrowserTabOwnershipError(
        "tab-taken",
        targetId,
        `Tab ${targetId} is currently owned by "${existing.ownerId}" (requested by "${cleanOwner}"; pass force: true to take over)`,
        { currentOwnerId: existing.ownerId, requestedOwnerId: cleanOwner }
      );
    }
    this.owners.set(targetId, { ownerId: cleanOwner, acquiredAt: Date.now() });
  }

  public assertTabAccess(targetId: string, ownerId?: string, force = false): void {
    if (!targetId) return;
    if (this.closedTargets.has(targetId)) {
      throw new BrowserTabOwnershipError(
        "tab-closed",
        targetId,
        `Tab ${targetId} has already been closed`
      );
    }
    const existing = this.owners.get(targetId);
    if (force) return;
    const cleanOwner = typeof ownerId === "string" ? ownerId.trim() : "";
    if (existing && existing.ownerId !== cleanOwner) {
      const requester = cleanOwner || "<unidentified>";
      throw new BrowserTabOwnershipError(
        "tab-taken",
        targetId,
        `Tab ${targetId} is owned by "${existing.ownerId}" (cannot be modified by "${requester}"; pass force: true to take over)`,
        { currentOwnerId: existing.ownerId, ...(cleanOwner ? { requestedOwnerId: cleanOwner } : {}) }
      );
    }
  }

  public releaseTab(targetId: string, ownerId?: string): void {
    const existing = this.owners.get(targetId);
    if (!existing) return;
    if (!ownerId || existing.ownerId === ownerId) {
      this.owners.delete(targetId);
    }
  }

  public markTabClosed(targetId: string): void {
    if (!targetId) return;
    this.owners.delete(targetId);
    this.popups.delete(targetId);
    this.closedTargets.add(targetId);
    if (this.closedTargets.size > 200) {
      const oldest = this.closedTargets.values().next().value;
      if (oldest !== undefined) this.closedTargets.delete(oldest);
    }
  }

  public markTabOpened(targetId: string): void {
    if (!targetId) return;
    this.closedTargets.delete(targetId);
  }

  public getOwner(targetId: string): string | undefined {
    return this.owners.get(targetId)?.ownerId;
  }

  public isTabClosed(targetId: string): boolean {
    return this.closedTargets.has(targetId);
  }

  public recordPopup(info: PopupTargetInfo): void {
    if (!info.targetId) return;
    this.closedTargets.delete(info.targetId);
    this.popups.set(info.targetId, info);
    if (this.popups.size > 100) {
      const oldest = this.popups.keys().next().value;
      if (oldest !== undefined) this.popups.delete(oldest);
    }
  }

  public getPopup(targetId: string): PopupTargetInfo | undefined {
    return this.popups.get(targetId);
  }

  public getPopups(): PopupTargetInfo[] {
    return Array.from(this.popups.values());
  }

  public registerOopifSession(info: OopifSessionInfo): void {
    if (!info.sessionId) return;
    this.oopifSessions.set(info.sessionId, info);
  }

  public removeOopifSession(sessionId: string): void {
    this.oopifSessions.delete(sessionId);
  }

  public clearOopifSessions(): void {
    this.oopifSessions.clear();
  }

  public getOopifSessions(): OopifSessionInfo[] {
    return Array.from(this.oopifSessions.values());
  }

  public findOopifSession(matcher: string): OopifSessionInfo | undefined {
    const trimmed = matcher.trim();
    if (!trimmed) return undefined;
    const lower = trimmed.toLowerCase();
    for (const info of this.oopifSessions.values()) {
      if (
        info.sessionId === trimmed ||
        info.targetId === trimmed ||
        info.url.toLowerCase().includes(lower) ||
        info.title.toLowerCase().includes(lower)
      ) {
        return info;
      }
    }
    return undefined;
  }
}
