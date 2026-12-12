import { DASHBOARD_CLIENT_CORE_SCRIPT } from "./dashboard-client-core.js";
import { DASHBOARD_CLIENT_MODALS_SCRIPT } from "./dashboard-client-modals.js";
import { DASHBOARD_CLIENT_ACTIVITY_AND_INSTALL_SCRIPT } from "./dashboard-client-activity-and-install.js";
import { DASHBOARD_CLIENT_VIEWS_SCRIPT } from "./dashboard-client-views.js";

export const DASHBOARD_CLIENT_SCRIPT = [
  DASHBOARD_CLIENT_CORE_SCRIPT,
  DASHBOARD_CLIENT_MODALS_SCRIPT,
  DASHBOARD_CLIENT_ACTIVITY_AND_INSTALL_SCRIPT,
  DASHBOARD_CLIENT_VIEWS_SCRIPT
].join("");
