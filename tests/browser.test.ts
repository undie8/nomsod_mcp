import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { locateBrowser } from "../src/agent/browser-launcher.js";
import { browserManager } from "../src/agent/browser-manager.js";

describe("Browser Automation CDP", () => {
  it("should locate installed Chrome or Edge executable", async () => {
    const executable = await locateBrowser({ browser: "any" });
    expect(executable).toBeTruthy();
    expect(typeof executable).toBe("string");
  });

  it("should navigate, snapshot, type, click, and take screenshot using data URL", async () => {
    const dataUrl =
      "data:text/html,<html><head><title>Nomsod Test</title></head><body><h1>Hello World</h1><input id=\"inp\" type=\"text\" /><button id=\"btn\" onclick=\"console.log('clicked')\">Submit</button></body></html>";

    try {
      const navRes = await browserManager.navigate({ url: dataUrl, timeoutMs: 15000 });
      expect(navRes.ok).toBe(true);
      expect(navRes.title).toBe("Nomsod Test");

      const snapshot = await browserManager.snapshot();
      expect(snapshot.title).toBe("Nomsod Test");
      expect(snapshot.htmlSnippet).toContain("Hello World");

      const textSnap = await browserManager.snapshot({ textOnly: true, selector: "h1", maxChars: 500 });
      expect(textSnap.selectorMatched).toBe(true);
      expect(textSnap.textContent).toBe("Hello World");
      expect(textSnap.htmlSnippet).toBe("");
      expect(textSnap.truncated).toBe(false);

      const missingSnap = await browserManager.snapshot({ textOnly: true, selector: "#does-not-exist" });
      expect(missingSnap.selectorMatched).toBe(false);
      expect(missingSnap.textContent).toBe("");

      const typeRes = await browserManager.type({ selector: "#inp", text: "testing 123" });
      expect(typeRes.ok).toBe(true);
      expect(typeRes.textLength).toBe(11);

      const clickRes = await browserManager.click({ selector: "#btn" });
      expect(clickRes.ok).toBe(true);

      const screenshot = await browserManager.screenshot();
      expect(screenshot.mimeType).toBe("image/png");
      expect(screenshot.base64.length).toBeGreaterThan(100);
      expect(screenshot.bytes).toBeGreaterThan(100);
    } finally {
      await browserManager.close();
    }
  }, 30_000);

  it("handles browser_dialog and browser_upload_files via CDP", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "nomsod-upload-"));
    const sampleFile = path.join(tmpDir, "sample.txt");
    await fs.writeFile(sampleFile, "hello upload", "utf8");

    const dataUrl =
      "data:text/html,<html><body><input id='up' type='file' /><button id='dlg' onclick=\"setTimeout(()=>{window.__ans=prompt('Name?','default');},10)\">Open</button><div id='out'></div></body></html>";

    try {
      await browserManager.navigate({ url: dataUrl, timeoutMs: 15000 });

      const noDialog = await browserManager.dialog({ action: "inspect" });
      expect(noDialog.ok).toBe(true);
      expect(noDialog.present).toBe(false);

      // Upload a regular file and verify local path is not returned
      const uploadRes = await browserManager.uploadFiles({ selector: "#up", files: [sampleFile] });
      expect(uploadRes.ok).toBe(true);
      expect(uploadRes.fileCount).toBe(1);
      expect(JSON.stringify(uploadRes)).not.toContain(sampleFile);

      // Reject relative path
      await expect(browserManager.uploadFiles({ selector: "#up", files: ["relative.txt"] })).rejects.toThrow("absolute");

      // Trigger JS prompt dialog, inspect it, then accept with promptText
      await browserManager.click({ selector: "#dlg" });
      let inspected = await browserManager.dialog({ action: "inspect" });
      for (let i = 0; i < 20 && !inspected.present; i++) {
        await new Promise(r => setTimeout(r, 50));
        inspected = await browserManager.dialog({ action: "inspect" });
      }
      expect(inspected.present).toBe(true);
      expect(inspected.dialog?.type).toBe("prompt");
      expect(inspected.dialog?.message).toContain("Name?");

      const accepted = await browserManager.dialog({ action: "accept", promptText: "Nomsod" });
      expect(accepted.ok).toBe(true);
      expect(accepted.present).toBe(true);

      const afterClose = await browserManager.dialog({ action: "inspect" });
      expect(afterClose.present).toBe(false);
    } finally {
      await browserManager.close();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 30_000);
});
