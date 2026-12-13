import { z } from "zod";
import { previewLinkInputFields, textResult, type ToolRegistrationContext } from "../tool-security.js";

const semanticTargetSchema = z.object({
  selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
  text: z.string().min(1).max(500).optional().describe("Visible text content to match (max 500 chars)."),
  role: z.string().min(1).max(64).optional().describe("ARIA role to match (e.g. 'button', 'textbox', 'link')."),
  label: z.string().min(1).max(500).optional().describe("Accessible label or aria-label to match (max 500 chars)."),
  placeholder: z.string().min(1).max(500).optional().describe("Input placeholder text to match (max 500 chars)."),
  exact: z.boolean().optional().describe("If true, require exact text/label match instead of substring."),
  index: z.number().int().min(0).max(500).optional().describe("Zero-based match index when multiple elements match (0-500).")
});

const frameTargetSchema = z.union([z.string().min(1).max(500), z.number().int().min(0).max(100)]);

const browserStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("navigate").describe("Navigate the active tab to a URL."),
    url: z.string().min(1).max(8192).describe("Destination URL (max 8192 chars)."),
    timeoutMs: z.number().int().min(100).max(300_000).optional().describe("Navigation timeout in ms (100-300000).")
  }),
  z.object({
    action: z.literal("click").describe("Click an element or viewport coordinate."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher (text/role/label/placeholder)."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
    x: z.number().optional().describe("Optional viewport X coordinate in CSS pixels."),
    y: z.number().optional().describe("Optional viewport Y coordinate in CSS pixels."),
    button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button ('left', 'right', or 'middle')."),
    clickCount: z.number().int().min(1).max(3).optional().describe("Click count (1-3, default 1)."),
    synthetic: z.boolean().optional().describe("If true, dispatch DOM click() instead of trusted CDP pointer input."),
    timeoutMs: z.number().int().min(100).max(300_000).optional().describe("Element wait timeout in ms (100-300000).")
  }),
  z.object({
    action: z.literal("clickAt").describe("Click explicit viewport coordinates."),
    x: z.number().describe("Viewport X coordinate in CSS pixels."),
    y: z.number().describe("Viewport Y coordinate in CSS pixels."),
    button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button ('left', 'right', or 'middle')."),
    clickCount: z.number().int().min(1).max(3).optional().describe("Click count (1-3, default 1).")
  }),
  z.object({
    action: z.literal("type").describe("Type text into an input or contenteditable element."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher."),
    frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index."),
    text: z.string().max(100_000).describe("Text to enter (max 100000 chars)."),
    clearFirst: z.boolean().optional().describe("If true, clear existing field value before typing."),
    pressEnter: z.boolean().optional().describe("If true, press Enter after typing."),
    inputMode: z.enum(["auto", "insertText", "dom"]).optional().describe("Typing strategy ('auto', 'insertText', or 'dom').")
  }),
  z.object({
    action: z.literal("keypress").describe("Send a keyboard key or shortcut."),
    key: z.string().min(1).describe("Key name (e.g. 'Enter', 'Escape', 'Tab', 'a')."),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).optional().describe("Optional modifier keys held during keypress.")
  }),
  z.object({
    action: z.literal("hover").describe("Move the pointer over an element."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher.")
  }),
  z.object({
    action: z.literal("scroll").describe("Scroll the page or a scrollable container."),
    selector: z.string().min(1).optional().describe("Optional container CSS selector or @eN ref."),
    target: semanticTargetSchema.optional().describe("Optional semantic target matcher for scroll container."),
    direction: z.enum(["up", "down", "left", "right"]).optional().describe("Scroll direction ('up', 'down', 'left', or 'right')."),
    amount: z.number().int().min(10).max(10_000).optional().describe("Scroll distance in pixels (10-10000)."),
    deltaX: z.number().optional().describe("Explicit horizontal scroll delta in pixels."),
    deltaY: z.number().optional().describe("Explicit vertical scroll delta in pixels.")
  }),
  z.object({
    action: z.literal("select").describe("Select an option in a <select> element."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher."),
    value: z.string().optional().describe("Option value attribute to select."),
    label: z.string().optional().describe("Visible option label text to select.")
  }),
  z.object({
    action: z.literal("wait").describe("Wait for a selector, text, URL, network idle, or sleep duration."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN ref to wait for."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher to wait for."),
    text: z.string().min(1).max(500).optional().describe("Visible text substring to wait to appear (max 500 chars)."),
    textGone: z.string().min(1).max(500).optional().describe("Visible text substring to wait to disappear (max 500 chars)."),
    urlContains: z.string().min(1).max(1024).optional().describe("URL substring to wait for (max 1024 chars)."),
    hidden: z.boolean().optional().describe("If true, wait until the target element is hidden or detached."),
    visible: z.boolean().optional().describe("If true, require the target element to be visible."),
    networkIdleMs: z.number().int().min(100).max(15_000).optional().describe("Wait until network is idle for this duration in ms (100-15000)."),
    timeoutMs: z.number().int().min(200).max(30_000).optional().describe("Condition wait timeout in ms (200-30000)."),
    sleepMs: z.number().int().min(10).max(15_000).optional().describe("Fixed sleep duration in ms (10-15000).")
  }),
  z.object({
    action: z.literal("upload").describe("Attach local files to a file input or chooser."),
    selector: z.string().min(1).optional().describe("CSS selector or @eN ref for <input type=file>."),
    target: semanticTargetSchema.optional().describe("Semantic target matcher for <input type=file>."),
    triggerSelector: z.string().min(1).optional().describe("CSS selector or @eN ref of button that opens a file chooser."),
    triggerTarget: semanticTargetSchema.optional().describe("Semantic target matcher of button that opens a file chooser."),
    files: z.array(z.string().min(1).max(4096)).min(1).max(20).describe("1-20 absolute local file paths on the target computer."),
    timeoutMs: z.number().int().min(500).max(30_000).optional().describe("File chooser wait timeout in ms (500-30000).")
  })
]);

export function registerBrowserTools(ctx: ToolRegistrationContext): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations,
    tryCreatePreviewLink
  } = ctx;

  server.registerTool(
    "browser_connect",
    securedToolConfig(
      {
        title: "Attach to an already open Chrome",
        description: "Attach to an explicitly enabled local Chrome CDP port. Reuse the existing logged-in browser session without reading/exporting cookies, tokens or passwords.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          port: z.number().int().min(1024).max(65535).describe("Local Chrome CDP debugging port (1024-65535, e.g. 9222)."),
          urlContains: z.string().max(1024).optional().describe("Optional URL substring to auto-select a matching open tab.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.connect", params))
  );

  server.registerTool(
    "browser_list_tabs",
    securedToolConfig(
      {
        title: "List Chrome tabs",
        description: "List tabs in the attached or Nomsod-launched Chrome browser; URL query parameters are redacted.",
        inputSchema: z.object({ deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers.") })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.tabs", params))
  );

  server.registerTool(
    "browser_select_tab",
    securedToolConfig(
      {
        title: "Select Chrome tab",
        description: "Select an existing Chrome tab by target ID returned by browser_list_tabs.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          targetId: z.string().min(1).describe("Chrome tab targetId returned by browser_list_tabs.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.select_tab", params))
  );

  server.registerTool(
    "browser_new_tab",
    securedToolConfig(
      {
        title: "Open a new Chrome tab",
        description:
          "Open a new tab via CDP Target.createTarget (works on Chrome 136+ and headless without overwriting existing user tabs), optionally navigating to a URL and selecting it.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          url: z.string().min(1).max(8192).optional().describe("Optional initial URL to load in the new tab (max 8192 chars)."),
          select: z.boolean().optional().describe("If true, switch active focus to the newly created tab."),
          timeoutMs: z.number().int().min(100).max(300_000).optional().describe("Page load timeout in milliseconds (100-300000, default 30000).")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, url, select, timeoutMs }) => {
      const effectiveTimeout = timeoutMs ?? 30_000;
      return textResult(
        await hub.request(
          deviceId,
          "browser.new_tab",
          { url, select, timeoutMs: effectiveTimeout },
          Math.min(315_000, Math.max(45_000, effectiveTimeout + 15_000))
        )
      );
    }
  );

  server.registerTool(
    "browser_hover",
    securedToolConfig(
      {
        title: "Hover browser element",
        description: "Move the browser pointer over a CSS selector, @eN snapshot ref, or semantic target (text/role/label/placeholder) to test tooltips and hover behavior.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref to hover."),
          target: semanticTargetSchema.optional().describe("Semantic target matcher (text/role/label/placeholder).")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.hover", params))
  );

  server.registerTool(
    "browser_keypress",
    securedToolConfig(
      {
        title: "Send browser key",
        description: "Send a key or key combination to the active browser tab for interaction testing.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          key: z.string().min(1).describe("Key name to press (e.g. 'Enter', 'Escape', 'Tab', 'ArrowDown')."),
          modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).optional().describe("Optional modifier keys held during the keypress.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.keypress", params))
  );

  server.registerTool(
    "browser_resize",
    securedToolConfig(
      {
        title: "Resize browser viewport",
        description: "Emulate desktop, tablet or mobile viewport; does not edit page data.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          width: z.number().int().min(240).max(3840).describe("Viewport width in CSS pixels (240-3840)."),
          height: z.number().int().min(240).max(2160).describe("Viewport height in CSS pixels (240-2160)."),
          mobile: z.boolean().optional().describe("If true, enable mobile viewport and touch emulation."),
          deviceScaleFactor: z.number().min(0.5).max(4).optional().describe("Device pixel ratio / scale factor (0.5-4).")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.resize", params))
  );

  server.registerTool(
    "browser_wait",
    securedToolConfig(
      {
        title: "Wait for browser condition",
        description: "Wait for a CSS selector, @eN ref, semantic target, visible text, text disappearance, URL substring, or network idle.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref to wait for."),
          target: semanticTargetSchema.optional().describe("Semantic target matcher to wait for."),
          text: z.string().min(1).max(500).optional().describe("Visible text substring to wait to appear (max 500 chars)."),
          textGone: z.string().min(1).max(500).optional().describe("Visible text substring to wait to disappear (max 500 chars)."),
          urlContains: z.string().min(1).max(1024).optional().describe("URL substring to wait for (max 1024 chars)."),
          hidden: z.boolean().optional().describe("If true, wait until the target element is hidden or detached."),
          visible: z.boolean().optional().describe("If true, require the target element to be visible."),
          networkIdleMs: z.number().int().min(100).max(15_000).optional().describe("Wait for network idle lasting this many ms (100-15000)."),
          timeoutMs: z.number().int().min(200).max(30000).optional().describe("Wait timeout in milliseconds (200-30000, default 10000).")
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(
        await hub.request(
          deviceId,
          "browser.wait",
          params,
          Math.min(300_000, Math.max(30_000, (params.timeoutMs ?? 10_000) + 15_000))
        )
      )
  );

  server.registerTool(
    "browser_console",
    securedToolConfig(
      {
        title: "Read browser console diagnostics",
        description: "Read bounded console errors and messages from the selected tab. Avoid exposing secrets in logs.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          errorsOnly: z.boolean().optional().describe("If true, return only console error entries."),
          limit: z.number().int().min(1).max(200).optional().describe("Maximum console entries to return (1-200).")
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.console", params))
  );

  server.registerTool(
    "browser_network",
    securedToolConfig(
      {
        title: "Inspect browser network diagnostics",
        description: "Read request URL paths, status codes and failures; optionally include bounded, redacted text/JSON response bodies via includeBodies=true.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          failuresOnly: z.boolean().optional().describe("If true, return only failed or >=400 HTTP requests."),
          limit: z.number().int().min(1).max(200).optional().describe("Maximum network entries to return (1-200)."),
          includeBodies: z.boolean().optional().describe("If true, attach bounded redacted text/JSON response bodies."),
          maxBodyBytes: z.number().int().min(256).max(16384).optional().describe("Maximum response body bytes per entry (256-16384).")
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.network", params))
  );

  server.registerTool(
    "browser_audit",
    securedToolConfig(
      {
        title: "Run read-only browser QA audit",
        description: "Check viewport overflow, missing element labels, missing alt text and navigation timing without modifying user data.",
        inputSchema: z.object({ deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers.") })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.audit", params))
  );

  server.registerTool(
    "browser_navigate",
    securedToolConfig(
      {
        title: "Navigate browser to URL",
        description:
          "Navigate the browser page to a specified URL with optional timeout. Automatically launches an isolated headless browser session if not already running.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          url: z.string().min(1).max(8192).describe("Destination HTTP/HTTPS URL to navigate to (max 8192 chars)."),
          timeoutMs: z.number().int().min(100).max(300_000).optional().describe("Navigation timeout in milliseconds (100-300000, default 30000).")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, url, timeoutMs }) => {
      const effectiveTimeout = timeoutMs ?? 30_000;
      return textResult(
        await hub.request(
          deviceId,
          "browser.navigate",
          {
            url,
            timeoutMs: effectiveTimeout
          },
          Math.min(315_000, Math.max(45_000, effectiveTimeout + 15_000))
        )
      );
    }
  );

  server.registerTool(
    "browser_click",
    securedToolConfig(
      {
        title: "Click browser element",
        description: "Dispatch a real trusted CDP mouse click on a CSS selector, @eN ref, semantic target (text/role/label/placeholder), or viewport coordinates (x, y).",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref to click."),
          target: semanticTargetSchema.optional().describe("Semantic target matcher (text/role/label/placeholder)."),
          frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
          x: z.number().optional().describe("Optional viewport X coordinate in CSS pixels."),
          y: z.number().optional().describe("Optional viewport Y coordinate in CSS pixels."),
          button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button ('left', 'right', or 'middle'; default 'left')."),
          clickCount: z.number().int().min(1).max(3).optional().describe("Number of clicks (1-3, default 1; use 2 for double-click)."),
          synthetic: z.boolean().optional().describe("If true, dispatch DOM element.click() instead of trusted CDP pointer events."),
          timeoutMs: z.number().int().min(100).max(300_000).optional().describe("Element wait timeout in milliseconds (100-300000, default 10000).")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(
        await hub.request(
          deviceId,
          "browser.click",
          params,
          Math.min(315_000, Math.max(30_000, (params.timeoutMs ?? 10_000) + 15_000))
        )
      )
  );

  server.registerTool(
    "browser_type",
    securedToolConfig(
      {
        title: "Type text into browser element",
        description:
          "Type text into an input, textarea, or contenteditable element matching a CSS selector, @eN ref, or semantic target, with optional clearing, pressEnter, and CDP Input.insertText mode.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          selector: z.string().min(1).optional().describe("CSS selector or @eN snapshot ref for the input element."),
          target: semanticTargetSchema.optional().describe("Semantic target matcher (text/role/label/placeholder)."),
          frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
          text: z.string().max(100_000).describe("Text to type into the element (max 100000 chars)."),
          clearFirst: z.boolean().optional().describe("If true, clear existing text before typing (default true)."),
          pressEnter: z.boolean().optional().describe("If true, send an Enter key after typing."),
          inputMode: z.enum(["auto", "insertText", "dom"]).optional().describe("Typing strategy: 'auto' (default), 'insertText' (CDP), or 'dom'.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, selector, target, frame, text, clearFirst, pressEnter, inputMode }) =>
      textResult(
        await hub.request(deviceId, "browser.type", {
          selector,
          target,
          frame,
          text,
          clearFirst: clearFirst ?? true,
          pressEnter,
          inputMode
        })
      )
  );

  server.registerTool(
    "browser_snapshot",
    securedToolConfig(
      {
        title: "Get browser page snapshot",
        description:
          "Retrieve page title, URL, and compact/interactive/full DOM snapshot (with @eN refs, optional query filter, and [new] delta diffing). Console logs are omitted by default unless includeConsole=true.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          maxDepth: z.number().int().min(1).max(10).optional().describe("Maximum DOM traversal depth (1-10)."),
          selector: z.string().min(1).optional().describe("Optional root CSS selector to scope the snapshot."),
          frame: frameTargetSchema.optional().describe("Target iframe selector/URL substring or zero-based index (0-100)."),
          textOnly: z.boolean().optional().describe("If true, return extracted text content without element refs."),
          maxChars: z.number().int().min(200).max(100000).optional().describe("Maximum snapshot characters to return (200-100000)."),
          mode: z.enum(["compact", "interactive", "full"]).optional().describe("Snapshot density mode ('compact', 'interactive', or 'full')."),
          diff: z.boolean().optional().describe("If true, mark changes since the previous snapshot with [new] markers."),
          query: z.string().min(1).max(500).optional().describe("Optional case-insensitive filter query across snapshot lines (max 500 chars)."),
          includeConsole: z.boolean().optional().describe("If true, include recent console entries in the response (default false).")
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(
        await hub.request(deviceId, "browser.snapshot", params)
      )
  );

  server.registerTool(
    "browser_screenshot",
    securedToolConfig(
      {
        title: "Take browser web page screenshot",
        description:
          "Take a screenshot of the current browser web page (viewport or full-page) and return standard MCP image content.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          fullPage: z.boolean().optional().describe("If true, capture the entire scrollable page instead of the viewport (default false)."),
          ...previewLinkInputFields
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, fullPage, previewTtlSeconds, oneTimeView, previewMaxViews }) => {
      const res = (await hub.request(deviceId, "browser.screenshot", {
        fullPage: fullPage ?? false
      })) as {
        base64: string;
        mimeType?: string;
        bytes?: number;
        width?: number;
        height?: number;
      };
      const mimeType = res.mimeType || "image/png";
      const preview = await tryCreatePreviewLink(
        res.base64,
        mimeType,
        "browser-screenshot.png",
        { previewTtlSeconds, oneTimeView, previewMaxViews }
      );
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify(
              {
                fullPage: fullPage ?? false,
                bytes: res.bytes,
                width: res.width,
                height: res.height,
                ...preview
              },
              null,
              2
            )
          },
          {
            type: "image" as const,
            data: res.base64,
            mimeType
          }
        ]
      };
    }
  );

  server.registerTool(
    "browser_close",
    securedToolConfig(
      {
        title: "Close browser session",
        description:
          "Close the headless browser session and release associated process and memory resources on the target device.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId }) =>
      textResult(
        await hub.request(deviceId, "browser.close")
      )
  );

  server.registerTool(
    "browser_dialog",
    securedToolConfig(
      {
        title: "Inspect or resolve browser JavaScript dialog",
        description:
          "Inspect, accept, or dismiss an active JavaScript alert, confirm, prompt, or beforeunload dialog in the current browser tab.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          action: z.enum(["inspect", "accept", "dismiss"]).describe("Dialog operation: 'inspect', 'accept', or 'dismiss'."),
          promptText: z.string().max(10_000).optional().describe("Optional text input when accepting a window.prompt() dialog (max 10000 chars).")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, action, promptText }) =>
      textResult(
        await hub.request(deviceId, "browser.dialog", { action, promptText })
      )
  );

  server.registerTool(
    "browser_upload_files",
    securedToolConfig(
      {
        title: "Attach local files to a browser file input",
        description:
          "Assign one or more absolute local regular files to an <input type=file> (by selector/target) or atomically intercept a file chooser opened by clicking triggerSelector/triggerTarget via CDP, without returning local paths.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          selector: z.string().min(1).optional().describe("CSS selector or @eN ref for the <input type=file> element."),
          target: semanticTargetSchema.optional().describe("Semantic target matcher for the <input type=file> element."),
          triggerSelector: z.string().min(1).optional().describe("CSS selector or @eN ref of the button that triggers a file chooser."),
          triggerTarget: semanticTargetSchema.optional().describe("Semantic target matcher of the button that triggers a file chooser."),
          files: z.array(z.string().min(1).max(4096)).min(1).max(20).describe("1-20 absolute local file paths on the target computer."),
          timeoutMs: z.number().int().min(500).max(30_000).optional().describe("File chooser wait timeout in milliseconds (500-30000).")
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(
        await hub.request(deviceId, "browser.upload_files", params)
      )
  );

  server.registerTool(
    "browser_run_steps",
    securedToolConfig(
      {
        title: "Run batched browser steps in one round-trip",
        description:
          "Execute 1 to 32 ordered browser actions (navigate, click, clickAt, type, keypress, hover, scroll, select, wait, upload) sequentially in a single call, optionally returning a compact, interactive, or diff snapshot at the end.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          steps: z.array(browserStepSchema).min(1).max(32).describe("Ordered list of 1-32 browser actions to execute sequentially."),
          stopOnError: z.boolean().optional().describe("If true, abort remaining steps on the first error (default true)."),
          observe: z.enum(["none", "compact", "interactive", "diff"]).optional().describe("Optional post-batch DOM snapshot mode ('none', 'compact', 'interactive', or 'diff')."),
          observeMaxChars: z.number().int().min(200).max(100_000).optional().describe("Max characters for the trailing observe snapshot (200-100000).")
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(
        await hub.request(deviceId, "browser.run_steps", params, 180_000)
      )
  );

  server.registerTool(
    "browser_profile",
    securedToolConfig(
      {
        title: "Manage named persistent browser profiles",
        description:
          "Open, list, inspect, or delete named persistent Chrome profiles (keeping logins and cookies across sessions without touching the user's personal Chrome).",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          action: z.enum(["open", "list", "status", "delete"]).describe("Persistent profile operation to perform."),
          profile: z.string().min(1).max(48).optional().describe("Named profile slug (1-48 chars; required for open/delete)."),
          headless: z.boolean().optional().describe("If true, launch profile headless; false opens a visible window."),
          browser: z.enum(["chrome", "edge", "chromium", "any"]).optional().describe("Preferred Chromium-family browser binary (default 'any')."),
          url: z.string().min(1).max(8192).optional().describe("Optional initial URL to open after launching the profile.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.profile", params, 45_000))
  );

  server.registerTool(
    "browser_takeover",
    securedToolConfig(
      {
        title: "Human takeover for 2FA, CAPTCHA, or passkey steps",
        description:
          "Switch a managed browser into a visible headed window (preserving session cookies in memory), wait for a completion condition, or finish takeover and optionally return to headless mode.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          action: z.enum(["start", "wait", "finish"]).describe("Takeover lifecycle action: 'start', 'wait', or 'finish'."),
          reason: z.string().max(500).optional().describe("Human-readable prompt explaining what the user needs to complete (max 500 chars)."),
          url: z.string().min(1).max(8192).optional().describe("Optional URL to navigate to when starting takeover."),
          urlContains: z.string().min(1).max(1024).optional().describe("Wait condition: URL must contain this substring."),
          urlNotContains: z.string().min(1).max(1024).optional().describe("Wait condition: URL must no longer contain this substring."),
          selector: z.string().min(1).optional().describe("Wait condition: CSS selector or @eN ref that must appear."),
          target: semanticTargetSchema.optional().describe("Wait condition: semantic target that must appear."),
          text: z.string().min(1).max(500).optional().describe("Wait condition: visible text that must appear (max 500 chars)."),
          textGone: z.string().min(1).max(500).optional().describe("Wait condition: visible text that must disappear (max 500 chars)."),
          timeoutMs: z.number().int().min(0).max(120_000).optional().describe("Maximum time in milliseconds to wait for completion (0-120000)."),
          returnToHeadless: z.boolean().optional().describe("If true when action='finish', switch the browser back to headless mode.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(
        await hub.request(
          deviceId,
          "browser.takeover",
          params,
          Math.min(155_000, Math.max(45_000, (params.timeoutMs ?? 0) + 35_000))
        )
      )
  );

  server.registerTool(
    "browser_record",
    securedToolConfig(
      {
        title: "Record browser workflow as reusable steps or SKILL.md",
        description:
          "Start, stop, inspect, clear, or export a recorded browser workflow as durable browser_run_steps JSON or a sanitized SKILL.md draft (automatically redacting passwords, OTPs, tokens, and local file paths).",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          action: z.enum(["start", "stop", "status", "export", "clear"]).describe("Workflow recorder lifecycle action."),
          format: z.enum(["steps_json", "skill_md"]).optional().describe("Export format when action='export' ('steps_json' or 'skill_md')."),
          skillName: z.string().min(1).max(64).optional().describe("Optional skill slug name when exporting as 'skill_md' (1-64 chars)."),
          redactAllInputs: z.boolean().optional().describe("If true, redact every typed input value instead of only detected secrets.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.record", params))
  );
}
