import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { executeBrowserAction, type BrowserActionManager } from "../src/agent/actions-browser.js";
import { executeDesktopAction, type DesktopActionDeps } from "../src/agent/actions-desktop.js";
import { createSupportClusterCoordinator } from "../src/supervisor/support-cluster-coordinator.js";

function makeBrowserMock(): BrowserActionManager {
  return {
    connect: vi.fn(async opts => ({ ok: true, opts })) as any,
    listTabs: vi.fn(async () => ({ ok: true, tabs: [] })) as any,
    selectTab: vi.fn(async (id, opts) => ({ ok: true, id, opts })) as any,
    newTab: vi.fn(async opts => ({ ok: true, opts })) as any,
    closeTab: vi.fn(async opts => ({ ok: true, opts })) as any,
    hover: vi.fn(async opts => ({ ok: true, opts })) as any,
    keypress: vi.fn(async opts => ({ ok: true, opts })) as any,
    resize: vi.fn(async opts => ({ ok: true, opts })) as any,
    waitFor: vi.fn(async opts => ({ ok: true, opts })) as any,
    consoleMessages: vi.fn(async opts => ({ ok: true, opts })) as any,
    networkMessages: vi.fn(async opts => ({ ok: true, opts })) as any,
    audit: vi.fn(async () => ({ ok: true })) as any,
    navigate: vi.fn(async opts => ({ ok: true, opts })) as any,
    click: vi.fn(async opts => ({ ok: true, opts })) as any,
    type: vi.fn(async opts => ({ ok: true, opts })) as any,
    snapshot: vi.fn(async opts => ({ ok: true, opts })) as any,
    screenshot: vi.fn(async opts => ({ ok: true, opts })) as any,
    close: vi.fn(async () => ({ ok: true })) as any,
    dialog: vi.fn(async opts => ({ ok: true, opts })) as any,
    uploadFiles: vi.fn(async opts => ({ ok: true, opts })) as any,
    runSteps: vi.fn(async opts => ({ ok: true, opts })) as any,
    profile: vi.fn(async opts => ({ ok: true, opts })) as any,
    takeover: vi.fn(async opts => ({ ok: true, opts })) as any,
    record: vi.fn(async opts => ({ ok: true, opts })) as any,
    networkMock: vi.fn(async opts => ({ ok: true, opts })) as any,
    emulate: vi.fn(async opts => ({ ok: true, opts })) as any,
    highlightElement: vi.fn(async opts => ({ ok: true, opts })) as any,
    screencast: vi.fn(async opts => ({ ok: true, opts })) as any,
    webMcp: vi.fn(async opts => ({ ok: true, opts })) as any,
    replayFlow: vi.fn(async opts => ({ ok: true, opts })) as any
  };
}

function makeDesktopDepsMock(): DesktopActionDeps {
  return {
    cua: {
      click: vi.fn(async opts => ({ ok: true, via: "cua", opts })) as any,
      moveCursor: vi.fn(async opts => ({ ok: true, via: "cua", opts })) as any,
      typeText: vi.fn(async opts => ({ ok: true, via: "cua", opts })) as any,
      keyPress: vi.fn(async opts => ({ ok: true, via: "cua", opts })) as any,
      listWindows: vi.fn(async () => ({
        ok: true,
        windows: {
          structuredContent: {
            windows: [
              { window_id: 101, title: "Editor", app_name: "Code", pid: 42, is_on_screen: true },
              { window_id: 102, title: "Terminal", app_name: "WindowsTerminal", pid: 43, is_on_screen: true }
            ]
          }
        }
      })) as any,
      status: vi.fn(async opts => ({ ok: true, opts })) as any,
      windowState: vi.fn(async opts => ({ ok: true, opts })) as any,
      verifyState: vi.fn(async opts => ({ ok: true, opts })) as any,
      setValue: vi.fn(async opts => ({ ok: true, opts })) as any,
      invokeMenu: vi.fn(async opts => ({ ok: true, opts })) as any,
      runSteps: vi.fn(async opts => ({ ok: true, opts })) as any,
      runScript: vi.fn(async opts => ({ ok: true, opts })) as any,
      rawCall: vi.fn(async opts => ({ ok: true, opts })) as any
    },
    captureScreenshot: vi.fn(async opts => ({ ok: true, opts })) as any,
    desktopClick: vi.fn(async opts => ({ ok: true, via: "legacy", opts })) as any,
    desktopMouseMove: vi.fn(async opts => ({ ok: true, via: "legacy", opts })) as any,
    desktopGetCursorPosition: vi.fn(async () => ({ ok: true, x: 10, y: 20 })) as any,
    desktopType: vi.fn(async opts => ({ ok: true, via: "legacy", opts })) as any,
    desktopKeyPress: vi.fn(async opts => ({ ok: true, via: "legacy", opts })) as any,
    desktopListWindows: vi.fn(async opts => ({ ok: true, windows: [{ title: "LegacyWin" }], opts })) as any,
    desktopFocusWindow: vi.fn(async opts => ({ ok: true, opts })) as any,
    mapImageToDesktopCoords: vi.fn((x: number, y: number) => ({ desktopX: x * 2, desktopY: y * 2, geometry: {} as any })),
    getImageDimensionsFromBase64: vi.fn(() => ({ width: 800, height: 600 })),
    extractAnnotatableBoxes: vi.fn(() => []),
    annotateImageWithBoxes: vi.fn(async () => ({ annotated: false, base64: "", mimeType: "image/png" })) as any
  };
}

describe("Phase 8 decomposition: actions-browser", () => {
  it("filters invalid keypress modifiers and coerces browser.click defaults", async () => {
    const mgr = makeBrowserMock();
    await executeBrowserAction("browser.keypress", {
      key: "Enter",
      modifiers: ["Control", "Bogus", "Shift", 123]
    }, mgr);
    expect(mgr.keypress).toHaveBeenCalledWith({
      key: "Enter",
      modifiers: ["Control", "Shift"]
    });

    await executeBrowserAction("browser.click", {
      selector: "#submit",
      button: "invalid-button",
      synthetic: true
    }, mgr);
    expect(mgr.click).toHaveBeenCalledWith(
      expect.objectContaining({
        selector: "#submit",
        button: "left",
        synthetic: true
      })
    );
  });

  it("validates requiredString and throws on unsupported browser method", async () => {
    const mgr = makeBrowserMock();
    await expect(executeBrowserAction("browser.navigate", {}, mgr)).rejects.toThrow(/url/i);
    await expect(executeBrowserAction("browser.unknown_op", {}, mgr)).rejects.toThrow(
      "Unsupported agent method: browser.unknown_op"
    );
  });
});

describe("Phase 8 decomposition: actions-desktop", () => {
  it("routes desktop.click to CUA when elementToken/pid is set and maps image coordinates for legacy clicks", async () => {
    const deps = makeDesktopDepsMock();

    const bgRes = (await executeDesktopAction(
      "desktop.click",
      { pid: 99, elementToken: "el_1", double: true },
      deps
    )) as any;
    expect(bgRes.via).toBe("cua");
    expect(deps.cua.click).toHaveBeenCalledWith(
      expect.objectContaining({ pid: 99, elementToken: "el_1", action: "double_click" })
    );

    const legacyRes = (await executeDesktopAction(
      "desktop.click",
      { x: 50, y: 75, coordinateSpace: "image" },
      deps
    )) as any;
    expect(legacyRes.via).toBe("legacy");
    expect(legacyRes.mappedCoordinates).toEqual({
      imageX: 50,
      imageY: 75,
      desktopX: 100,
      desktopY: 150
    });

    await expect(
      executeDesktopAction("desktop.click", { x: 10, y: 20, pid: 5, coordinateSpace: "image" }, deps)
    ).rejects.toThrow(/coordinateSpace='image'/);
  });

  it("filters background windows and falls back to legacy when CUA fails", async () => {
    const deps = makeDesktopDepsMock();
    const filtered = (await executeDesktopAction(
      "desktop.list_windows",
      { filter: "code" },
      deps
    )) as any;
    expect(filtered.engine).toBe("background");
    expect(filtered.windows).toHaveLength(1);
    expect(filtered.windows[0].title).toBe("Editor");

    (deps.cua.listWindows as any).mockRejectedValueOnce(new Error("cua down"));
    const fallback = (await executeDesktopAction("desktop.list_windows", {}, deps)) as any;
    expect(fallback.engine).toBe("legacy");
    expect(deps.desktopListWindows).toHaveBeenCalled();

    await expect(
      executeDesktopAction("desktop.inspect_window", { pid: 0, windowId: 1 }, deps)
    ).rejects.toThrow(/pid must be a positive integer/);
  });
});

describe("Phase 8 decomposition: support-cluster-coordinator", () => {
  it("builds deduplicated, sorted cluster device inventory with SSH mesh and SSH targets", async () => {
    const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "nomsod-coord-"));
    try {
      mkdirSync(path.join(tmpRoot, "data"), { recursive: true });
      writeFileSync(
        path.join(tmpRoot, "data", "device.json"),
        JSON.stringify({ deviceId: "dev-local-hub" }),
        "utf8"
      );

      const markClusterRole = vi.fn(async () => {});
      const coordinator = createSupportClusterCoordinator({
        root: tmpRoot,
        nodeName: "Undie",
        clusterKey: "ck_test",
        registry: {
          listRecords: () => [
            {
              deviceId: "dev-agent-old",
              lastSeenAt: "2026-01-01T00:00:00.000Z",
              firstPairedAt: "2025-12-01T00:00:00.000Z",
              lastDescriptor: {
                displayName: "Workstation",
                hostname: "workstation",
                platform: "win32",
                arch: "x64"
              }
            } as any,
            {
              deviceId: "dev-agent-new",
              lastSeenAt: "2026-06-01T00:00:00.000Z",
              firstPairedAt: "2026-05-01T00:00:00.000Z",
              lastDescriptor: {
                displayName: "Workstation",
                hostname: "workstation",
                platform: "win32",
                arch: "x64"
              }
            } as any
          ],
          markClusterRole
        },
        supportSessions: {
          exportRecords: () => [],
          mergePeerRecords: async () => ({ changed: false, applied: 0, newlyRevokedDeviceIds: [] }),
          listSessions: () => [
            {
              sessionId: "sup_1",
              deviceId: "support_1",
              label: "Guest PC",
              status: "active",
              originNode: "Undie",
              persistent: false,
              createdAtMs: 1700000000000,
              updatedAtMs: 1700000001000,
              expiresAtMs: null
            } as any
          ],
          findPendingByRedeemToken: () => undefined,
          redeemSession: async () => ({ ok: false, reason: "invalid" }),
          renameSession: async () => null,
          revokeSession: async () => null,
          verifySupportToken: () => ({ ok: false, reason: "invalid" })
        },
        peerJsonRequest: async (_baseUrl, _method, target) => {
          if (target === "/internal/devices/inventory") {
            return {
              status: 200,
              json: {
                ok: true,
                nodeName: "mac",
                localDeviceId: "dev-peer-hub",
                liveDevices: [
                  {
                    deviceId: "dev-peer-hub",
                    displayName: "mac",
                    hostname: "mac",
                    platform: "darwin",
                    arch: "arm64",
                    online: true,
                    lastSeenAt: "2026-12-12T10:00:00.000Z",
                    capabilities: []
                  }
                ],
                knownDevices: []
              }
            };
          }
          if (target === "/internal/support/devices") {
            return { status: 200, json: { ok: true, nodeName: "mac", devices: [] } };
          }
          return null;
        },
        getHub: () => ({
          endSupportDevice: async () => false,
          updateSupportDeviceLabel: () => false,
          listDevices: () => [
            {
              deviceId: "dev-local-hub",
              displayName: "Undie",
              hostname: "Undie",
              platform: "win32",
              arch: "x64",
              online: true,
              lastSeenAt: "2026-12-12T11:00:00.000Z",
              capabilities: []
            } as any
          ]
        }),
        getSshMeshStore: () => ({
          listNodes: () => [
            {
              deviceId: "dev-local-hub",
              hostname: "Undie",
              tailscaleIp: "100.64.0.10",
              sshUser: "undie",
              sshPort: 22,
              revoked: false,
              updatedAtMs: 100
            } as any
          ]
        }),
        getSshTargetStore: () => ({
          listTargets: () => [
            {
              id: "nas1",
              deviceId: "ssh_nas1",
              label: "NAS",
              host: "192.168.1.50",
              port: 22,
              username: "admin",
              platform: "linux",
              online: true,
              createdAtMs: 1700000000000,
              lastSeenAtMs: 1700000002000
            } as any
          ]
        }),
        getResolveAuthenticatedPeers: () => async () => ["http://peer-mac:3224"]
      });

      const items = await coordinator.buildDeviceInventoryAcrossCluster();
      expect(items.map(i => i.deviceId)).toEqual([
        "dev-local-hub",
        "dev-peer-hub",
        "dev-agent-new",
        "support_1",
        "ssh_nas1"
      ]);
      expect(items[0].category).toBe("cluster");
      expect(items[0].sshMeshIp).toBe("100.64.0.10");
      expect(items[1].category).toBe("cluster");
      expect(items[2].category).toBe("agent");
      expect(markClusterRole).toHaveBeenCalledWith("dev-local-hub");
      expect(markClusterRole).toHaveBeenCalledWith("dev-peer-hub");
    } finally {
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("fans out endSupportSessionAcrossCluster to peers and returns aggregated disconnect info", async () => {
    const peerCalls: Array<{ target: string; body: unknown }> = [];
    const coordinator = createSupportClusterCoordinator({
      root: os.tmpdir(),
      nodeName: "Undie",
      clusterKey: "ck_test",
      registry: { listRecords: () => [], markClusterRole: async () => {} },
      supportSessions: {
        exportRecords: () => [],
        mergePeerRecords: async () => ({ changed: false, applied: 0, newlyRevokedDeviceIds: [] }),
        listSessions: () => [],
        findPendingByRedeemToken: () => undefined,
        redeemSession: async () => ({ ok: false, reason: "invalid" }),
        renameSession: async () => null,
        revokeSession: async () => ({ sessionId: "sup_abc", deviceId: "support_abc" } as any),
        verifySupportToken: () => ({ ok: false, reason: "invalid" })
      },
      peerJsonRequest: async (_baseUrl, _method, target, body) => {
        peerCalls.push({ target, body });
        if (target === "/internal/support/end") {
          return {
            status: 200,
            json: { ok: true, sessionId: "sup_abc", deviceId: "support_abc", disconnected: true, nodeName: "mac" }
          };
        }
        return { status: 200, json: { ok: true, records: [] } };
      },
      getHub: () => ({
        endSupportDevice: async () => false,
        updateSupportDeviceLabel: () => false,
        listDevices: () => []
      }),
      getSshMeshStore: () => ({ listNodes: () => [] }),
      getSshTargetStore: () => ({ listTargets: () => [] }),
      getResolveAuthenticatedPeers: () => async () => ["http://peer-mac:3224"]
    });

    const result = await coordinator.endSupportSessionAcrossCluster("sup_abc", "manual_close");
    expect(result).toEqual({
      ok: true,
      sessionId: "sup_abc",
      deviceId: "support_abc",
      status: "revoked",
      disconnected: true,
      hostNode: "mac"
    });
    expect(peerCalls.some(c => c.target === "/internal/support/end")).toBe(true);
  });
});
