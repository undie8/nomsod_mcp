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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          elementToken: z.string().min(1).max(128).optional().describe("Accessibility element_token from desktop_inspect_window for background click."),
          pid: z.number().int().positive().optional().describe("Target application process ID for background window click."),
          windowId: z.number().int().optional().describe("Optional window ID/HWND within pid."),
          targetKind: z.enum(["window", "desktop"]).optional().describe("Click target scope: 'window' (default with pid) or 'desktop'."),
          x: z.number().optional().describe("X coordinate in desktop or image pixels."),
          y: z.number().optional().describe("Y coordinate in desktop or image pixels."),
          coordinateSpace: z.enum(["desktop", "image"]).optional().describe("Coordinate space for (x, y): 'desktop' or 'image'."),
          action: z.enum(["click", "double_click", "right_click"]).optional().describe("Background click variant ('click', 'double_click', or 'right_click')."),
          button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button ('left', 'right', or 'middle')."),
          double: z.boolean().optional().describe("If true, perform a double-click in foreground mode."),
          deliveryMode: z.enum(["background", "foreground"]).optional().describe("Input delivery preference ('background' or 'foreground')."),
          engine: z.enum(["auto", "background", "legacy"]).optional().describe("Desktop engine override ('auto', 'background', or 'legacy')."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          x: z.number().describe("Target X coordinate in desktop or image pixels."),
          y: z.number().describe("Target Y coordinate in desktop or image pixels."),
          coordinateSpace: z.enum(["desktop", "image"]).optional().describe("Coordinate space for (x, y): 'desktop' or 'image'."),
          pid: z.number().int().positive().optional().describe("Optional target application process ID for background cursor move."),
          windowId: z.number().int().optional().describe("Optional window ID/HWND within pid."),
          deliveryMode: z.enum(["background", "foreground"]).optional().describe("Input delivery preference ('background' or 'foreground')."),
          engine: z.enum(["auto", "background", "legacy"]).optional().describe("Desktop engine override ('auto', 'background', or 'legacy')."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          text: z.string().describe("Unicode text string to type."),
          delayMs: z.number().int().min(0).max(2000).optional().describe("Per-character typing delay in milliseconds (0-2000)."),
          elementToken: z.string().min(1).max(128).optional().describe("Optional accessibility element_token for background typing."),
          pid: z.number().int().positive().optional().describe("Optional target process ID for background typing."),
          windowId: z.number().int().optional().describe("Optional window ID/HWND within pid."),
          deliveryMode: z.enum(["background", "foreground"]).optional().describe("Input delivery preference ('background' or 'foreground')."),
          engine: z.enum(["auto", "background", "legacy"]).optional().describe("Desktop engine override ('auto', 'background', or 'legacy')."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          key: z.string().min(1).describe("Key name to press (e.g. 'enter', 'tab', 'escape', 'c')."),
          modifiers: z.array(z.enum(["ctrl", "alt", "shift", "cmd", "meta"])).optional().describe("Optional modifier keys held during the key press."),
          elementToken: z.string().min(1).max(128).optional().describe("Optional accessibility element_token for background key delivery."),
          pid: z.number().int().positive().optional().describe("Optional target process ID for background key delivery."),
          windowId: z.number().int().optional().describe("Optional window ID/HWND within pid."),
          deliveryMode: z.enum(["background", "foreground"]).optional().describe("Input delivery preference ('background' or 'foreground')."),
          engine: z.enum(["auto", "background", "legacy"]).optional().describe("Desktop engine override ('auto', 'background', or 'legacy')."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          filter: z.string().optional().describe("Optional case-insensitive substring filter on window title or process."),
          app: z.string().min(1).max(200).optional().describe("Optional application name filter (max 200 chars)."),
          pid: z.number().int().positive().optional().describe("Optional process ID filter."),
          onScreenOnly: z.boolean().optional().describe("If true, exclude minimized or off-screen windows."),
          includeApps: z.boolean().optional().describe("If true, include running application summaries alongside windows."),
          engine: z.enum(["auto", "background", "legacy"]).optional().describe("Desktop engine override ('auto', 'background', or 'legacy')."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          id: z.union([z.number(), z.string()]).optional().describe("Window ID or HWND from desktop_list_windows."),
          title: z.string().optional().describe("Case-insensitive window title substring to match."),
          processName: z.string().optional().describe("Application process name to match.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          includeHealthReport: z.boolean().optional().describe("If true, include detailed engine health diagnostics."),
          includeActions: z.boolean().optional().describe("If true, return the full list of supported low-level desktop_action names.")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          pid: z.number().int().positive().describe("Target application process ID from desktop_list_windows."),
          windowId: z.number().int().describe("Target window ID/HWND from desktop_list_windows."),
          includeScreenshot: z.boolean().optional().describe("If true, attach a window screenshot (set false for tree-only refresh)."),
          includeAccessibilityTree: z.boolean().optional().describe("If true, include accessibility tree with element_token IDs."),
          annotate: z.boolean().optional().describe("If true, overlay numbered Set-of-Mark boxes on interactive elements."),
          treeFormat: z.string().min(1).max(40).optional().describe("Optional tree serialization format (e.g. 'compact', 'json')."),
          query: z.string().min(1).max(200).optional().describe("Optional text filter across accessibility elements (max 200 chars)."),
          since: z.string().min(1).max(64).nullable().optional().describe("Optional prior snapshot revision/token for delta diffing."),
          maxElements: z.number().int().min(1).max(2000).optional().describe("Maximum accessibility elements to return (1-2000)."),
          maxDepth: z.number().int().min(1).max(50).optional().describe("Maximum accessibility tree depth (1-50)."),
          maxImageDimension: z.number().int().min(64).max(4096).optional().describe("Max screenshot edge in pixels (64-4096)."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars)."),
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          pid: z.number().int().positive().describe("Target application process ID from desktop_list_windows."),
          windowId: z.number().int().describe("Target window ID/HWND from desktop_list_windows."),
          expect: z.array(z.record(z.string(), z.unknown())).min(1).max(8).describe("1-8 accessibility/window predicate objects evaluated with logical AND."),
          includeScreenshot: z.boolean().optional().describe("If true, attach a verification screenshot."),
          stableSamples: z.number().int().min(1).max(5).optional().describe("Consecutive passing samples required to confirm stability (1-5)."),
          timeoutMs: z.number().int().min(0).max(10_000).optional().describe("Predicate polling timeout in milliseconds (0-10000)."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars)."),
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          pid: z.number().int().positive().describe("Target application process ID."),
          elementToken: z.string().min(1).max(128).describe("Accessibility element_token from desktop_inspect_window."),
          value: z.string().describe("String value to write directly into the UI control."),
          windowId: z.number().int().optional().describe("Optional window ID/HWND within pid."),
          deliveryMode: z.enum(["background", "foreground"]).optional().describe("Input delivery preference ('background' or 'foreground')."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          pid: z.number().int().positive().describe("Target application process ID."),
          windowId: z.number().int().positive().describe("Target window ID/HWND."),
          path: z.array(z.string().min(1).max(200)).min(1).max(16).describe("Ordered menu path segments (1-16 items, e.g. ['File', 'Save'])."),
          deliveryMode: z.enum(["background", "foreground"]).optional().describe("Input delivery preference ('background' or 'foreground')."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars).")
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          steps: z.array(z.record(z.string(), z.unknown())).min(1).max(64).describe("1-64 ordered desktop action step objects executed sequentially."),
          app: z.string().min(1).max(200).optional().describe("Optional default target application name (max 200 chars)."),
          window: z.string().min(1).max(200).optional().describe("Optional default target window title substring (max 200 chars)."),
          pid: z.number().int().positive().optional().describe("Optional default target process ID."),
          windowId: z.number().int().optional().describe("Optional default target window ID/HWND."),
          deliveryMode: z.enum(["background", "foreground"]).optional().describe("Input delivery preference ('background' or 'foreground')."),
          foregroundFallback: z.boolean().optional().describe("If true, allow falling back to foreground input when background fails."),
          delayMs: z.number().int().min(0).max(2000).optional().describe("Delay between steps in milliseconds (0-2000)."),
          observe: z.record(z.string(), z.unknown()).optional().describe("Optional end-of-batch observation config (e.g. {} for diff snapshot)."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars)."),
          timeoutMs: z.number().int().min(1000).max(240_000).optional().describe("Batch execution timeout in milliseconds (1000-240000, default 150000)."),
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          script: z.string().min(1).max(65_536).describe("Async JavaScript body using the built-in `cua` API (max 64 KiB)."),
          timeoutMs: z.number().int().min(1000).max(120_000).optional().describe("Script execution timeout in milliseconds (1000-120000, default 30000)."),
          maxCalls: z.number().int().min(1).max(500).optional().describe("Maximum `cua` bridge calls allowed during script run (1-500)."),
          session: z.string().min(1).max(64).optional().describe("Optional desktop automation session ID (1-64 chars)."),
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
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          action: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).describe("Low-level engine action name in snake_case (from desktop_status includeActions=true)."),
          arguments: z.record(z.string(), z.unknown()).optional().describe("Action-specific JSON argument object."),
          timeoutMs: z.number().int().min(1000).max(240_000).optional().describe("Action execution timeout in milliseconds (1000-240000, default 60000)."),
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
