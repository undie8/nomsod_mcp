import { z } from "zod";
import { previewLinkInputFields, textResult, type ToolRegistrationContext } from "../tool-security.js";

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
    "browser_hover",
    securedToolConfig(
      {
        title: "Hover browser element",
        description: "Move the browser pointer over a CSS selector or @eN snapshot ref to test tooltips and hover behavior.",
        inputSchema: z.object({ deviceId: z.string().min(1), selector: z.string().min(1) })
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
        title: "Wait for browser element",
        description: "Wait for a CSS selector or @eN snapshot ref to appear, optionally requiring visible layout.",
        inputSchema: z.object({ deviceId: z.string().min(1), selector: z.string().min(1), timeoutMs: z.number().int().min(200).max(30000).optional(), visible: z.boolean().optional() })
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
        description: "Read request URL paths, status codes and failures only. No headers, cookies, query strings or bodies are returned.",
        inputSchema: z.object({ deviceId: z.string().min(1), failuresOnly: z.boolean().optional(), limit: z.number().int().min(1).max(200).optional() })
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
        description: "Click an element matching a CSS selector or @eN snapshot ref in the browser page.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          selector: z.string().min(1),
          timeoutMs: z.number().int().min(100).max(300_000).optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, selector, timeoutMs }) =>
      textResult(
        await hub.request(
          deviceId,
          "browser.click",
          {
            selector,
            timeoutMs
          },
          Math.min(315_000, Math.max(30_000, (timeoutMs ?? 10_000) + 15_000))
        )
      )
  );

  server.registerTool(
    "browser_type",
    securedToolConfig(
      {
        title: "Type text into browser element",
        description:
          "Type text into an input or textarea element matching a CSS selector or @eN snapshot ref in the browser page, with optional clearing.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          selector: z.string().min(1),
          text: z.string().max(100_000),
          clearFirst: z.boolean().optional()
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, selector, text, clearFirst }) =>
      textResult(
        await hub.request(deviceId, "browser.type", {
          selector,
          text,
          clearFirst: clearFirst ?? true
        })
      )
  );

  server.registerTool(
    "browser_snapshot",
    securedToolConfig(
      {
        title: "Get browser page and console snapshot",
        description:
          "Retrieve page title, URL, simplified DOM HTML snippet (or plain visible text with textOnly=true, optionally scoped to a CSS selector), and accumulated browser console logs/JavaScript errors.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          maxDepth: z.number().int().min(1).max(10).optional(),
          selector: z.string().min(1).optional(),
          textOnly: z.boolean().optional(),
          maxChars: z.number().int().min(200).max(100000).optional()
        })
      },
      readOnlyAnnotations
    ),
    async ({ deviceId, maxDepth, selector, textOnly, maxChars }) =>
      textResult(
        await hub.request(deviceId, "browser.snapshot", {
          maxDepth,
          selector,
          textOnly,
          maxChars
        })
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
          "Assign one or more absolute local regular files to an <input type=file> element matching a CSS selector or @eN snapshot ref via CDP, bypassing native file pickers without returning local paths.",
        inputSchema: z.object({
          deviceId: z.string().min(1),
          selector: z.string().min(1),
          files: z.array(z.string().min(1).max(4096)).min(1).max(20)
        })
      },
      destructiveAnnotations
    ),
    async ({ deviceId, selector, files }) =>
      textResult(
        await hub.request(deviceId, "browser.upload_files", { selector, files })
      )
  );
}
