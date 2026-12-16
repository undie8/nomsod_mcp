import { z } from "zod";
import type { BrowserGotchaCategory, BrowserSiteGotcha } from "../../shared/browser-types.js";
import { getMcpRequestContext } from "../request-context.js";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";
import { browserStepSchema } from "./browser-schemas.js";

const BROWSER_GOTCHA_CATEGORY = "browser-gotcha";
const BROWSER_GOTCHA_ID_PREFIX = "browser-gotcha-";

function normalizeSiteHost(rawUrlOrHost: string): string {
  const raw = rawUrlOrHost.trim();
  try {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const parsed = new URL(withScheme);
    return parsed.hostname.toLowerCase().replace(/\.+$/, "");
  } catch {
    return raw
      .toLowerCase()
      .replace(/^https?:\/\//i, "")
      .split(/[/?#:]/, 1)[0]
      .replace(/[^a-z0-9.-]+/g, "");
  }
}

function toGotchaMemoryId(host: string): string {
  const slug = host.replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  const suffix = slug || "unknown";
  return `${BROWSER_GOTCHA_ID_PREFIX}${suffix}`.slice(0, 96);
}

function parseStoredGotchas(content: string | undefined): BrowserSiteGotcha[] {
  if (!content) return [];
  const jsonMatch = /```json\s*([\s\S]*)```/i.exec(content);
  const rawJson = jsonMatch ? jsonMatch[1].trim() : content.trim();
  try {
    const parsed = JSON.parse(rawJson) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.filter(
        (item): item is BrowserSiteGotcha =>
          Boolean(
            item &&
              typeof item === "object" &&
              typeof (item as Record<string, unknown>).host === "string" &&
              typeof (item as Record<string, unknown>).summary === "string"
          )
      );
    }
  } catch {
    // Fallback for plain markdown gotchas
  }
  return [];
}

function formatGotchasMemoryContent(host: string, gotchas: BrowserSiteGotcha[]): string {
  const summaryLines = gotchas.map(
    g => `- [${g.category}]${g.selector ? ` (${g.selector})` : ""} ${g.summary}`
  );
  const safeJson = JSON.stringify(gotchas, null, 2).replace(/`/g, "\\u0060");
  return [
    `# Browser Site Gotchas: ${host}`,
    "",
    ...summaryLines,
    "",
    "```json",
    safeJson,
    "```"
  ].join("\n");
}

const recordedHttpStepSchema = z.object({
  method: z.string().min(1).max(16).describe("HTTP method (e.g. 'GET', 'POST', 'PUT', 'DELETE')."),
  urlTemplate: z.string().min(1).max(8192).describe("Target URL template supporting {{param}} substitution slots."),
  headers: z.record(z.string(), z.string()).optional().describe("Optional non-secret HTTP request headers."),
  bodyTemplate: z.unknown().optional().describe("Optional JSON or string request body template with {{param}} slots."),
  expectedStatusClass: z.number().int().min(1).max(5).optional().describe("Expected HTTP status class (e.g. 2 for 2xx) for drift detection."),
  expectedTopLevelKeys: z.array(z.string().min(1).max(128)).max(64).optional().describe("Expected top-level JSON response keys for shape drift detection.")
});

const gotchaEntryInputSchema = z.object({
  category: z
    .enum(["bot_block", "captcha", "prompt_injection", "auth_wall", "cookie_banner", "selector_quirk", "other"])
    .describe("Gotcha category ('bot_block', 'captcha', 'prompt_injection', 'auth_wall', 'cookie_banner', 'selector_quirk', or 'other')."),
  selector: z.string().min(1).max(256).optional().describe("Optional CSS selector or element descriptor related to this gotcha."),
  summary: z.string().min(1).max(500).describe("Concise actionable summary of the site gotcha."),
  recordedAt: z.string().min(1).max(64).optional().describe("Optional ISO-8601 timestamp when the gotcha was observed.")
});

export function registerBrowserAdvancedTools(ctx: ToolRegistrationContext): void {
  const { server, hub, securedToolConfig, writeAnnotations } = ctx;

  server.registerTool(
    "browser_close_tab",
    securedToolConfig(
      {
        title: "Close Chrome tab",
        description:
          "Close an open Chrome tab by targetId, enforcing multi-agent tab ownership checks unless force=true.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          targetId: z.string().min(1).optional().describe("Chrome tab targetId to close (defaults to the active tab)."),
          ownerId: z.string().min(1).max(128).optional().describe("Optional agent/session ownerId requesting closure."),
          force: z.boolean().optional().describe("If true, bypass ownership check when closing another owner's tab.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.close_tab", params))
  );

  server.registerTool(
    "browser_network_mock",
    securedToolConfig(
      {
        title: "Mock or intercept browser network requests",
        description:
          "Add, remove, clear, or list CDP Fetch.enable network interception rules by URL pattern to fulfill requests with synthetic responses or abort them.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          action: z.enum(["add", "remove", "clear", "list"]).describe("Network mock operation: 'add', 'remove', 'clear', or 'list'."),
          id: z.string().min(1).max(128).optional().describe("Rule identifier (optional for add, required for remove)."),
          urlPattern: z.string().min(1).max(2048).optional().describe("URL substring, glob (*), or /regex/ pattern to intercept (required for add)."),
          method: z.string().min(1).max(16).optional().describe("Optional HTTP method filter (e.g. 'GET', 'POST')."),
          status: z.number().int().min(100).max(599).optional().describe("HTTP status code when fulfilling a request (100-599, default 200)."),
          headers: z.record(z.string(), z.string()).optional().describe("Optional HTTP response headers map when fulfilling."),
          body: z.string().max(1_000_000).optional().describe("Optional UTF-8 response body text/JSON when fulfilling."),
          contentType: z.string().min(1).max(256).optional().describe("Optional Content-Type header shorthand (default application/json)."),
          abortReason: z
            .enum([
              "Failed",
              "Aborted",
              "TimedOut",
              "AccessDenied",
              "ConnectionClosed",
              "ConnectionReset",
              "ConnectionRefused",
              "ConnectionAborted",
              "ConnectionFailed",
              "NameNotResolved",
              "InternetDisconnected",
              "AddressUnreachable",
              "BlockedByClient",
              "BlockedByResponse"
            ])
            .optional()
            .describe("If set, abort matching requests with this CDP error reason instead of fulfilling.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.network_mock", params))
  );

  server.registerTool(
    "browser_emulate",
    securedToolConfig(
      {
        title: "Emulate browser CPU, network, geolocation, and timezone",
        description:
          "Apply CDP device and network emulation overrides (CPU throttling, network presets/latency/throughput, geolocation, or timezone) to the active tab.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          cpuThrottlingRate: z.number().min(1).max(20).optional().describe("CPU slowdown factor (1 = no throttle, up to 20)."),
          networkPreset: z
            .enum(["none", "offline", "slow-3g", "fast-3g", "4g"])
            .optional()
            .describe("Built-in network throttling preset ('none', 'offline', 'slow-3g', 'fast-3g', or '4g')."),
          offline: z.boolean().optional().describe("Override offline network state."),
          latencyMs: z.number().min(0).max(60_000).optional().describe("Additional round-trip latency in milliseconds (0-60000)."),
          downloadThroughput: z.number().min(-1).max(100_000_000).optional().describe("Download throughput cap in bytes/sec (-1 disables throttling)."),
          uploadThroughput: z.number().min(-1).max(100_000_000).optional().describe("Upload throughput cap in bytes/sec (-1 disables throttling)."),
          geolocation: z
            .union([
              z.object({
                latitude: z.number().min(-90).max(90).describe("Latitude in decimal degrees (-90 to 90)."),
                longitude: z.number().min(-180).max(180).describe("Longitude in decimal degrees (-180 to 180)."),
                accuracy: z.number().min(0).max(100_000).optional().describe("Accuracy radius in meters (default 50).")
              }),
              z.null()
            ])
            .optional()
            .describe("Geolocation coordinates to emulate, or null to clear the override."),
          timezoneId: z.string().min(1).max(128).optional().describe("IANA timezone ID to emulate (e.g. 'Asia/Bangkok', 'UTC').")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.emulate", params))
  );

  server.registerTool(
    "browser_highlight",
    securedToolConfig(
      {
        title: "Highlight browser element via DevTools overlay",
        description:
          "Visually highlight a page element using CDP Overlay.highlightNode (zero DOM mutation) by @eN AXTree snapshot ref or backendNodeId.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          selector: z.string().min(1).optional().describe("AXTree @eN snapshot ref to highlight (e.g. '@e3')."),
          backendNodeId: z.number().int().positive().optional().describe("Explicit CDP backendNodeId to highlight."),
          durationMs: z.number().int().min(50).max(30_000).optional().describe("Optional auto-hide duration in milliseconds (50-30000)."),
          color: z
            .object({
              r: z.number().int().min(0).max(255).describe("Red channel (0-255)."),
              g: z.number().int().min(0).max(255).describe("Green channel (0-255)."),
              b: z.number().int().min(0).max(255).describe("Blue channel (0-255)."),
              a: z.number().min(0).max(1).optional().describe("Optional alpha opacity (0-1, default 0.35).")
            })
            .optional()
            .describe("Optional RGBA overlay highlight color.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.highlight", params))
  );

  server.registerTool(
    "browser_screencast",
    securedToolConfig(
      {
        title: "Stream or read browser screencast ring buffer",
        description:
          "Start or stop CDP Page.startScreencast latest-wins frame buffering, check buffer status, or retrieve the latest compressed frame without stalling the browser.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          action: z.enum(["start", "stop", "latest", "status"]).describe("Screencast operation: 'start', 'stop', 'latest', or 'status'."),
          format: z.enum(["jpeg", "png"]).optional().describe("Screencast frame format ('jpeg' or 'png', default 'jpeg')."),
          quality: z.number().int().min(1).max(100).optional().describe("Compression quality (1-100, default 70)."),
          maxWidth: z.number().int().min(100).max(3840).optional().describe("Maximum frame width in pixels (100-3840)."),
          maxHeight: z.number().int().min(100).max(2160).optional().describe("Maximum frame height in pixels (100-2160)."),
          everyNthFrame: z.number().int().min(1).max(60).optional().describe("Capture every Nth compositor frame (1-60, default 1)."),
          bufferSize: z.number().int().min(1).max(32).optional().describe("Latest-wins ring buffer capacity (1-32, default 8).")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) => {
      const res = (await hub.request(deviceId, "browser.screencast", params)) as Record<string, unknown>;
      if (params.action === "latest" && res && typeof res.frame === "object" && res.frame !== null) {
        const frame = res.frame as Record<string, unknown>;
        if (typeof frame.data === "string" && frame.data.length > 0) {
          const { data, ...frameMeta } = frame;
          const mimeType = typeof frame.mimeType === "string" ? frame.mimeType : "image/jpeg";
          return {
            content: [
              {
                type: "text" as const,
                text: JSON.stringify({ ...res, frame: frameMeta }, null, 2)
              },
              {
                type: "image" as const,
                data,
                mimeType
              }
            ]
          };
        }
      }
      return textResult(res);
    }
  );

  server.registerTool(
    "browser_webmcp",
    securedToolConfig(
      {
        title: "Discover or invoke page WebMCP tools",
        description:
          "List or invoke Chrome WebMCP tools exposed by the active page via CDP WebMCP domain or declarative <form toolname> fallback, enforcing originScope and consequentialHint guards.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          action: z.enum(["list", "invoke"]).describe("WebMCP operation: 'list' discovered tools or 'invoke' a named tool."),
          name: z.string().min(1).max(200).optional().describe("WebMCP tool name to invoke (required for action='invoke')."),
          arguments: z.record(z.string(), z.unknown()).optional().describe("Optional key-value arguments object passed to the WebMCP tool."),
          allowConsequential: z.boolean().optional().describe("Must be true to invoke tools marked with consequentialHint=true."),
          allowCrossOrigin: z.boolean().optional().describe("Must be true to invoke tools classified as originScope='cross-origin'."),
          timeoutMs: z.number().int().min(50).max(60_000).optional().describe("Invocation timeout in milliseconds before sending WebMCP.cancelInvocation (50-60000, default 15000).")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(
        await hub.request(
          deviceId,
          "browser.webmcp",
          params,
          Math.min(75_000, Math.max(30_000, (params.timeoutMs ?? 15_000) + 15_000))
        )
      )
  );

  server.registerTool(
    "browser_replay_flow",
    securedToolConfig(
      {
        title: "Replay saved browser flow HTTP-first with fallback",
        description:
          "Execute a saved flow using 3-tier replay: Tier 1 direct HTTP (CDP cookie jar + SSRF guard + shape drift check) -> Tier 2 in-page fetch() -> Tier 3 browser_run_steps fallback. Mutating HTTP methods require allowWrite=true.",
        inputSchema: z.object({
          deviceId: z.string().min(1).describe("Connected computer deviceId from list_computers."),
          httpSteps: z.array(recordedHttpStepSchema).max(32).optional().describe("Recorded HTTP steps to replay via Tier 1 direct HTTP and Tier 2 in-page fetch."),
          browserSteps: z.array(browserStepSchema).max(32).optional().describe("Fallback browser_run_steps array used for Tier 3 if HTTP tiers fail or drift."),
          params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional().describe("Bounded {{param}} slot substitution values for URL, body, or fallback steps."),
          allowWrite: z.boolean().optional().describe("Must be true to authorize mutating HTTP methods (POST, PUT, PATCH, DELETE)."),
          allowPrivateNetwork: z.boolean().optional().describe("If true, allow loopback/private LAN targets; metadata IPs are always blocked."),
          allowInPageFallback: z.boolean().optional().describe("If false, skip Tier 2 in-page fetch fallback on Tier 1 failure/drift (default true)."),
          timeoutMs: z.number().int().min(500).max(60_000).optional().describe("Per-request HTTP timeout in milliseconds (500-60000, default 15000)."),
          observe: z.enum(["none", "compact", "interactive", "diff"]).optional().describe("Optional trailing snapshot mode if Tier 3 browser fallback executes.")
        })
      },
      writeAnnotations
    ),
    async ({ deviceId, ...params }) =>
      textResult(await hub.request(deviceId, "browser.replay_flow", params, 120_000))
  );

  server.registerTool(
    "browser_site_gotchas",
    securedToolConfig(
      {
        title: "Lookup, record, list, or delete cluster-synced browser site gotchas",
        description:
          "Store and share site-specific browser gotchas (anti-bot triggers, CAPTCHA walls, cookie banner selectors, auth quirks) in Nomsod's cluster-synced memory so all nodes avoid repeat traps.",
        inputSchema: z.object({
          action: z.enum(["lookup", "record", "list", "delete"]).describe("Site gotcha operation: 'lookup', 'record', 'list', or 'delete'."),
          host: z.string().min(1).max(255).optional().describe("Target website hostname or URL (required for lookup/record, optional for delete)."),
          memoryId: z.string().min(1).max(96).optional().describe("Optional explicit cluster memoryId (supported for delete)."),
          category: z
            .enum(["bot_block", "captcha", "prompt_injection", "auth_wall", "cookie_banner", "selector_quirk", "other"])
            .optional()
            .describe("Gotcha category when recording a single gotcha entry."),
          selector: z.string().min(1).max(256).optional().describe("Optional element/banner selector when recording a single gotcha entry."),
          summary: z.string().min(1).max(500).optional().describe("Actionable gotcha summary when recording a single gotcha entry."),
          gotchas: z.array(gotchaEntryInputSchema).max(20).optional().describe("Optional batch of structured gotcha entries to record for the host."),
          query: z.string().min(1).max(200).optional().describe("Optional keyword filter when action='list'."),
          limit: z.number().int().min(1).max(50).optional().describe("Maximum site gotcha records to return when action='list' (1-50).")
        })
      },
      writeAnnotations
    ),
    async params => {
      if (!hub.searchMemories || !hub.getMemory || !hub.saveMemory || !hub.deleteMemory) {
        throw new Error("Cluster memory service is not available on this gateway.");
      }

      if (params.action === "list") {
        const res = await hub.searchMemories({
          category: BROWSER_GOTCHA_CATEGORY,
          query: params.query,
          limit: params.limit ?? 50,
          includeContent: true
        });
        return textResult({
          ok: true,
          action: "list",
          nodeName: res.nodeName,
          total: res.total,
          sites: res.memories.map(m => ({
            memoryId: m.memoryId,
            title: m.title,
            tags: m.tags,
            updatedAtMs: m.updatedAtMs,
            gotchas: parseStoredGotchas(m.content)
          }))
        });
      }

      if (params.action === "delete") {
        let targetId = params.memoryId?.trim();
        if (!targetId) {
          if (!params.host) throw new Error("host or memoryId is required for action='delete'");
          const host = normalizeSiteHost(params.host);
          if (!host) throw new Error("Invalid host provided for action='delete'");
          targetId = toGotchaMemoryId(host);
        }
        if (!targetId.startsWith(BROWSER_GOTCHA_ID_PREFIX)) {
          throw new Error(
            `Refusing to delete non-gotcha memory "${targetId}": memoryId must start with "${BROWSER_GOTCHA_ID_PREFIX}".`
          );
        }
        const existing = await hub.getMemory({ memoryId: targetId });
        if (existing.found && existing.memory && existing.memory.category !== BROWSER_GOTCHA_CATEGORY) {
          throw new Error(
            `Refusing to delete memory "${targetId}" in category "${existing.memory.category}" (expected "${BROWSER_GOTCHA_CATEGORY}").`
          );
        }
        const del = await hub.deleteMemory({ memoryId: targetId });
        return textResult({
          ok: true,
          action: "delete",
          memoryId: del.memoryId,
          deleted: del.deleted,
          syncedPeers: del.syncedPeers
        });
      }

      if (!params.host || !params.host.trim()) {
        throw new Error(`host is required for action='${params.action}'`);
      }
      const host = normalizeSiteHost(params.host);
      if (!host) {
        throw new Error("Invalid host provided");
      }
      const memoryId = toGotchaMemoryId(host);

      if (params.action === "lookup") {
        const direct = await hub.getMemory({ memoryId });
        if (direct.found && direct.memory) {
          return textResult({
            ok: true,
            action: "lookup",
            found: true,
            host,
            memoryId,
            gotchas: parseStoredGotchas(direct.memory.content),
            updatedAtMs: direct.memory.updatedAtMs
          });
        }
        const fallback = await hub.searchMemories({
          category: BROWSER_GOTCHA_CATEGORY,
          query: host,
          limit: 5,
          includeContent: true
        });
        const matched = fallback.memories.find(
          m => m.memoryId === memoryId || m.tags.includes(`host:${host}`)
        );
        if (matched) {
          return textResult({
            ok: true,
            action: "lookup",
            found: true,
            host,
            memoryId: matched.memoryId,
            gotchas: parseStoredGotchas(matched.content),
            updatedAtMs: matched.updatedAtMs
          });
        }
        return textResult({
          ok: true,
          action: "lookup",
          found: false,
          host,
          memoryId,
          gotchas: []
        });
      }

      // action === "record"
      const nowIso = new Date().toISOString();
      const incoming: BrowserSiteGotcha[] = [];
      if (Array.isArray(params.gotchas)) {
        for (const item of params.gotchas) {
          incoming.push({
            host,
            category: item.category as BrowserGotchaCategory,
            ...(item.selector ? { selector: item.selector } : {}),
            summary: item.summary,
            recordedAt: item.recordedAt || nowIso
          });
        }
      }
      if (params.summary) {
        incoming.push({
          host,
          category: (params.category ?? "other") as BrowserGotchaCategory,
          ...(params.selector ? { selector: params.selector } : {}),
          summary: params.summary,
          recordedAt: nowIso
        });
      }
      if (incoming.length === 0) {
        throw new Error("summary or gotchas array is required for action='record'");
      }

      const existing = await hub.getMemory({ memoryId });
      const prevGotchas = existing.found && existing.memory ? parseStoredGotchas(existing.memory.content) : [];
      const merged: BrowserSiteGotcha[] = [...prevGotchas];
      for (const entry of incoming) {
        const dupIdx = merged.findIndex(
          g => g.category === entry.category && (g.selector || "") === (entry.selector || "") && g.summary === entry.summary
        );
        if (dupIdx >= 0) {
          merged[dupIdx] = entry;
        } else {
          merged.push(entry);
        }
      }
      const bounded = merged.slice(-30);
      const tags = Array.from(
        new Set([
          BROWSER_GOTCHA_CATEGORY,
          `host:${host}`,
          ...bounded.map(g => g.category)
        ])
      );
      const reqCtx = getMcpRequestContext();
      const saved = await hub.saveMemory({
        memoryId,
        title: `Browser site gotchas: ${host}`,
        category: BROWSER_GOTCHA_CATEGORY,
        observationType: "gotcha",
        tags,
        content: formatGotchasMemoryContent(host, bounded),
        accountEmail: reqCtx?.accountEmail,
        changeNote: `Recorded ${incoming.length} gotcha(s) for ${host}`
      });

      return textResult({
        ok: true,
        action: "record",
        host,
        memoryId: saved.memoryId,
        created: saved.created,
        revision: saved.revision,
        syncedPeers: saved.syncedPeers,
        count: bounded.length,
        gotchas: bounded
      });
    }
  );
}
