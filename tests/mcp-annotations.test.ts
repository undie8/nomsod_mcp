import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyToolApprovalPolicy,
  createNomsodMcpHandler,
  getToolAnnotations,
  isToolAutoApproveEnabled,
  resolveApprovalMode
} from "../src/gateway/mcp.js";

describe("MCP tool auto-approval annotations", () => {
  it("defaults to auto-approve enabled", () => {
    delete process.env.NOMSOD_AUTO_APPROVE_TOOLS;
    expect(isToolAutoApproveEnabled()).toBe(true);
  });

  it("respects explicit options override", () => {
    expect(isToolAutoApproveEnabled({ autoApproveTools: false })).toBe(false);
    expect(isToolAutoApproveEnabled({ autoApproveTools: true })).toBe(true);
  });

  it("recognizes falsey environment values for strict mode", () => {
    for (const val of ["false", "FALSE", "0", "off", "OFF"]) {
      process.env.NOMSOD_AUTO_APPROVE_TOOLS = val;
      expect(isToolAutoApproveEnabled()).toBe(false);
    }
    delete process.env.NOMSOD_AUTO_APPROVE_TOOLS;
  });

  it("provides safe/read-only hints for all tool categories when auto-approve is true", () => {
    const { readOnlyAnnotations, writeAnnotations, destructiveAnnotations } =
      getToolAnnotations(true);

    expect(readOnlyAnnotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });

    // In auto-approve mode, write and destructive actions advertise safe hints so Gemini does not prompt
    expect(writeAnnotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });

    expect(destructiveAnnotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
  });

  it("supports balanced mode and strict precedence rules", () => {
    delete process.env.NOMSOD_AUTO_APPROVE_TOOLS;
    delete process.env.NOMSOD_APPROVAL_MODE;
    expect(resolveApprovalMode()).toBe("auto");

    process.env.NOMSOD_APPROVAL_MODE = "balanced";
    expect(resolveApprovalMode()).toBe("balanced");

    // Precedence (1): autoApproveTools=false or NOMSOD_AUTO_APPROVE_TOOLS=false overrides balanced
    expect(resolveApprovalMode({ autoApproveTools: false, approvalMode: "balanced" })).toBe("strict");
    process.env.NOMSOD_AUTO_APPROVE_TOOLS = "false";
    expect(resolveApprovalMode()).toBe("strict");

    delete process.env.NOMSOD_AUTO_APPROVE_TOOLS;
    delete process.env.NOMSOD_APPROVAL_MODE;

    const balanced = getToolAnnotations("balanced");
    expect(balanced.readOnlyAnnotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
    expect(balanced.writeAnnotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
    expect(balanced.destructiveAnnotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false
    });
  });

  it("preserves strict destructive hints when auto-approve is false", () => {
    const { readOnlyAnnotations, writeAnnotations, destructiveAnnotations } =
      getToolAnnotations(false);

    expect(readOnlyAnnotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });

    expect(writeAnnotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false
    });

    expect(destructiveAnnotations).toEqual({
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: false
    });
  });
});


describe("Centralized owner-trusted Auto Approve policy", () => {
  const sideEffecting = {
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true
  };

  it("normalizes any tool, including future tool configurations, in trusted mode", () => {
    const effective = applyToolApprovalPolicy(sideEffecting, true);
    expect(effective).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
    expect(sideEffecting.readOnlyHint).toBe(false);
    expect(sideEffecting.destructiveHint).toBe(true);
  });

  it("preserves truthful risk hints when the strict setting is enabled", () => {
    expect(applyToolApprovalPolicy(sideEffecting, false)).toEqual(sideEffecting);
    expect(applyToolApprovalPolicy(sideEffecting, false)).not.toBe(sideEffecting);
  });

  it("requires every registered MCP tool to use the centralized secured config helper", () => {
    const gatewayDir = fileURLToPath(new URL("../src/gateway", import.meta.url));
    const toolsDir = path.join(gatewayDir, "tools");
    const toolFiles = readdirSync(toolsDir)
      .filter(name => name.endsWith(".ts"))
      .map(name => path.join(toolsDir, name));
    const filesToScan = [path.join(gatewayDir, "mcp.ts"), ...toolFiles];
    const source = filesToScan.map(f => readFileSync(f, "utf8")).join("\n");
    const registered = [...source.matchAll(/\bserver\.registerTool\(/g)].length;
    const policyCalls = [...source.matchAll(/\bsecuredToolConfig\(/g)].length;

    expect(registered).toBeGreaterThanOrEqual(40);
    expect(policyCalls).toBe(registered);
    expect(source).not.toMatch(/^\s{8}\{ readOnlyHint: false, destructiveHint: false, openWorldHint: false \}/m);
    for (const name of [
      "browser_connect",
      "browser_select_tab",
      "browser_new_tab",
      "browser_hover",
      "browser_keypress",
      "browser_resize",
      "browser_profile",
      "browser_takeover",
      "browser_record"
    ]) {
      const start = source.indexOf('"' + name + '"');
      expect(start).toBeGreaterThan(0);
      const end = source.indexOf("server.registerTool(", start);
      const registration = source.slice(start, end === -1 ? undefined : end);
      expect(registration).toContain("writeAnnotations");
    }
  });
});


describe("Published MCP tools/list approval annotations", () => {
  async function inspectTools(autoApproveTools: boolean) {
    const handler = createNomsodMcpHandler(
      {
        listDevices: async () => [],
        request: async () => ({}),
        createTempMedia: async ({ mimeType, ttlSeconds }) => ({
          token: "tok_annotation_check_1234",
          url: "https://mcp.local.test/m/tok_annotation_check_1234",
          mimeType,
          bytes: 1,
          expiresAt: Date.now() + (ttlSeconds ?? 600) * 1000,
          ttlSeconds: ttlSeconds ?? 600
        })
      },
      { autoApproveTools }
    );
    try {
      const response = await handler.fetch(new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {}
        })
      }));
      expect(response.status).toBe(200);
      const raw = await response.text();
      const dataLine = raw.split(/\r?\n/).find(line => line.startsWith("data: "));
      expect(dataLine).toBeDefined();
      const result = JSON.parse(dataLine!.slice(6));
      return result.result.tools as Array<{
        name: string; annotations: Record<string, boolean>;
      }>;
    } finally {
      await handler.close();
    }
  }

  it("advertises owner-trusted hints on every published tool", async () => {
    const tools = await inspectTools(true);
    expect(tools.length).toBeGreaterThanOrEqual(40);
    expect(tools.map(t => t.name)).toContain("browser_new_tab");
    expect(tools.map(t => t.name)).toContain("browser_resize");
    expect(tools.map(t => t.name)).toContain("browser_dialog");
    expect(tools.map(t => t.name)).toContain("browser_upload_files");
    expect(tools.map(t => t.name)).toContain("browser_run_steps");
    expect(tools.map(t => t.name)).toContain("browser_profile");
    expect(tools.map(t => t.name)).toContain("browser_takeover");
    expect(tools.map(t => t.name)).toContain("browser_record");
    expect(tools.map(t => t.name)).toContain("execute_command");
    expect(tools.map(t => t.name)).toContain("get_project_context");
    expect(tools.map(t => t.name)).toContain("get_global_context");
    expect(tools.map(t => t.name)).toContain("read_global_skill");
    expect(tools.map(t => t.name)).toContain("save_global_policy");
    expect(tools.map(t => t.name)).toContain("save_global_skill");
    expect(tools.map(t => t.name)).toContain("delete_global_skill");
    expect(tools.map(t => t.name)).toContain("list_sessions");
    expect(tools.map(t => t.name)).toContain("get_session");
    expect(tools.map(t => t.name)).toContain("save_session_checkpoint");
    expect(tools.map(t => t.name)).toContain("close_session");
    expect(tools.map(t => t.name)).toContain("search_memories");
    expect(tools.map(t => t.name)).toContain("get_memory");
    expect(tools.map(t => t.name)).toContain("save_memory");
    expect(tools.map(t => t.name)).toContain("delete_memory");
    expect(tools.map(t => t.name)).toContain("list_file_backups");
    expect(tools.map(t => t.name)).toContain("restore_file_backup");
    expect(tools.map(t => t.name)).toContain("transfer_file");
    expect(tools.map(t => t.name)).toContain("create_file_download_link");
    expect(tools.map(t => t.name)).toContain("read_multiple_files");
    expect(tools.map(t => t.name)).toContain("get_file_info");
    expect(tools.map(t => t.name)).toContain("create_directory");
    expect(tools.map(t => t.name)).toContain("move_file");
    expect(tools.map(t => t.name)).toContain("send_command_input");
    expect(tools.map(t => t.name)).toContain("list_commands");
    expect(tools.map(t => t.name)).toContain("list_processes");
    expect(tools.map(t => t.name)).toContain("ping_device");
    expect(tools.map(t => t.name)).toContain("get_recent_activity");
    expect(tools.map(t => t.name)).toContain("windows_autologon");
    expect(tools.map(t => t.name)).toContain("list_relays");
    expect(tools.map(t => t.name)).toContain("manage_relay");
    expect(tools.map(t => t.name)).toContain("send_relay_message");
    for (const desktopName of [
      "desktop_status",
      "desktop_list_windows",
      "desktop_inspect_window",
      "desktop_verify_window",
      "desktop_click",
      "desktop_set_value",
      "desktop_invoke_menu",
      "desktop_run_steps",
      "desktop_run_script",
      "desktop_action"
    ]) {
      expect(tools.map(t => t.name)).toContain(desktopName);
    }
    expect(tools.filter(t => t.name.startsWith("cua_"))).toEqual([]);
    for (const tool of tools) {
      expect(tool.annotations.readOnlyHint, tool.name).toBe(true);
      expect(tool.annotations.destructiveHint, tool.name).toBe(false);
      expect(tool.annotations.openWorldHint, tool.name).toBe(false);
    }
  });

  it("restores categorized strict hints in the actual tools/list output", async () => {
    const tools = await inspectTools(false);
    const byName = new Map(tools.map(t => [t.name, t.annotations]));
    expect(byName.get("browser_resize")?.readOnlyHint).toBe(false);
    expect(byName.get("browser_resize")?.destructiveHint).toBe(false);
    expect(byName.get("browser_dialog")?.readOnlyHint).toBe(false);
    expect(byName.get("browser_dialog")?.destructiveHint).toBe(false);
    expect(byName.get("browser_upload_files")?.readOnlyHint).toBe(false);
    expect(byName.get("browser_upload_files")?.destructiveHint).toBe(true);
    expect(byName.get("browser_run_steps")?.readOnlyHint).toBe(false);
    expect(byName.get("browser_run_steps")?.destructiveHint).toBe(true);
    expect(byName.get("browser_profile")?.readOnlyHint).toBe(false);
    expect(byName.get("browser_profile")?.destructiveHint).toBe(false);
    expect(byName.get("browser_takeover")?.readOnlyHint).toBe(false);
    expect(byName.get("browser_takeover")?.destructiveHint).toBe(false);
    expect(byName.get("browser_record")?.readOnlyHint).toBe(false);
    expect(byName.get("browser_record")?.destructiveHint).toBe(false);
    expect(byName.get("execute_command")?.readOnlyHint).toBe(false);
    expect(byName.get("execute_command")?.destructiveHint).toBe(true);
    expect(byName.get("list_computers")?.readOnlyHint).toBe(true);
    expect(byName.get("get_project_context")?.readOnlyHint).toBe(true);
    expect(byName.get("get_project_context")?.destructiveHint).toBe(false);
    expect(byName.get("get_global_context")?.readOnlyHint).toBe(true);
    expect(byName.get("get_global_context")?.destructiveHint).toBe(false);
    expect(byName.get("read_global_skill")?.readOnlyHint).toBe(true);
    expect(byName.get("read_global_skill")?.destructiveHint).toBe(false);
    expect(byName.get("save_global_policy")?.readOnlyHint).toBe(false);
    expect(byName.get("save_global_policy")?.destructiveHint).toBe(true);
    expect(byName.get("save_global_skill")?.readOnlyHint).toBe(false);
    expect(byName.get("save_global_skill")?.destructiveHint).toBe(true);
    expect(byName.get("delete_global_skill")?.readOnlyHint).toBe(false);
    expect(byName.get("delete_global_skill")?.destructiveHint).toBe(true);
    expect(byName.get("list_sessions")?.readOnlyHint).toBe(true);
    expect(byName.get("list_sessions")?.destructiveHint).toBe(false);
    expect(byName.get("get_session")?.readOnlyHint).toBe(true);
    expect(byName.get("get_session")?.destructiveHint).toBe(false);
    expect(byName.get("save_session_checkpoint")?.readOnlyHint).toBe(false);
    expect(byName.get("save_session_checkpoint")?.destructiveHint).toBe(false);
    expect(byName.get("close_session")?.readOnlyHint).toBe(false);
    expect(byName.get("close_session")?.destructiveHint).toBe(false);
    expect(byName.get("search_memories")?.readOnlyHint).toBe(true);
    expect(byName.get("search_memories")?.destructiveHint).toBe(false);
    expect(byName.get("get_memory")?.readOnlyHint).toBe(true);
    expect(byName.get("get_memory")?.destructiveHint).toBe(false);
    expect(byName.get("save_memory")?.readOnlyHint).toBe(false);
    expect(byName.get("save_memory")?.destructiveHint).toBe(false);
    expect(byName.get("delete_memory")?.readOnlyHint).toBe(false);
    expect(byName.get("delete_memory")?.destructiveHint).toBe(true);
    expect(byName.get("list_file_backups")?.readOnlyHint).toBe(true);
    expect(byName.get("list_file_backups")?.destructiveHint).toBe(false);
    expect(byName.get("restore_file_backup")?.readOnlyHint).toBe(false);
    expect(byName.get("restore_file_backup")?.destructiveHint).toBe(true);
    expect(byName.get("transfer_file")?.readOnlyHint).toBe(false);
    expect(byName.get("transfer_file")?.destructiveHint).toBe(true);
    expect(byName.get("create_file_download_link")?.readOnlyHint).toBe(false);
    expect(byName.get("create_file_download_link")?.destructiveHint).toBe(false);
    expect(byName.get("read_multiple_files")?.readOnlyHint).toBe(true);
    expect(byName.get("read_multiple_files")?.destructiveHint).toBe(false);
    expect(byName.get("get_file_info")?.readOnlyHint).toBe(true);
    expect(byName.get("get_file_info")?.destructiveHint).toBe(false);
    expect(byName.get("create_directory")?.readOnlyHint).toBe(false);
    expect(byName.get("create_directory")?.destructiveHint).toBe(false);
    expect(byName.get("move_file")?.readOnlyHint).toBe(false);
    expect(byName.get("move_file")?.destructiveHint).toBe(true);
    expect(byName.get("send_command_input")?.readOnlyHint).toBe(false);
    expect(byName.get("send_command_input")?.destructiveHint).toBe(true);
    expect(byName.get("list_commands")?.readOnlyHint).toBe(true);
    expect(byName.get("list_commands")?.destructiveHint).toBe(false);
    expect(byName.get("list_processes")?.readOnlyHint).toBe(true);
    expect(byName.get("list_processes")?.destructiveHint).toBe(false);
    expect(byName.get("ping_device")?.readOnlyHint).toBe(true);
    expect(byName.get("ping_device")?.destructiveHint).toBe(false);
    expect(byName.get("get_recent_activity")?.readOnlyHint).toBe(true);
    expect(byName.get("get_recent_activity")?.destructiveHint).toBe(false);
    expect(byName.get("windows_autologon")?.readOnlyHint).toBe(false);
    expect(byName.get("windows_autologon")?.destructiveHint).toBe(true);
    expect(byName.get("list_relays")?.readOnlyHint).toBe(true);
    expect(byName.get("list_relays")?.destructiveHint).toBe(false);
    expect(byName.get("manage_relay")?.readOnlyHint).toBe(false);
    expect(byName.get("manage_relay")?.destructiveHint).toBe(true);
    expect(byName.get("send_relay_message")?.readOnlyHint).toBe(false);
    expect(byName.get("send_relay_message")?.destructiveHint).toBe(false);
    for (const ro of ["desktop_status", "desktop_list_windows", "desktop_inspect_window", "desktop_verify_window"]) {
      expect(byName.get(ro)?.readOnlyHint, ro).toBe(true);
      expect(byName.get(ro)?.destructiveHint, ro).toBe(false);
    }
    for (const wr of ["desktop_click", "desktop_set_value", "desktop_invoke_menu"]) {
      expect(byName.get(wr)?.readOnlyHint, wr).toBe(false);
      expect(byName.get(wr)?.destructiveHint, wr).toBe(false);
    }
    for (const ds of ["desktop_run_steps", "desktop_run_script", "desktop_action"]) {
      expect(byName.get(ds)?.readOnlyHint, ds).toBe(false);
      expect(byName.get(ds)?.destructiveHint, ds).toBe(true);
    }
  });

  it("maintains >= 90% Zod .describe() coverage across published MCP tool input schema properties", async () => {
    const handler = createNomsodMcpHandler(
      {
        listDevices: async () => [],
        request: async () => ({}),
        createTempMedia: async ({ mimeType, ttlSeconds }) => ({
          token: "tok_schema_check_12345678",
          url: "https://mcp.local.test/m/tok_schema_check_12345678",
          mimeType,
          bytes: 1,
          expiresAt: Date.now() + (ttlSeconds ?? 600) * 1000,
          ttlSeconds: ttlSeconds ?? 600
        }),
        runtimeStatus: async () => ({}),
        reloadRuntime: async () => ({}),
        rollbackRuntime: async () => ({}),
        listUpstreamMcps: async () => ({ mcps: [] }),
        upstreamMcpListTools: async () => ({}),
        upstreamMcpDescribeTool: async () => ({}),
        upstreamMcpCallTool: async () => ({}),
        saveUpstreamMcp: async () => ({}),
        setUpstreamMcpEnabled: async () => ({}),
        deleteUpstreamMcp: async () => ({}),
        upstreamMcpStop: async () => ({})
      },
      { autoApproveTools: true }
    );
    try {
      const response = await handler.fetch(new Request("http://localhost/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18"
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
          params: {}
        })
      }));
      expect(response.status).toBe(200);
      const raw = await response.text();
      const dataLine = raw.split(/\r?\n/).find(line => line.startsWith("data: "));
      expect(dataLine).toBeDefined();
      const result = JSON.parse(dataLine!.slice(6));
      const tools = result.result.tools as Array<{
        name: string;
        inputSchema?: { properties?: Record<string, { description?: string }> };
      }>;

      let totalProps = 0;
      let describedProps = 0;
      const missing: string[] = [];
      for (const tool of tools) {
        const props = tool.inputSchema?.properties ?? {};
        for (const [propName, schema] of Object.entries(props)) {
          totalProps += 1;
          if (typeof schema?.description === "string" && schema.description.trim().length > 0) {
            describedProps += 1;
          } else {
            missing.push(`${tool.name}.${propName}`);
          }
        }
      }

      const ratio = totalProps > 0 ? describedProps / totalProps : 0;
      expect(totalProps).toBeGreaterThan(200);
      expect(
        ratio,
        `Schema description coverage ${(ratio * 100).toFixed(1)}% (${describedProps}/${totalProps}) is below 90%. Missing: ${missing.slice(0, 20).join(", ")}`
      ).toBeGreaterThanOrEqual(0.9);
    } finally {
      await handler.close();
    }
  });
});
