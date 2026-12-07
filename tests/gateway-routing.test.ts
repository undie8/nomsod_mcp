import { describe, expect, it } from "vitest";
import {
  decideFallbackProbe,
  hasConnectedPrimaryGateway,
  isHubCoveredByPrimary,
  isFallbackGatewayUrl,
  isLoopbackGatewayUrl,
  resolveInitialGatewayUrls,
  shouldParkFallbackGateway
} from "../src/agent/gateway-routing.js";

describe("gateway routing", () => {
  it("treats secure public websocket routes as fallback routes", () => {
    expect(isFallbackGatewayUrl("wss://mcp.nomsod.net/agent")).toBe(true);
    expect(isFallbackGatewayUrl("ws://127.0.0.1:34100/agent")).toBe(false);
    expect(isFallbackGatewayUrl("ws://100.91.123.36:34104/agent")).toBe(false);
  });

  it("identifies loopback URLs accurately", () => {
    expect(isLoopbackGatewayUrl("ws://127.0.0.1:34100/agent")).toBe(true);
    expect(isLoopbackGatewayUrl("ws://localhost:34100/agent")).toBe(true);
    expect(isLoopbackGatewayUrl("ws://[::1]:34100/agent")).toBe(true);
    expect(isLoopbackGatewayUrl("ws://100.91.123.36:34104/agent")).toBe(false);
    expect(isLoopbackGatewayUrl("wss://mcp.nomsod.net/agent")).toBe(false);
  });

  it("uses fallback only when no local or peer gateway is connected", () => {
    expect(hasConnectedPrimaryGateway([])).toBe(false);
    expect(hasConnectedPrimaryGateway(["wss://mcp.nomsod.net/agent"])).toBe(false);
    expect(hasConnectedPrimaryGateway(["wss://mcp.nomsod.net/agent", "ws://100.91.123.36:34104/agent"])).toBe(true);
    expect(hasConnectedPrimaryGateway(["ws://127.0.0.1:34100/agent"])).toBe(true);
  });

  it("parks fallback gateway only if connected to the same hub as a primary route", () => {
    const fallbackUrl = "wss://mcp.nomsod.net/agent";
    const localUrl = "ws://127.0.0.1:34100/agent";
    const peerUrl = "ws://100.91.123.36:34104/agent";

    // Scenario A: GUNN connects to local (hub_A) and public fallback (hub_A) -> same hub, park fallback
    const gunnHubMap = new Map([
      [localUrl, "hub_A"],
      [fallbackUrl, "hub_A"]
    ]);
    expect(shouldParkFallbackGateway(fallbackUrl, [localUrl, fallbackUrl], gunnHubMap)).toBe(true);

    // Scenario B: MacBook connects to its local (hub_B) and public fallback (hub_A on GUNN) -> different hubs, DO NOT park!
    const macHubMap = new Map([
      [localUrl, "hub_B"],
      [fallbackUrl, "hub_A"]
    ]);
    expect(shouldParkFallbackGateway(fallbackUrl, [localUrl, fallbackUrl], macHubMap)).toBe(false);

    // Scenario C: MacBook connects to Tailscale peer (hub_A on GUNN) and public fallback (hub_A on GUNN) -> same hub, park fallback!
    const macWithPeerMap = new Map([
      [localUrl, "hub_B"],
      [peerUrl, "hub_A"],
      [fallbackUrl, "hub_A"]
    ]);
    expect(shouldParkFallbackGateway(fallbackUrl, [localUrl, peerUrl, fallbackUrl], macWithPeerMap)).toBe(true);
  });

  it("never parks a fallback whose hub is unknown, even with loopback connected (TASK-010 regression)", () => {
    const fallbackUrl = "wss://mcp.nomsod.net/agent";
    const localUrl = "ws://127.0.0.1:34100/agent";
    expect(shouldParkFallbackGateway(fallbackUrl, [localUrl], new Map([[localUrl, "hub_A"]]))).toBe(false);
    expect(shouldParkFallbackGateway(fallbackUrl, [localUrl])).toBe(false);
  });

  it("detects hub coverage through primary routes only", () => {
    const fallbackUrl = "wss://mcp.nomsod.net/agent";
    const localUrl = "ws://127.0.0.1:34100/agent";
    const map = new Map([[localUrl, "hub_A"], [fallbackUrl, "hub_B"]]);
    expect(isHubCoveredByPrimary("hub_A", [localUrl, fallbackUrl], map)).toBe(true);
    expect(isHubCoveredByPrimary("hub_B", [localUrl, fallbackUrl], map)).toBe(false);
    expect(isHubCoveredByPrimary("", [localUrl], map)).toBe(false);
  });

  it("decides a fallback probe from the announced hub", () => {
    const localUrl = "ws://127.0.0.1:34100/agent";
    const map = new Map([[localUrl, "hub_A"]]);
    expect(decideFallbackProbe("hub_A", [localUrl], map)).toBe("covered");
    expect(decideFallbackProbe("hub_B", [localUrl], map)).toBe("hello");
    expect(decideFallbackProbe(undefined, [localUrl], map)).toBe("legacy-park");
    expect(decideFallbackProbe(undefined, [], map)).toBe("hello");
    expect(decideFallbackProbe("hub_A", [], map)).toBe("hello");
  });

  it("omits loopback injection on Agent-only nodes when configured gateways exist", () => {
    const local = "ws://127.0.0.1:34100/agent";
    const pub = "wss://mcp.nomsod.net/agent";
    expect(resolveInitialGatewayUrls(local, [pub], "Agent")).toEqual([pub]);
    expect(resolveInitialGatewayUrls(local, [pub, pub], "agent\n")).toEqual([pub]);
    expect(resolveInitialGatewayUrls(local, [], "Agent")).toEqual([local]);
    expect(resolveInitialGatewayUrls(local, [pub], "Both")).toEqual([local, pub]);
    expect(resolveInitialGatewayUrls(local, [pub], undefined)).toEqual([local, pub]);
    expect(resolveInitialGatewayUrls(local, [local, pub], "Both")).toEqual([local, pub]);
  });
});
