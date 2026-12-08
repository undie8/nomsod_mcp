import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  dispatchSecureDesktopBridge,
  isSecureDesktopCommand
} from "../src/agent/windows-secure-desktop.js";

const tempDirs: string[] = [];

async function makeTempRoot(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-uac-bridge-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("windows-secure-desktop bridge", () => {
  it("validates allowed secure desktop commands", () => {
    expect(isSecureDesktopCommand("screenshot")).toBe(true);
    expect(isSecureDesktopCommand("windows")).toBe(true);
    expect(isSecureDesktopCommand("click")).toBe(true);
    expect(isSecureDesktopCommand("key")).toBe(true);
    expect(isSecureDesktopCommand("shell")).toBe(false);
    expect(isSecureDesktopCommand("session-run")).toBe(false);
  });

  it("writes a nonce-matched request and resolves when the SYSTEM bridge responds", async () => {
    const root = await makeTempRoot();
    const dataDir = path.join(root, "data");
    const reqPath = path.join(dataDir, "secure-desktop-request.json");
    const resPath = path.join(dataDir, "secure-desktop-response.json");

    // Simulate NomsodMCP-BootAgent responding to the request file
    const responder = (async () => {
      for (let i = 0; i < 40; i++) {
        try {
          const raw = await fs.readFile(reqPath, "utf8");
          const req = JSON.parse(raw) as { nonce: string; command: string; args: string[] };
          await fs.unlink(reqPath).catch(() => undefined);
          await fs.writeFile(
            resPath,
            JSON.stringify({
              nonce: req.nonce,
              completedAt: new Date().toISOString(),
              result: {
                ok: true,
                desktopName: "Winlogon",
                secureDesktop: true,
                outputPath: path.join(dataDir, "secure-shots", "shot.png"),
                echoCommand: req.command,
                echoArgs: req.args
              }
            }),
            "utf8"
          );
          return;
        } catch {
          await new Promise(r => setTimeout(r, 25));
        }
      }
    })();

    const result = await dispatchSecureDesktopBridge(
      root,
      "screenshot",
      ["primary", "png", "0", "82"],
      3_000
    );
    await responder;

    expect(result.ok).toBe(true);
    expect(result.desktopName).toBe("Winlogon");
    expect(result.secureDesktop).toBe(true);
    expect(result.echoCommand).toBe("screenshot");
    expect(result.echoArgs).toEqual(["primary", "png", "0", "82"]);
  });

  it("throws an actionable setup error and cleans up request file on timeout", async () => {
    const root = await makeTempRoot();
    const reqPath = path.join(root, "data", "secure-desktop-request.json");

    await expect(
      dispatchSecureDesktopBridge(root, "screenshot", ["primary", "png"], 250)
    ).rejects.toThrow(/setup-boot-mode\.ps1/i);

    await expect(fs.access(reqPath)).rejects.toThrow();
  });
});
