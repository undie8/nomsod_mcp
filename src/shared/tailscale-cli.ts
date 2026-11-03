import { execFile } from "node:child_process";

export function tailscaleCliCandidates(): string[] {
  const configured = (process.env.NOMSOD_TAILSCALE_CLI || "").trim();
  const candidates = process.platform === "win32"
    ? [
        configured,
        "C:\\Program Files\\Tailscale\\tailscale.exe",
        "C:\\Program Files (x86)\\Tailscale\\tailscale.exe",
        "tailscale.exe"
      ]
    : [
        configured,
        "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
        "/opt/homebrew/bin/tailscale",
        "/usr/local/bin/tailscale",
        "tailscale"
      ];

  return [...new Set(candidates.filter(Boolean))];
}

function runStatus(executable: string, timeoutMs: number): Promise<string | undefined> {
  return new Promise(resolve => {
    try {
      execFile(executable, ["status", "--json"], {
        encoding: "utf8",
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024
      }, (error, stdout) => resolve(error ? undefined : stdout));
    } catch {
      resolve(undefined);
    }
  });
}

/**
 * IPv4 addresses of online Tailscale peers. Runs the CLI asynchronously so a slow
 * or missing CLI never blocks the event loop that serves /health and agent sockets.
 */
export async function discoverTailscalePeerAddresses(timeoutMs = 3_000): Promise<string[]> {
  for (const executable of tailscaleCliCandidates()) {
    const raw = await runStatus(executable, timeoutMs);
    if (raw === undefined) continue;
    try {
      const status = JSON.parse(raw) as {
        Peer?: Record<string, { Online?: boolean; TailscaleIPs?: string[] }>;
      };
      const addresses: string[] = [];
      for (const peer of Object.values(status.Peer || {})) {
        if (peer.Online !== true) continue;
        const address = (peer.TailscaleIPs || []).find(value => /^100\./.test(value));
        if (address) addresses.push(address);
      }
      return [...new Set(addresses)];
    } catch {
      continue;
    }
  }
  return [];
}
