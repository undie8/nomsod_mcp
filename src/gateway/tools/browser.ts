import { z } from "zod";
import { previewLinkInputFields, textResult, type ToolRegistrationContext } from "../tool-security.js";

const semanticTargetSchema = z.object({
  selector: z.string().min(1).optional(),
  text: z.string().min(1).max(500).optional(),
  role: z.string().min(1).max(64).optional(),
  label: z.string().min(1).max(500).optional(),
  placeholder: z.string().min(1).max(500).optional(),
  exact: z.boolean().optional(),
  index: z.number().int().min(0).max(500).optional()
});

const frameTargetSchema = z.union([z.string().min(1).max(500), z.number().int().min(0).max(100)]);

const browserStepSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("navigate"),
    url: z.string().min(1).max(8192),
    timeoutMs: z.number().int().min(100).max(300_000).optional()
  }),
  z.object({
    action: z.literal("click"),
    selector: z.string().min(1).optional(),
    target: semanticTargetSchema.optional(),
    frame: frameTargetSchema.optional(),
    x: z.number().optional(),
    y: z.number().optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    clickCount: z.number().int().min(1).max(3).optional(),
    synthetic: z.boolean().optional(),
    timeoutMs: z.number().int().min(100).max(300_000).optional()
  }),
  z.object({
    action: z.literal("clickAt"),
    x: z.number(),
    y: z.number(),
    button: z.enum(["left", "right", "middle"]).optional(),
    clickCount: z.number().int().min(1).max(3).optional()
  }),
  z.object({
    action: z.literal("type"),
    selector: z.string().min(1).optional(),
    target: semanticTargetSchema.optional(),
    frame: frameTargetSchema.optional(),
    text: z.string().max(100_000),
    clearFirst: z.boolean().optional(),
    pressEnter: z.boolean().optional(),
    inputMode: z.enum(["auto", "insertText", "dom"]).optional()
  }),
  z.object({
    action: z.literal("keypress"),
    key: z.string().min(1),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).optional()
  }),
  z.object({
    action: z.literal("hover"),
    selector: z.string().min(1).optional(),
    target: semanticTargetSchema.optional()
  }),
  z.object({
    action: z.literal("scroll"),
    selector: z.string().min(1).optional(),
    target: semanticTargetSchema.optional(),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    amount: z.number().int().min(10).max(10_000).optional(),
    deltaX: z.number().optional(),
    deltaY: z.number().optional()
  }),
  z.object({
    action: z.literal("select"),
    selector: z.string().min(1).optional(),
    target: semanticTargetSchema.optional(),
    value: z.string().optional(),
    label: z.string().optional()
  }),
  z.object({
    action: z.literal("wait"),
    selector: z.string().min(1).optional(),
    target: semanticTargetSchema.optional(),
    text: z.string().min(1).max(500).optional(),
    textGone: z.string().min(1).max(500).optional(),
    urlContains: z.string().min(1).max(1024).optional(),
    hidden: z.boolean().optional(),
    visible: z.boolean().optional(),
    networkIdleMs: z.number().int().min(100).max(15_000).optional(),
    timeoutMs: z.number().int().min(200).max(30_000).optional(),
    sleepMs: z.number().int().min(10).max(15_000).optional()
  }),
  z.object({
    action: z.literal("upload"),
    selector: z.string().min(1).optional(),
    target: semanticTargetSchema.optional(),
    triggerSelector: z.string().min(1).optional(),
    triggerTarget: semanticTargetSchema.optional(),
    files: z.array(z.string().min(1).max(4096)).min(1).max(20),
    timeoutMs: z.number().int().min(500).max(30_000).optional()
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
        inputSchema: z.object({ deviceId: z.string().min(1), port: z.number().int().min(1024).max(65535), urlContains: z.string().max(1024).optional() })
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
        inputSchema: z.object({ deviceId: z.string().min(1) })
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
        inputSchema: z.object({ deviceId: z.string().min(1), targetId: z.string().min(1) })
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
          deviceId: z.string().min(1),
          url: z.string().min(1).max(8192).optional(),
          select: z.boolean().optional(),
          timeoutMs: z.number().int().min(100).max(300_000).optional()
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
          deviceId: z.string().min(1),
          selector: z.string().min(1).optional(),
          target: semanticTargetSchema.optional()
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
        inputSchema: z.object({ deviceId: z.string().min(1), key: z.string().min(1), modifiers: z.array(z.enum(['Alt','Control','Meta','Shift'])).optional() })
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
        inputSchema: z.object({ deviceId: z.string().min(1), width: z.number().int().min(240).max(3840), height: z.number().int().min(240).max(2160), mobile: z.boolean().optional(), deviceScaleFactor: z.number().min(0.5).max(4).optional() })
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
          deviceId: z.string().min(1),
          selector: z.string().min(1).optional(),
          target: semanticTargetSchema.optional(),
          text: z.string().min(1).max(500).optional(),
          textGone: z.string().min(1).max(500).optional(),
          urlContains: z.string().min(1).max(1024).optional(),
          hidden: z.boolean().optional(),
          visible: z.boolean().optional(),
          networkIdleMs: z.number().int().min(100).max(15_000).optional(),
          timeoutMs: z.number().int().min(200).max(30000).optional()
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
        inputSchema: z.object({ deviceId: z.string().min(1), errorsOnly: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() })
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
          deviceId: z.string().min(1),
          failuresOnly: z.boolean().optional(),
          limit: z.number().int().min(1).max(200).optional(),
          includeBodies: z.boolean().optional(),
          maxBodyBytes: z.number().int().min(256).max(16384).optional()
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
        inputSchema: z.object({ deviceId: z.string().min(1) })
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
          deviceId: z.string().min(1),
          url: z.string().min(1).max(8192),
          timeoutMs: z.number().int().min(100).max(300_000).optional()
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
          deviceId: z.string().min(1),
          selector: z.string().min(1).optional(),
          target: semanticTargetSchema.optional(),
          frame: frameTargetSchema.optional(),
          x: z.number().optional(),
          y: z.number().optional(),
          button: z.enum(["left", "right", "middle"]).optional(),
          clickCount: z.number().int().min(1).max(3).optional(),
          synthetic: z.boolean().optional(),
          timeoutMs: z.number().int().min(100).max(300_000).optional()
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
          deviceId: z.string().min(1),
          selector: z.string().min(1).optional(),
          target: semanticTargetSchema.optional(),
          frame: frameTargetSchema.optional(),
          text: z.string().max(100_000),
          clearFirst: z.boolean().optional(),
          pressEnter: z.boolean().optional(),
          inputMode: z.enum(["auto", "insertText", "dom"]).optional()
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
          deviceId: z.string().min(1),
          maxDepth: z.number().int().min(1).max(10).optional(),
          selector: z.string().min(1).optional(),
          frame: frameTargetSchema.optional(),
          textOnly: z.boolean().optional(),
          maxChars: z.number().int().min(200).max(100000).optional(),
          mode: z.enum(["compact", "interactive", "full"]).optional(),
          diff: z.boolean().optional(),
          query: z.string().min(1).max(500).optional(),
          includeConsole: z.boolean().optional()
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
          deviceId: z.string().min(1),
          fullPage: z.boolean().optional(),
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
          deviceId: z.string().min(1)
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
          deviceId: z.string().min(1),
          action: z.enum(["inspect", "accept", "dismiss"]),
          promptText: z.string().max(10_000).optional()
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
          deviceId: z.string().min(1),
          selector: z.string().min(1).optional(),
          target: semanticTargetSchema.optional(),
          triggerSelector: z.string().min(1).optional(),
          triggerTarget: semanticTargetSchema.optional(),
          files: z.array(z.string().min(1).max(4096)).min(1).max(20),
          timeoutMs: z.number().int().min(500).max(30_000).optional()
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
          deviceId: z.string().min(1),
          steps: z.array(browserStepSchema).min(1).max(32),
          stopOnError: z.boolean().optional(),
          observe: z.enum(["none", "compact", "interactive", "diff"]).optional(),
          observeMaxChars: z.number().int().min(200).max(100_000).optional()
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
          deviceId: z.string().min(1),
          action: z.enum(["open", "list", "status", "delete"]),
          profile: z.string().min(1).max(48).optional(),
          headless: z.boolean().optional(),
          browser: z.enum(["chrome", "edge", "chromium", "any"]).optional(),
          url: z.string().min(1).max(8192).optional()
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
          deviceId: z.string().min(1),
          action: z.enum(["start", "wait", "finish"]),
          reason: z.string().max(500).optional(),
          url: z.string().min(1).max(8192).optional(),
          urlContains: z.string().min(1).max(1024).optional(),
          urlNotContains: z.string().min(1).max(1024).optional(),
          selector: z.string().min(1).optional(),
          target: semanticTargetSchema.optional(),
          text: z.string().min(1).max(500).optional(),
          textGone: z.string().min(1).max(500).optional(),
          timeoutMs: z.number().int().min(0).max(120_000).optional(),
          returnToHeadless: z.boolean().optional()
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
          deviceId: z.string().min(1),
          action: z.enum(["start", "stop", "status", "export", "clear"]),
          format: z.enum(["steps_json", "skill_md"]).optional(),
          skillName: z.string().min(1).max(64).optional(),
          redactAllInputs: z.boolean().optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.record", params))
  );
}
