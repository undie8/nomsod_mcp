import { describe, expect, it } from "vitest";
import {
  collectUrlSecretValues,
  redactErrorSecret,
  sanitizeHttpUrl,
  sanitizeStringMap,
  sanitizeTags,
  validateRelayConfig
} from "../src/supervisor/relay-http.js";
import * as relayStore from "../src/supervisor/relay-store.js";
import * as relayPeerSync from "../src/supervisor/relay-peer-sync.js";

describe("Phase 19: relay-store modular decomposition", () => {
  it("re-exports all public relay HTTP & SSRF helpers from relay-store.ts", () => {
    expect(typeof relayStore.assertSafeRelayUrl).toBe("function");
    expect(typeof relayStore.assertSafeRelayUrlResolved).toBe("function");
    expect(typeof relayStore.getBlockedNomsodPorts).toBe("function");
    expect(typeof relayStore.sendPinnedRelayHttp).toBe("function");
    expect(typeof relayStore.validateTelegramApiBaseUrl).toBe("function");
    expect(typeof relayPeerSync.notifyRelayPeers).toBe("function");
    expect(typeof relayPeerSync.pullRelaysFromPeer).toBe("function");
    expect(typeof relayPeerSync.serveRelayPeerHttp).toBe("function");
  });

  it("sanitizes string maps, tags, and URLs while rejecting non-HTTP schemes", () => {
    expect(sanitizeStringMap({ "  a  ": 123, "": "skip" })).toEqual({ a: "123" });
    expect(sanitizeStringMap(["not", "a", "map"])).toBeUndefined();
    expect(sanitizeTags(["  Alpha ", "alpha", "BETA"])).toEqual(["alpha", "beta"]);
    expect(sanitizeHttpUrl(" https://example.com/hook ", "webhook")).toBe("https://example.com/hook");
    expect(() => sanitizeHttpUrl("file:///etc/passwd", "webhook")).toThrow(/Unsupported webhook URL scheme/);
    expect(validateRelayConfig("webhook", { url: "${WEBHOOK_URL}" }, undefined)).toEqual({
      url: "${WEBHOOK_URL}",
      method: "POST"
    });
  });

  it("collects URL secrets and redacts raw and URL-encoded secret values from error messages", () => {
    const secrets = new Set<string>();
    collectUrlSecretValues("https://user1:my+secret@example.com/hook?token=tok%2F1234", secrets);
    const redacted = redactErrorSecret(
      "Failed calling user1:my+secret with tok%2F1234 and my%2Bsecret",
      secrets
    );
    expect(redacted).not.toContain("my+secret");
    expect(redacted).not.toContain("my%2Bsecret");
    expect(redacted).not.toContain("tok%2F1234");
    expect(redacted).toContain("[REDACTED]");
  });
});
