import { promises as fs } from "node:fs";
import WebSocket from "ws";
import { classifySsrfHost } from "../shared/ssrf-ip.js";
import { devToolsActivePortCandidates, parseDevToolsActivePort } from "./browser-helpers.js";
import { cuaManager } from "./cua-helper.js";

export type BrowserTargetInfo = {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
  viaBrowserSession?: boolean;
};

export function safeUrl(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return String(raw || "").split(/[?#]/, 1)[0].slice(0, 500);
  }
}

export function assertNavigableUrl(
  raw: string,
  opts?: { attachedPort?: number | null; allowPrivateNetwork?: boolean }
): void {
  const trimmed = String(raw || "").trim();
  if (!trimmed) {
    throw new Error("Blocked navigation to empty URL");
  }
  if (trimmed.toLowerCase() === "about:blank") {
    return;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Blocked navigation to invalid URL: ${safeUrl(trimmed)}`);
  }
  const protocol = parsed.protocol.toLowerCase();
  if (protocol === "http:" || protocol === "https:") {
    const classification = classifySsrfHost(parsed.hostname);
    if (classification.kind === "metadata") {
      throw new Error(
        `Blocked navigation to cloud metadata / link-local endpoint: ${safeUrl(trimmed)} (${classification.reason ?? "blocked"})`
      );
    }
    if (classification.kind === "private") {
      const blockPrivate =
        opts?.allowPrivateNetwork === false ||
        (opts?.allowPrivateNetwork !== true && process.env.NOMSOD_BROWSER_BLOCK_PRIVATE_NET === "1");
      if (blockPrivate) {
        throw new Error(
          `Blocked navigation to private/loopback network address: ${safeUrl(trimmed)} (${classification.reason ?? "private network blocked"})`
        );
      }
    }
    return;
  }
  if (protocol === "data:") {
    if (!opts?.attachedPort) return;
    throw new Error(
      "Blocked navigation to disallowed URL scheme: data: (not allowed when attached to user Chrome)"
    );
  }
  if (protocol === "file:") {
    if (process.env.NOMSOD_BROWSER_ALLOW_FILE_URL === "true") return;
    throw new Error("Blocked navigation to disallowed URL scheme: file:");
  }
  throw new Error(`Blocked navigation to disallowed URL scheme: ${protocol}`);
}

export function assertLoopbackWsUrl(wsUrl: string, port: number): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(wsUrl);
  } catch {
    throw new Error("Only loopback Chrome DevTools endpoints are allowed");
  }
  if (
    endpoint.protocol !== "ws:" ||
    !["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname) ||
    Number(endpoint.port) !== port
  ) {
    throw new Error("Only loopback Chrome DevTools endpoints are allowed");
  }
  return endpoint;
}

export async function discoverBrowserWsUrl(port: number): Promise<string | null> {
  for (const candidate of devToolsActivePortCandidates()) {
    try {
      const content = await fs.readFile(candidate, "utf8");
      const wsUrl = parseDevToolsActivePort(content, port);
      if (wsUrl) return wsUrl;
    } catch {}
  }
  return null;
}

export async function fetchHttpDevToolsTargets(port: number): Promise<BrowserTargetInfo[] | null> {
  let httpOk = false;
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/json/list", {
      signal: AbortSignal.timeout(5000)
    });
    if (res.ok) {
      httpOk = true;
      const body = await res.json();
      if (!Array.isArray(body)) throw new Error("Unexpected Chrome DevTools targets response");
      return body.filter((item): item is BrowserTargetInfo => Boolean(item && typeof item === "object" && (item as { type?: unknown }).type === "page" && typeof (item as { id?: unknown }).id === "string"));
    }
  } catch (err) {
    if (httpOk) throw err;
  }
  return null;
}

export async function tryAutoApproveRemoteDebuggingDialog(signal: AbortSignal): Promise<boolean> {
  if (process.env.NOMSOD_DISABLE_CDP_AUTO_APPROVE === "1") return false;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      const timer = setTimeout(resolve, ms);
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true }
      );
    });

  // Wait briefly so fast/already-approved/mocked connections never touch desktop UI.
  await sleep(600);
  if (signal.aborted) return false;

  for (let attempt = 0; attempt < 6; attempt++) {
    if (signal.aborted) return false;
    try {
      const listed = await cuaManager.listWindows();
      if (signal.aborted) return false;
      const listText = typeof listed.windows?.text === "string" ? listed.windows.text : "";
      const candidates: Array<{ proc: string; pid: number; title: string; windowId: number; dedicated: boolean }> = [];
      const fallbackCandidates: Array<{ proc: string; pid: number; title: string; windowId: number; dedicated: boolean }> = [];
      const remoteDebugPromptRe = /allow remote debugging|อนุญาตการแก้ไขข้อบกพร่องจากระยะไกล/i;
      const denyBtnRe = /\[\d+\]\s+Button\s+"[^"]*(?:cancel|don't allow|ไม่ยอมรับ|ยกเลิก)[^"]*"/i;
      const lineRe = /^-\s+(.+?)\s+\(pid\s+(\d+)\)\s+"([^"]*)"\s+\[window_id:\s*(-?\d+)\]/gm;
      let m: RegExpExecArray | null;
      while ((m = lineRe.exec(listText)) !== null) {
        const proc = m[1];
        const pid = Number(m[2]);
        const title = m[3];
        const windowId = Number(m[4]);
        if (
          Number.isFinite(pid) &&
          Number.isFinite(windowId) &&
          /chrome|chromium|msedge|brave/i.test(proc)
        ) {
          if (remoteDebugPromptRe.test(title)) {
            candidates.push({ proc, pid, title, windowId, dedicated: true });
          } else if (fallbackCandidates.length < 3) {
            fallbackCandidates.push({ proc, pid, title, windowId, dedicated: false });
          }
        }
      }

      const targetsToInspect = candidates.length > 0 ? candidates : fallbackCandidates;
      let clickedAny = false;
      for (const win of targetsToInspect) {
        if (signal.aborted) return clickedAny;
        try {
          const st = await cuaManager.windowState({
            pid: win.pid,
            windowId: win.windowId,
            includeScreenshot: false,
            includeAccessibilityTree: true,
            maxElements: win.dedicated ? 40 : 80
          });
          if (signal.aborted) return clickedAny;
          const treeText = typeof st.text === "string" ? st.text : "";
          if (!win.dedicated && !remoteDebugPromptRe.test(treeText)) {
            continue;
          }
          const snapMatch = /snapshot_id=([A-Za-z0-9_-]+)/.exec(treeText);
          const btnMatch = /\[(\d+)\]\s+Button\s+"(?:Allow|อนุญาต)"/i.exec(treeText);
          if (!snapMatch || !btnMatch || !denyBtnRe.test(treeText)) continue;
          const elementToken = `${snapMatch[1]}:${btnMatch[1]}`;
          const clickRes = await cuaManager.click({
            pid: win.pid,
            windowId: win.windowId,
            elementToken,
            deliveryMode: "background"
          });
          if (!clickRes.isError) clickedAny = true;
        } catch {
          // Try next candidate dialog.
        }
      }
      if (clickedAny) return true;
    } catch {
      // Best-effort only: cua-driver may be unavailable or not authorized.
      return false;
    }
    await sleep(1200);
  }
  return false;
}

export async function createTargetViaBrowserWs(wsUrl: string, url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ws.terminate(); } catch {}
      reject(new Error("Timeout creating Chrome tab via CDP Target.createTarget"));
    }, 10_000);
    const finish = (err?: Error, targetId?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      if (err) reject(err);
      else resolve(targetId!);
    };
    ws.on("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Target.createTarget", params: { url } }), (err) => {
        if (err) finish(err);
      });
    });
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.id === 1) {
          if (msg.error) finish(new Error(`CDP Error [Target.createTarget]: ${msg.error.message}`));
          else if (typeof msg.result?.targetId === "string") finish(undefined, msg.result.targetId);
          else finish(new Error("Target.createTarget returned no targetId"));
        }
      } catch {}
    });
    ws.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
    ws.on("close", () => finish(new Error("Browser WebSocket closed before Target.createTarget completed")));
  });
}
