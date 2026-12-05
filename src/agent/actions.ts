import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readUtf8TextFile, writeUtf8TextFile } from "../shared/text-codec.js";
import { searchFiles } from "./search-helper.js";
import { prepareShellInvocation } from "./shell-helper.js";
import { getProjectContext } from "./project-context.js";
import { captureScreenshot, readImageFile } from "./visual-helper.js";
import { browserManager } from "./browser-manager.js";
import {
  desktopClick,
  desktopFocusWindow,
  desktopGetCursorPosition,
  desktopKeyPress,
  desktopListWindows,
  desktopMouseMove,
  desktopType
} from "./desktop-helper.js";

const execFileAsync = promisify(execFile);

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function requiredString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required`);
  return value;
}

export async function executeAction(method: string, rawParams: unknown): Promise<unknown> {
  const params = asObject(rawParams);

  switch (method) {
    case "system.info":
      return {
        hostname: os.hostname(),
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        cpuCores: os.cpus().length,
        memory: {
          totalBytes: os.totalmem(),
          freeBytes: os.freemem()
        },
        uptimeSeconds: os.uptime()
      };

    case "fs.list": {
      const target = requiredString(params, "path");
      const entries = await fs.readdir(target, { withFileTypes: true });
      return Promise.all(entries.map(async entry => {
        const full = path.join(target, entry.name);
        let stat: Awaited<ReturnType<typeof fs.stat>> | undefined;
        try { stat = await fs.stat(full); } catch {}
        return {
          name: entry.name,
          type: entry.isDirectory() ? "directory" : entry.isFile() ? "file" : "other",
          size: stat?.size ?? null,
          modifiedAt: stat?.mtime?.toISOString() ?? null
        };
      }));
    }

    case "fs.read": {
      const target = requiredString(params, "path");
      const text = await readUtf8TextFile(target);
      return {
        path: target,
        encoding: "utf-8",
        bom: text.hadBom,
        sha256: text.sha256,
        bytes: text.bytes,
        content: text.content
      };
    }

    case "fs.read_range": {
      const target = requiredString(params, "path");
      const text = await readUtf8TextFile(target);
      const lines = text.content.split(/\r\n|\n|\r/);
      const requestedStart = typeof params.startLine === "number" ? Math.trunc(params.startLine) : 1;
      const startLine = Math.min(Math.max(requestedStart, 1), Math.max(lines.length, 1));
      const requestedMax = typeof params.maxLines === "number" ? Math.trunc(params.maxLines) : 200;
      const maxLines = Math.min(Math.max(requestedMax, 1), 500);
      const slice = lines.slice(startLine - 1, startLine - 1 + maxLines);

      return {
        path: target,
        encoding: "utf-8",
        bom: text.hadBom,
        sha256: text.sha256,
        bytes: text.bytes,
        totalLines: lines.length,
        startLine,
        endLine: slice.length ? startLine + slice.length - 1 : startLine - 1,
        linesReturned: slice.length,
        complete: startLine === 1 && slice.length === lines.length,
        lines: slice.map((value, index) => ({ line: startLine + index, text: value }))
      };
    }

    case "fs.patch": {
      const target = requiredString(params, "path");
      const expectedSha256 = requiredString(params, "expectedSha256");
      if (!Array.isArray(params.replacements) || params.replacements.length === 0) {
        throw new Error("replacements must be a non-empty array");
      }

      const current = await readUtf8TextFile(target);
      if (current.sha256 !== expectedSha256) {
        throw new Error(
          `File changed since it was read: ${target}. Expected SHA-256 ${expectedSha256}, got ${current.sha256}.`
        );
      }

      let content = current.content;
      const fileHasCrlf = content.includes("\r\n");
      let lineEndingNormalized = false;
      const applied: Array<{ oldText: string; expectedOccurrences: number; actualOccurrences: number }> = [];

      for (const raw of params.replacements) {
        const replacement = asObject(raw);
        const oldText = requiredString(replacement, "oldText");
        const newText = typeof replacement.newText === "string"
          ? replacement.newText
          : (() => { throw new Error("newText is required"); })();
        const expectedOccurrences = typeof replacement.expectedOccurrences === "number"
          ? Math.trunc(replacement.expectedOccurrences)
          : 1;

        if (expectedOccurrences < 1) throw new Error("expectedOccurrences must be >= 1");

        let effectiveOldText = oldText;
        let effectiveNewText = newText;
        let actualOccurrences = content.split(effectiveOldText).length - 1;

        if (actualOccurrences === 0) {
          if (fileHasCrlf && oldText.includes("\n") && !oldText.includes("\r\n")) {
            const crlfOldText = oldText.replace(/\r?\n/g, "\r\n");
            const crlfMatches = content.split(crlfOldText).length - 1;
            if (crlfMatches > 0) {
              effectiveOldText = crlfOldText;
              effectiveNewText = newText.replace(/\r?\n/g, "\r\n");
              actualOccurrences = crlfMatches;
              lineEndingNormalized = true;
            }
          } else if (!fileHasCrlf && oldText.includes("\r\n")) {
            const lfOldText = oldText.replace(/\r\n/g, "\n");
            const lfMatches = content.split(lfOldText).length - 1;
            if (lfMatches > 0) {
              effectiveOldText = lfOldText;
              effectiveNewText = newText.replace(/\r\n/g, "\n");
              actualOccurrences = lfMatches;
              lineEndingNormalized = true;
            }
          }
        }

        if (actualOccurrences !== expectedOccurrences) {
          throw new Error(
            `Patch occurrence mismatch for ${target}: expected ${expectedOccurrences}, found ${actualOccurrences}.`
          );
        }

        content = content.split(effectiveOldText).join(effectiveNewText);
        applied.push({ oldText: effectiveOldText, expectedOccurrences, actualOccurrences });
      }

      const result = await writeUtf8TextFile(target, content, {
        expectedSha256,
        preserveBom: true
      });

      return {
        ...result,
        replacementsApplied: applied.length,
        ...(lineEndingNormalized ? { lineEndingNormalized: true } : {})
      };
    }

    case "fs.write": {
      const target = requiredString(params, "path");
      const content = typeof params.content === "string" ? params.content : (() => { throw new Error("content is required"); })();
      const expectedSha256 = typeof params.expectedSha256 === "string" && params.expectedSha256
        ? params.expectedSha256
        : undefined;

      let exists = false;
      try {
        await fs.access(target);
        exists = true;
      } catch {}

      if (exists && !expectedSha256) {
        throw new Error(
          "Refusing to overwrite an existing text file without expectedSha256. " +
          "Read the file first and pass its sha256 back when writing."
        );
      }

      return writeUtf8TextFile(target, content, { expectedSha256, preserveBom: true });
    }

    case "shell.exec": {
      const command = requiredString(params, "command");
      const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : undefined;
      const timeoutMs = typeof params.timeoutMs === "number"
        ? Math.min(Math.max(params.timeoutMs, 1_000), 300_000)
        : 120_000;
      const requestedShell = typeof params.shell === "string" ? params.shell : undefined;
      const invocation = await prepareShellInvocation({ command, requestedShell });

      try {
        const { stdout, stderr } = await execFileAsync(invocation.executable, invocation.args, {
          cwd,
          timeout: timeoutMs,
          windowsHide: true,
          maxBuffer: 8 * 1024 * 1024,
          encoding: "utf8",
          env: {
            ...process.env,
            LANG: process.env.LANG || "C.UTF-8",
            LC_ALL: process.env.LC_ALL || "C.UTF-8"
          }
        });
        return { exitCode: 0, stdout, stderr, shell: invocation.executable, encoding: "utf-8" };
      } catch (error) {
        const err = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string; code?: number | string };
        return {
          exitCode: typeof err.code === "number" ? err.code : 1,
          stdout: err.stdout ?? "",
          stderr: err.stderr ?? err.message,
          shell: invocation.executable,
          encoding: "utf-8"
        };
      } finally {
        await invocation.cleanup();
      }
    }

    case "fs.search": {
      const query = requiredString(params, "query");
      const targetPath = typeof params.path === "string" && params.path ? params.path : undefined;
      const pattern = typeof params.pattern === "string" && params.pattern ? params.pattern : undefined;
      const maxResults = typeof params.maxResults === "number" ? params.maxResults : undefined;
      const isRegex = typeof params.isRegex === "boolean" ? params.isRegex : undefined;
      const caseSensitive = typeof params.caseSensitive === "boolean" ? params.caseSensitive : undefined;

      return searchFiles({
        query,
        path: targetPath,
        pattern,
        maxResults,
        isRegex,
        caseSensitive
      });
    }

    case "project.context": {
      const targetPath = requiredString(params, "path");
      const maxPolicyBytes =
        typeof params.maxPolicyBytes === "number" ? params.maxPolicyBytes : undefined;
      const includeNestedPolicies =
        typeof params.includeNestedPolicies === "boolean"
          ? params.includeNestedPolicies
          : undefined;
      const maxSkills = typeof params.maxSkills === "number" ? params.maxSkills : undefined;

      return getProjectContext({
        path: targetPath,
        maxPolicyBytes,
        includeNestedPolicies,
        maxSkills
      });
    }

    case "fs.read_image": {
      const target = requiredString(params, "path");
      return readImageFile(target);
    }

    case "desktop.screenshot": {
      const screenMode = params.screenMode === "virtual" ? "virtual" : "primary";
      return captureScreenshot({ screenMode });
    }


    case "browser.connect": {
      const port = typeof params.port === "number" ? params.port : 0;
      const urlContains = typeof params.urlContains === "string" ? params.urlContains : undefined;
      return browserManager.connect({ port, urlContains });
    }
    case "browser.tabs":
      return browserManager.listTabs();
    case "browser.select_tab":
      return browserManager.selectTab(requiredString(params, "targetId"));
    case "browser.hover":
      return browserManager.hover(requiredString(params, "selector"));
    case "browser.keypress": {
      const key = requiredString(params, "key");
      const modifiers = Array.isArray(params.modifiers)
        ? params.modifiers.filter((x): x is "Alt" | "Control" | "Meta" | "Shift" =>
            x === "Alt" || x === "Control" || x === "Meta" || x === "Shift")
        : [];
      return browserManager.keypress({ key, modifiers });
    }
    case "browser.resize":
      return browserManager.resize({
        width: typeof params.width === "number" ? params.width : 0,
        height: typeof params.height === "number" ? params.height : 0,
        mobile: params.mobile === true,
        deviceScaleFactor: typeof params.deviceScaleFactor === "number" ? params.deviceScaleFactor : 1
      });
    case "browser.wait":
      return browserManager.waitFor({
        selector: requiredString(params, "selector"),
        timeoutMs: typeof params.timeoutMs === "number" ? params.timeoutMs : undefined,
        visible: params.visible === true
      });
    case "browser.console":
      return browserManager.consoleMessages({
        errorsOnly: params.errorsOnly === true,
        limit: typeof params.limit === "number" ? params.limit : undefined
      });
    case "browser.network":
      return browserManager.networkMessages({
        failuresOnly: params.failuresOnly === true,
        limit: typeof params.limit === "number" ? params.limit : undefined
      });
    case "browser.audit":
      return browserManager.audit();

    case "browser.navigate": {
      const url = requiredString(params, "url");
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      return browserManager.navigate({ url, timeoutMs });
    }

    case "browser.click": {
      const selector = requiredString(params, "selector");
      const timeoutMs = typeof params.timeoutMs === "number" ? params.timeoutMs : undefined;
      return browserManager.click({ selector, timeoutMs });
    }

    case "browser.type": {
      const selector = requiredString(params, "selector");
      const text = typeof params.text === "string" ? params.text : "";
      const clearFirst = typeof params.clearFirst === "boolean" ? params.clearFirst : true;
      return browserManager.type({ selector, text, clearFirst });
    }

    case "browser.snapshot": {
      const maxDepth = typeof params.maxDepth === "number" ? params.maxDepth : undefined;
      return browserManager.snapshot({ maxDepth });
    }

    case "browser.screenshot": {
      const fullPage = typeof params.fullPage === "boolean" ? params.fullPage : false;
      return browserManager.screenshot({ fullPage });
    }

    case "browser.close": {
      return browserManager.close();
    }

    case "desktop.click": {
      const x = typeof params.x === "number" ? params.x : undefined;
      const y = typeof params.y === "number" ? params.y : undefined;
      const button = params.button === "right" || params.button === "middle" ? params.button : "left";
      const double = Boolean(params.double);
      return desktopClick({ x, y, button, double });
    }

    case "desktop.mouse_move": {
      const x = typeof params.x === "number" ? params.x : 0;
      const y = typeof params.y === "number" ? params.y : 0;
      return desktopMouseMove({ x, y });
    }

    case "desktop.get_cursor":
    case "desktop.get_cursor_position": {
      return desktopGetCursorPosition();
    }

    case "desktop.type": {
      const text = typeof params.text === "string" ? params.text : "";
      const delayMs = typeof params.delayMs === "number" ? params.delayMs : undefined;
      return desktopType({ text, delayMs });
    }

    case "desktop.key_press": {
      const key = requiredString(params, "key");
      const modifiers = Array.isArray(params.modifiers)
        ? (params.modifiers as any[])
        : undefined;
      return desktopKeyPress({ key, modifiers });
    }

    case "desktop.list_windows": {
      const filter = typeof params.filter === "string" ? params.filter : undefined;
      return desktopListWindows({ filter });
    }

    case "desktop.focus_window": {
      const id = typeof params.id === "number" || typeof params.id === "string" ? params.id : undefined;
      const title = typeof params.title === "string" ? params.title : undefined;
      const processName = typeof params.processName === "string" ? params.processName : undefined;
      return desktopFocusWindow({ id, title, processName });
    }

    default:
      throw new Error(`Unsupported agent method: ${method}`);
  }
}
