import { describe, expect, it } from "vitest";
import { DASHBOARD_CLIENT_SCRIPT } from "../src/supervisor/dashboard-client.js";
import { DASHBOARD_CLIENT_CORE_SCRIPT } from "../src/supervisor/dashboard-client-core.js";
import { DASHBOARD_CLIENT_MODALS_SCRIPT } from "../src/supervisor/dashboard-client-modals.js";
import { DASHBOARD_CLIENT_ACTIVITY_AND_INSTALL_SCRIPT } from "../src/supervisor/dashboard-client-activity-and-install.js";
import { DASHBOARD_CLIENT_VIEWS_SCRIPT } from "../src/supervisor/dashboard-client-views.js";

describe("Phase 14: Modular dashboard client script assembly", () => {
  it("keeps each dashboard client domain module focused and exposes expected symbols", () => {
    expect(DASHBOARD_CLIENT_CORE_SCRIPT).toContain("function showConfirmDialog(");
    expect(DASHBOARD_CLIENT_CORE_SCRIPT).toContain("function openCommandPalette(");

    expect(DASHBOARD_CLIENT_MODALS_SCRIPT).toContain("async function openSessionModal(");
    expect(DASHBOARD_CLIENT_MODALS_SCRIPT).toContain("async function openClusterSyncModal(");

    expect(DASHBOARD_CLIENT_ACTIVITY_AND_INSTALL_SCRIPT).toContain("function renderActivityView(");
    expect(DASHBOARD_CLIENT_ACTIVITY_AND_INSTALL_SCRIPT).toContain("function renderInstallView(");

    expect(DASHBOARD_CLIENT_VIEWS_SCRIPT).toContain("function renderDevicesView(");
    expect(DASHBOARD_CLIENT_VIEWS_SCRIPT).toContain("async function loadOverview(");
  });

  it("assembles a syntactically valid browser script with all four fragments", () => {
    expect(DASHBOARD_CLIENT_SCRIPT).toBe(
      DASHBOARD_CLIENT_CORE_SCRIPT +
        DASHBOARD_CLIENT_MODALS_SCRIPT +
        DASHBOARD_CLIENT_ACTIVITY_AND_INSTALL_SCRIPT +
        DASHBOARD_CLIENT_VIEWS_SCRIPT
    );
    expect(() => new Function(DASHBOARD_CLIENT_SCRIPT)).not.toThrow();
  });
});
