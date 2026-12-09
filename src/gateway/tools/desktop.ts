import { z } from "zod";
import type { CuaToolCallResult } from "../../shared/cua-types.js";
import { previewLinkInputFields, textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerDesktopTools(ctx: ToolRegistrationContext): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations,
    tryCreatePreviewLink
  } = ctx;

  const formatDesktopEngineResult = async (
    res: CuaToolCallResult,
    previewOptions?: { previewTtlSeconds?: number; oneTimeView?: boolean; previewMaxViews?: number },
    defaultFilename = "desktop-window.png"
  ) => {
    const images = Array.isArray(res?.images) ? res.images : [];
    const previews: Array<{
      index: number;
      mimeType: string;
      bytes: number;
      previewUrl?: string;
      previewExpiresAt?: string;
      previewTtlSeconds?: number;
      previewMaxViews?: number;
    }> = [];

    for (let i = 0; i < images.length; i++) {
      const img = images[i];
      const ext = img.mimeType === "image/jpeg" ? "jpg" : "png";
      const filename =
        images.length === 1
          ? defaultFilename.replace(/\.[^.]+$/, `.${ext}`)
          : defaultFilename.replace(/\.[^.]+$/, `-${i + 1}.${ext}`);
      const preview = await tryCreatePreviewLink(img.data, img.mimeType, filename, previewOptions);
      previews.push({
        index: i,
        mimeType: img.mimeType,
        bytes: img.bytes,
        ...preview
      });
    }

    const { images: _omittedImages, ...meta } = res && typeof res === "object"
      ? res
      : ({ ok: false, tool: "unknown", isError: true, text: String(res), images: [], durationMs: 0 } as CuaToolCallResult);

    const singlePreview = previews.length === 1 ? previews[0] : undefined;
    const payload = {
      ...meta,
      imageCount: images.length,
      ...(singlePreview?.previewUrl
        ? {
            previewUrl: singlePreview.previewUrl,
            previewExpiresAt: singlePreview.previewExpiresAt,
            previewTtlSeconds: singlePreview.previewTtlSeconds,
            ...(singlePreview.previewMaxViews !== undefined
              ? { previewMaxViews: singlePreview.previewMaxViews }
              : {})
          }
        : {}),
      ...(previews.length > 1 ? { previews } : {})
    };

    const content: Array<
      | { type: "text"; text: string }
      | { type: "image"; data: string; mimeType: string }
    > = [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2)
      }
    ];

    for (const img of images) {
      content.push({
        type: "image" as const,
        data: img.data,
        mimeType: img.mimeType
      });
    }

    return {
      content,
      ...(meta.isError ? { isError: true } : {})
    };
  };

  server.registerTool(
    "desktop_click",
    securedToolConfig(
      {
        title: "Click desktop UI element or coordinates",
        description:
          "Unified Nomsod desktop click. Pass pid + elementToken (from desktop_inspect_window) or pid (+ optional windowId) + (x, y) for background-first clicks without stealing user focus; set targetKind='desktop' with (x, y) for desktop-level clicks; or pass (x, y) alone for direct foreground screen clicks. Works across Windows and macOS.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          elementToken: z.string().min(1).max(128).optional(),
          pid: z.number().int().positive().optional(),
          windowId: z.number().int().optional(),
          targetKind: z.enum(["window", "desktop"]).optional(),
          x: z.number().optional(),
          y: z.number().optional(),
          coordinateSpace: z.enum(["desktop", "image"]).optional(),
          action: z.enum(["click", "double_click", "right_click"]).optional(),
          button: z.enum(["left", "right", "middle"]).optional(),
          double: z.boolean().optional(),
          deliveryMode: z.enum(["background", "foreground"]).optional(),
          engine: z.enum(["auto", "background", "legacy"]).optional(),
          session: z.string().min(1).max(64).optional()
        })
      },
      writeAnnotations
    ),
    async ({
      deviceId,
      elementToken,
      pid,
      windowId,
      targetKind,
      x,
      y,
      coordinateSpace,
      action,
      button,
      double,
      deliveryMode,
      engine,
      session
    }) => {
      const wantsBackground =
        engine !== "legacy" &&
        (Boolean(elementToken) ||
          pid !== undefined ||
          windowId !== undefined ||
          targetKind !== undefined ||
          deliveryMode !== undefined ||
          action !== undefined ||
          engine === "background");

      if (wantsBackground) {
        if (!elementToken && (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y))) {
          throw new Error("Provide either elementToken or finite x and y coordinates.");
        }
        if ((action === "double_click" || action === "right_click") && pid === undefined) {
          throw new Error(`${action} requires pid (targetKind='desktop' is only supported with action='click').`);
        }
        if (targetKind !== "desktop" && pid === undefined) {
          throw new Error("Provide pid (with optional windowId) or set targetKind='desktop'.");
        }
        const res = (await hub.request(
          deviceId,
          "desktop.click",
          {
            elementToken,
            pid,
            windowId,
            targetKind,
            x,
            y,
            coordinateSpace,
            action,
            button,
            double,
            deliveryMode,
            engine,
            session
          },
          45_000
        )) as CuaToolCallResult;
        if (res && typeof res === "object" && "images" in res) {
          return formatDesktopEngineResult(res);
        }
        return textResult(res);
      }

      if (x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
        throw new Error("Foreground desktop_click requires finite x and y coordinates.");
      }

      return textResult(
        await hub.request(deviceId, "desktop.click", { x, y, coordinateSpace, button, double, engine })
      );
    }
  );

  server.registerTool(
    "desktop_mouse_move",
    securedToolConfig(
      {
        title: "Move mouse to desktop or window coordinates",
        description:
          "Move mouse cursor to (x, y). Pass pid/windowId for background-first agent cursor movement without stealing user focus, or (x, y) alone for foreground screen coordinates.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          x: z.number(),
          y: z.number(),
          coordinateSpace: z.enum(["desktop", "image"]).optional(),
          pid: z.number().int().positive().optional(),
          windowId: z.number().int().optional(),
          deliveryMode: z.enum(["background", "foreground"]).optional(),
          engine: z.enum(["auto", "background", "legacy"]).optional(),
          session: z.string().min(1).max(64).optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, x, y, coordinateSpace, pid, windowId, deliveryMode, engine, session }) => {
      const res = (await hub.request(
        deviceId,
        "desktop.mouse_move",
        { x, y, coordinateSpace, pid, windowId, deliveryMode, engine, session },
        45_000
      )) as CuaToolCallResult;
      if (res && typeof res === "object" && "images" in res) {
        return formatDesktopEngineResult(res);
      }
      return textResult(res);
    }
  );

  server.registerTool(
    "desktop_get_cursor_position",
    securedToolConfig(
      {
        title: "Get current desktop cursor position",
        description:
          "Retrieve current screen coordinates (x, y) of the mouse cursor on the target computer.",
        inputSchema: z.object({
          deviceId: z.string().min(1)
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId }) =>
      textResult(
        await hub.request(deviceId, "desktop.get_cursor_position")
      )
  );

  server.registerTool(
    "desktop_type",
    securedToolConfig(
      {
        title: "Type text layout-independently",
        description:
          "Type text using background-first engine when elementToken or pid/windowId is provided (without stealing user focus), or layout-independent foreground Unicode input when no target is given. Works on Windows and macOS.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          text: z.string(),
          delayMs: z.number().int().min(0).max(2000).optional(),
          elementToken: z.string().min(1).max(128).optional(),
          pid: z.number().int().positive().optional(),
          windowId: z.number().int().optional(),
          deliveryMode: z.enum(["background", "foreground"]).optional(),
          engine: z.enum(["auto", "background", "legacy"]).optional(),
          session: z.string().min(1).max(64).optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, text, delayMs, elementToken, pid, windowId, deliveryMode, engine, session }) => {
      const res = (await hub.request(
        deviceId,
        "desktop.type",
        { text, delayMs, elementToken, pid, windowId, deliveryMode, engine, session },
        45_000
      )) as CuaToolCallResult;
      if (res && typeof res === "object" && "images" in res) {
        return formatDesktopEngineResult(res);
      }
      return textResult(res);
    }
  );

  server.registerTool(
    "desktop_key_press",
    securedToolConfig(
      {
        title: "Press key or hotkey combination",
        description:
          "Press a keyboard key or hotkey with modifiers (e.g. key='enter', 'tab', 'escape', or key='c' with modifiers=['ctrl']). Pass elementToken or pid/windowId for background-first delivery without stealing focus; omit them for foreground delivery.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          key: z.string().min(1),
          modifiers: z.array(z.enum(["ctrl", "alt", "shift", "cmd", "meta"])).optional(),
          elementToken: z.string().min(1).max(128).optional(),
          pid: z.number().int().positive().optional(),
          windowId: z.number().int().optional(),
          deliveryMode: z.enum(["background", "foreground"]).optional(),
          engine: z.enum(["auto", "background", "legacy"]).optional(),
          session: z.string().min(1).max(64).optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, key, modifiers, elementToken, pid, windowId, deliveryMode, engine, session }) => {
      const res = (await hub.request(
        deviceId,
        "desktop.key_press",
        { key, modifiers, elementToken, pid, windowId, deliveryMode, engine, session },
        45_000
      )) as CuaToolCallResult;
      if (res && typeof res === "object" && "images" in res) {
        return formatDesktopEngineResult(res);
      }
      return textResult(res);
    }
  );

  server.registerTool(
    "desktop_list_windows",
    securedToolConfig(
      {
        title: "List desktop application windows",
        description:
          "List top-level application windows (including minimized, hidden, and other-Space windows when the background engine is available) with title, processName, pid, windowId/id, and bounds. Automatically falls back to the legacy foreground helper when needed.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          filter: z.string().optional(),
          app: z.string().min(1).max(200).optional(),
          pid: z.number().int().positive().optional(),
          onScreenOnly: z.boolean().optional(),
          includeApps: z.boolean().optional(),
          engine: z.enum(["auto", "background", "legacy"]).optional(),
          session: z.string().min(1).max(64).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, filter, app, pid, onScreenOnly, includeApps, engine, session }) =>
      textResult(
        await hub.request(
          deviceId,
          "desktop.list_windows",
          { filter, app, pid, onScreenOnly, includeApps, engine, session },
          45_000
        )
      )
  );

  server.registerTool(
    "desktop_focus_window",
    securedToolConfig(
      {
        title: "Bring application window to foreground",
        description:
          "Activate and focus a window by its window ID/HWND, title substring, or process name so subsequent mouse and keyboard inputs target the correct application.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          id: z.union([z.number(), z.string()]).optional(),
          title: z.string().optional(),
          processName: z.string().optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, id, title, processName }) =>
      textResult(
        await hub.request(deviceId, "desktop.focus_window", { id, title, processName })
      )
  );

  server.registerTool(
    "desktop_status",
    securedToolConfig(
      {
        title: "Check Nomsod background desktop engine status",
        description:
          "Check whether Nomsod's background desktop automation engine is installed, connected, and authorized (accessibility & screen recording permissions) on the target computer. Optionally include healthReport diagnostics or all supported low-level action names.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          includeHealthReport: z.boolean().optional(),
          includeActions: z.boolean().optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, includeHealthReport, includeActions }) =>
      textResult(
        await hub.request(
          deviceId,
          "desktop.status",
          { includeHealthReport, includeActions },
          45_000
        )
      )
  );

  server.registerTool(
    "desktop_inspect_window",
    securedToolConfig(
      {
        title: "Inspect window accessibility tree and screenshot",
        description:
          "Capture a background window snapshot containing its accessibility tree (with fresh element_token identifiers) and optional screenshot without bringing the window to the front. Pass includeScreenshot=false for fast tree-only refreshes, or annotate=true to draw numbered Set-of-Mark bounding boxes on interactive UI elements.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          pid: z.number().int().positive(),
          windowId: z.number().int(),
          includeScreenshot: z.boolean().optional(),
          includeAccessibilityTree: z.boolean().optional(),
          annotate: z.boolean().optional(),
          treeFormat: z.string().min(1).max(40).optional(),
          query: z.string().min(1).max(200).optional(),
          since: z.string().min(1).max(64).nullable().optional(),
          maxElements: z.number().int().min(1).max(2000).optional(),
          maxDepth: z.number().int().min(1).max(50).optional(),
          maxImageDimension: z.number().int().min(64).max(4096).optional(),
          session: z.string().min(1).max(64).optional(),
          ...previewLinkInputFields
        })
      },
      readOnlyAnnotations
    ),
    async ({
      deviceId,
      pid,
      windowId,
      includeScreenshot,
      includeAccessibilityTree,
      annotate,
      treeFormat,
      query,
      since,
      maxElements,
      maxDepth,
      maxImageDimension,
      session,
      previewTtlSeconds,
      oneTimeView,
      previewMaxViews
    }) => {
      if (includeScreenshot === false && includeAccessibilityTree === false) {
        throw new Error("includeScreenshot and includeAccessibilityTree cannot both be false.");
      }
      const res = (await hub.request(
        deviceId,
        "desktop.inspect_window",
        {
          pid,
          windowId,
          includeScreenshot,
          includeAccessibilityTree,
          annotate,
          treeFormat,
          query,
          since,
          maxElements,
          maxDepth,
          maxImageDimension,
          session
        },
        45_000
      )) as CuaToolCallResult;
      return formatDesktopEngineResult(
        res,
        { previewTtlSeconds, oneTimeView, previewMaxViews },
        `desktop-window-${pid}-${windowId}.png`
      );
    }
  );

  server.registerTool(
    "desktop_verify_window",
    securedToolConfig(
      {
        title: "Verify window UI predicates",
        description:
          "Deterministically verify 1 to 8 bounded accessibility/window predicates (logical AND) against a target window without changing UI state. Each item in `expect` is e.g. { element: { selector: { role, label_contains }, exists: true } } or { window: { exists: true } }.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          pid: z.number().int().positive(),
          windowId: z.number().int(),
          expect: z.array(z.record(z.string(), z.unknown())).min(1).max(8),
          includeScreenshot: z.boolean().optional(),
          stableSamples: z.number().int().min(1).max(5).optional(),
          timeoutMs: z.number().int().min(0).max(10_000).optional(),
          session: z.string().min(1).max(64).optional(),
          ...previewLinkInputFields
        })
      },
      readOnlyAnnotations
    ),
    async ({
      deviceId,
      pid,
      windowId,
      expect: expectList,
      includeScreenshot,
      stableSamples,
      timeoutMs,
      session,
      previewTtlSeconds,
      oneTimeView,
      previewMaxViews
    }) => {
      const res = (await hub.request(
        deviceId,
        "desktop.verify_window",
        { pid, windowId, expect: expectList, includeScreenshot, stableSamples, timeoutMs, session },
        35_000
      )) as CuaToolCallResult;
      return formatDesktopEngineResult(
        res,
        { previewTtlSeconds, oneTimeView, previewMaxViews },
        `desktop-verify-${pid}-${windowId}.png`
      );
    }
  );

  server.registerTool(
    "desktop_set_value",
    securedToolConfig(
      {
        title: "Set UI element value in background",
        description:
          "Write a value directly into a control identified by elementToken (from desktop_inspect_window) using OS accessibility APIs in the background, without moving the pointer or disturbing the keyboard layout.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          pid: z.number().int().positive(),
          elementToken: z.string().min(1).max(128),
          value: z.string(),
          windowId: z.number().int().optional(),
          deliveryMode: z.enum(["background", "foreground"]).optional(),
          session: z.string().min(1).max(64).optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, pid, windowId, elementToken, value, deliveryMode, session }) => {
      const res = (await hub.request(
        deviceId,
        "desktop.set_value",
        { pid, windowId, elementToken, value, deliveryMode, session },
        45_000
      )) as CuaToolCallResult;
      return formatDesktopEngineResult(res);
    }
  );

  server.registerTool(
    "desktop_invoke_menu",
    securedToolConfig(
      {
        title: "Invoke native application menu item",
        description:
          "Resolve and trigger an exact native application menu path (e.g. [\"File\", \"New Card\"]) through accessibility APIs in the background.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          pid: z.number().int().positive(),
          windowId: z.number().int().positive(),
          path: z.array(z.string().min(1).max(200)).min(1).max(16),
          deliveryMode: z.enum(["background", "foreground"]).optional(),
          session: z.string().min(1).max(64).optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, pid, windowId, path, deliveryMode, session }) => {
      const res = (await hub.request(
        deviceId,
        "desktop.invoke_menu",
        { pid, windowId, path, deliveryMode, session },
        45_000
      )) as CuaToolCallResult;
      return formatDesktopEngineResult(res);
    }
  );

  server.registerTool(
    "desktop_run_steps",
    securedToolConfig(
      {
        title: "Run batched background desktop steps",
        description:
          "Execute 1 to 64 ordered background desktop actions in a single call, stopping at the first failure. Supports role/name targeting without a prior read, optional wait_for/expect checks, and an end-of-batch observe snapshot (e.g. {} for diff since latest).",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          steps: z.array(z.record(z.string(), z.unknown())).min(1).max(64),
          app: z.string().min(1).max(200).optional(),
          window: z.string().min(1).max(200).optional(),
          pid: z.number().int().positive().optional(),
          windowId: z.number().int().optional(),
          deliveryMode: z.enum(["background", "foreground"]).optional(),
          foregroundFallback: z.boolean().optional(),
          delayMs: z.number().int().min(0).max(2000).optional(),
          observe: z.record(z.string(), z.unknown()).optional(),
          session: z.string().min(1).max(64).optional(),
          timeoutMs: z.number().int().min(1000).max(240_000).optional(),
          ...previewLinkInputFields
        })
      },
      destructiveAnnotations
    ),
    async ({
      deviceId,
      steps,
      app,
      window,
      pid,
      windowId,
      deliveryMode,
      foregroundFallback,
      delayMs,
      observe,
      session,
      timeoutMs,
      previewTtlSeconds,
      oneTimeView,
      previewMaxViews
    }) => {
      const rpcTimeout = Math.min((timeoutMs ?? 150_000) + 15_000, 260_000);
      const res = (await hub.request(
        deviceId,
        "desktop.run_steps",
        {
          steps,
          app,
          window,
          pid,
          windowId,
          deliveryMode,
          foregroundFallback,
          delayMs,
          observe,
          session,
          timeoutMs
        },
        rpcTimeout
      )) as CuaToolCallResult;
      return formatDesktopEngineResult(
        res,
        { previewTtlSeconds, oneTimeView, previewMaxViews },
        "desktop-steps-observe.png"
      );
    }
  );

  server.registerTool(
    "desktop_run_script",
    securedToolConfig(
      {
        title: "Run sandboxed desktop automation script",
        description:
          "Run an async JavaScript body inside an isolated QuickJS sandbox (no filesystem, network, process, timers, or env; drives UI via the built-in `cua` API) for loops, conditions, and checks between background desktop actions in one call. Max 64 KiB script, 120s timeout, 500 calls.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          script: z.string().min(1).max(65_536),
          timeoutMs: z.number().int().min(1000).max(120_000).optional(),
          maxCalls: z.number().int().min(1).max(500).optional(),
          session: z.string().min(1).max(64).optional(),
          ...previewLinkInputFields
        })
      },
      destructiveAnnotations
    ),
    async ({
      deviceId,
      script,
      timeoutMs,
      maxCalls,
      session,
      previewTtlSeconds,
      oneTimeView,
      previewMaxViews
    }) => {
      if (Buffer.byteLength(script, "utf8") > 65_536) {
        throw new Error("script exceeds the 65536-byte QuickJS limit.");
      }
      const rpcTimeout = Math.min((timeoutMs ?? 30_000) + 45_000, 195_000);
      const res = (await hub.request(
        deviceId,
        "desktop.run_script",
        { script, timeoutMs, maxCalls, session },
        rpcTimeout
      )) as CuaToolCallResult;
      return formatDesktopEngineResult(
        res,
        { previewTtlSeconds, oneTimeView, previewMaxViews },
        "desktop-script.png"
      );
    }
  );

  server.registerTool(
    "desktop_action",
    securedToolConfig(
      {
        title: "Run any low-level background desktop action",
        description:
          "Direct passthrough to any action supported by Nomsod's native background desktop engine (e.g. launch_app, kill_app, bring_to_front, set_window_frame, type_text, press_key, hotkey, scroll, drag, clipboard_read, clipboard_write, agent_display, start_recording, get_guide). Use desktop_status with includeActions=true to discover all available actions.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          action: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
          arguments: z.record(z.string(), z.unknown()).optional(),
          timeoutMs: z.number().int().min(1000).max(240_000).optional(),
          ...previewLinkInputFields
        })
      },
      destructiveAnnotations
    ),
    async ({
      deviceId,
      action,
      arguments: args,
      timeoutMs,
      previewTtlSeconds,
      oneTimeView,
      previewMaxViews
    }) => {
      const rpcTimeout = Math.min((timeoutMs ?? 60_000) + 15_000, 260_000);
      const res = (await hub.request(
        deviceId,
        "desktop.action",
        { action, arguments: args, timeoutMs },
        rpcTimeout
      )) as CuaToolCallResult;
      return formatDesktopEngineResult(
        res,
        { previewTtlSeconds, oneTimeView, previewMaxViews },
        `desktop-${action}.png`
      );
    }
  );
}
