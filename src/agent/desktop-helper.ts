import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { dispatchSecureDesktopBridge, isSecureDesktopCommand } from "./windows-secure-desktop.js";
import { isEphemeralSupportMode, resolveAgentTempDir } from "./temp-dir.js";
import type {
  DesktopClickParams,
  DesktopClickResult,
  DesktopCursorPositionResult,
  DesktopFocusWindowParams,
  DesktopFocusWindowResult,
  DesktopKeyPressParams,
  DesktopKeyPressResult,
  DesktopListWindowsParams,
  DesktopListWindowsResult,
  DesktopMouseMoveParams,
  DesktopMouseMoveResult,
  DesktopTypeParams,
  DesktopTypeResult,
  WindowInfo
} from "../shared/desktop-types.js";

const execFileAsync = promisify(execFile);
const fallbackCompileInFlight = new Map<string, Promise<void>>();

async function ensureFallbackDesktopExe(csSourcePath: string, tempExe: string): Promise<void> {
  if (fs.existsSync(tempExe)) return;
  const existing = fallbackCompileInFlight.get(tempExe);
  if (existing) {
    await existing;
    return;
  }

  const compilePromise = (async () => {
    if (fs.existsSync(tempExe)) return;
    const csc = path.join(
      process.env.WINDIR || "C:\\Windows",
      "Microsoft.NET",
      "Framework64",
      "v4.0.30319",
      "csc.exe"
    );
    const stageExe = `${tempExe}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      await execFileAsync(
        csc,
        [
          "/nologo",
          "/target:exe",
          "/optimize+",
          "/reference:System.dll",
          "/reference:System.Core.dll",
          "/reference:System.Drawing.dll",
          "/reference:System.Windows.Forms.dll",
          `/out:${stageExe}`,
          csSourcePath
        ],
        { windowsHide: true, timeout: 20_000 }
      );
      try {
        fs.renameSync(stageExe, tempExe);
      } catch (renameErr) {
        if (!fs.existsSync(tempExe)) throw renameErr;
        try { fs.unlinkSync(stageExe); } catch {}
      }
    } catch (err) {
      try { fs.unlinkSync(stageExe); } catch {}
      throw err;
    }
  })();

  fallbackCompileInFlight.set(tempExe, compilePromise);
  try {
    await compilePromise;
  } finally {
    if (fallbackCompileInFlight.get(tempExe) === compilePromise) {
      fallbackCompileInFlight.delete(tempExe);
    }
  }
}

export function compareSemverDesc(a: string, b: string): number {
  const parse = (v: string) =>
    v
      .replace(/^v/i, "")
      .split(/[.-]/)
      .map(part => (/^\d+$/.test(part) ? Number.parseInt(part, 10) : part));
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const va = pa[i] ?? 0;
    const vb = pb[i] ?? 0;
    if (typeof va === "number" && typeof vb === "number") {
      if (va !== vb) return vb - va;
    } else {
      const cmp = String(vb).localeCompare(String(va));
      if (cmp !== 0) return cmp;
    }
  }
  return b.localeCompare(a);
}

export function findWindowsDesktopBinary(): string | undefined {
  const envPath = process.env.NOMSOD_DESKTOP_BIN;
  if (envPath && fs.existsSync(envPath)) return envPath;

  const root = process.cwd();
  if (isEphemeralSupportMode()) {
    const ephemeralCandidate = path.join(root, "build", "windows", "NomsodDesktopWin.exe");
    return fs.existsSync(ephemeralCandidate) ? ephemeralCandidate : undefined;
  }
  const appData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const directCandidates = [
    path.join(root, "build", "windows", "NomsodDesktopWin.exe"),
    path.join(appData, "Nomsod MCP", "build", "windows", "NomsodDesktopWin.exe"),
    path.join(appData, "Nomsod MCP", "NomsodDesktopWin.exe")
  ];
  for (const candidate of directCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  // Search versioned background directories (both workspace and installed root)
  const bgDirs = [
    path.join(root, "build", "windows", "background"),
    path.join(appData, "Nomsod MCP", "build", "windows", "background"),
    path.join(appData, "Nomsod MCP", "background")
  ];
  for (const bgDir of bgDirs) {
    if (!fs.existsSync(bgDir)) continue;
    try {
      const versions = fs.readdirSync(bgDir).sort(compareSemverDesc);
      for (const ver of versions) {
        const candidate = path.join(bgDir, ver, "NomsodDesktopWin.exe");
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch {}
  }

  return undefined;
}

async function runWindowsDesktopCommand<T = Record<string, unknown>>(args: string[]): Promise<T> {
  const bin = findWindowsDesktopBinary();
  let parsed: Record<string, unknown>;
  if (bin) {
    const { stdout } = await execFileAsync(bin, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000
    });
    parsed = JSON.parse(stdout.trim());
  } else {
    // Fallback to inline PowerShell with attached user desktop
    const csSourcePath = path.join(process.cwd(), "scripts", "windows", "NomsodDesktopWin.cs");
    if (!fs.existsSync(csSourcePath)) {
      throw new Error("Desktop automation binary and source not found.");
    }

    // Compile on the fly to a source-hashed private cache exe atomically (never shared tmpdir)
    const srcHash = createHash("sha256").update(fs.readFileSync(csSourcePath)).digest("hex").slice(0, 12);
    const cacheDir = isEphemeralSupportMode()
      ? path.join(resolveAgentTempDir(), "cache")
      : path.join(process.cwd(), "data", "cache");
    fs.mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const tempExe = path.join(cacheDir, `nomsod-desktop-fallback-${srcHash}.exe`);
    await ensureFallbackDesktopExe(csSourcePath, tempExe);

    const { stdout } = await execFileAsync(tempExe, args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 15_000
    });
    parsed = JSON.parse(stdout.trim());
  }

  if (parsed?.secureDesktopBlocked === true && args.length > 0 && isSecureDesktopCommand(args[0])) {
    const bridged = await dispatchSecureDesktopBridge(process.cwd(), args[0], args.slice(1));
    if (bridged?.ok === false && typeof bridged.error === "string") {
      throw new Error(bridged.error);
    }
    return bridged as unknown as T;
  }

  return parsed as T;
}

async function runMacJxa<T = Record<string, unknown>>(code: string): Promise<T> {
  const { stdout } = await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", code], {
    encoding: "utf8",
    timeout: 15_000
  });
  const trimmed = stdout.trim();
  return (trimmed ? JSON.parse(trimmed) : { ok: true }) as T;
}

async function runMacAppleScript(script: string): Promise<string> {
  const { stdout } = await execFileAsync("/usr/bin/osascript", ["-e", script], {
    encoding: "utf8",
    timeout: 15_000
  });
  return stdout.trim();
}

export function escapeAppleScriptString(str: string): string {
  return str
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n");
}

export async function desktopGetCursorPosition(): Promise<DesktopCursorPositionResult> {
  if (process.platform === "win32") {
    const res = await runWindowsDesktopCommand<DesktopCursorPositionResult>(["pos"]);
    return { ok: true, x: res.x, y: res.y };
  }

  if (process.platform === "darwin") {
    const code = `
      ObjC.import('CoreGraphics');
      var e = $.CGEventCreate(null);
      var loc = $.CGEventGetLocation(e);
      JSON.stringify({ ok: true, x: Math.round(loc.x), y: Math.round(loc.y) });
    `;
    return runMacJxa(code);
  }

  throw new Error(`desktopGetCursorPosition is not supported on platform: ${process.platform}`);
}

export async function desktopMouseMove(params: DesktopMouseMoveParams): Promise<DesktopMouseMoveResult> {
  const x = Math.round(params.x);
  const y = Math.round(params.y);

  if (process.platform === "win32") {
    const res = await runWindowsDesktopCommand<DesktopMouseMoveResult>(["move", String(x), String(y)]);
    return { ok: true, x: res.x, y: res.y };
  }

  if (process.platform === "darwin") {
    const code = `
      ObjC.import('CoreGraphics');
      var pt = $.CGPointMake(${x}, ${y});
      var move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, 0);
      $.CGEventPost($.kCGHIDEventTap, move);
      JSON.stringify({ ok: true, x: ${x}, y: ${y} });
    `;
    return runMacJxa(code);
  }

  throw new Error(`desktopMouseMove is not supported on platform: ${process.platform}`);
}

export async function desktopClick(params: DesktopClickParams = {}): Promise<DesktopClickResult> {
  const rawButton = params.button ?? "left";
  if (rawButton !== "left" && rawButton !== "right" && rawButton !== "middle") {
    throw new Error(`Invalid mouse button: ${String(rawButton)}. Expected 'left', 'right', or 'middle'.`);
  }
  const button: "left" | "right" | "middle" = rawButton;
  const double = Boolean(params.double);

  if (process.platform === "win32") {
    const args = ["click"];
    if (typeof params.x === "number" && typeof params.y === "number") {
      args.push(String(Math.round(params.x)), String(Math.round(params.y)), button, String(double));
    } else {
      args.push(button, String(double));
    }
    const res = await runWindowsDesktopCommand<DesktopClickResult>(args);
    return {
      ok: true,
      x: res.x,
      y: res.y,
      button: res.button,
      double: res.double
    };
  }

  if (process.platform === "darwin") {
    let x = params.x;
    let y = params.y;
    if (typeof x !== "number" || typeof y !== "number") {
      const pos = await desktopGetCursorPosition();
      x = pos.x;
      y = pos.y;
    }
    x = Math.round(x);
    y = Math.round(y);

    const code = `
      ObjC.import('CoreGraphics');
      var pt = $.CGPointMake(${x}, ${y});
      var move = $.CGEventCreateMouseEvent(null, $.kCGEventMouseMoved, pt, 0);
      $.CGEventPost($.kCGHIDEventTap, move);

      var btn = '${button}';
      var isDouble = ${double ? "true" : "false"};
      var downType = btn === 'right' ? $.kCGEventRightMouseDown : (btn === 'middle' ? $.kCGEventOtherMouseDown : $.kCGEventLeftMouseDown);
      var upType = btn === 'right' ? $.kCGEventRightMouseUp : (btn === 'middle' ? $.kCGEventOtherMouseUp : $.kCGEventLeftMouseUp);
      var mouseBtn = btn === 'middle' ? 2 : (btn === 'right' ? 1 : 0);

      var down1 = $.CGEventCreateMouseEvent(null, downType, pt, mouseBtn);
      var up1 = $.CGEventCreateMouseEvent(null, upType, pt, mouseBtn);
      $.CGEventSetIntegerValueField(down1, $.kCGMouseEventClickState, 1);
      $.CGEventSetIntegerValueField(up1, $.kCGMouseEventClickState, 1);
      $.CGEventPost($.kCGHIDEventTap, down1);
      $.CGEventPost($.kCGHIDEventTap, up1);

      if (isDouble) {
        var down2 = $.CGEventCreateMouseEvent(null, downType, pt, mouseBtn);
        var up2 = $.CGEventCreateMouseEvent(null, upType, pt, mouseBtn);
        $.CGEventSetIntegerValueField(down2, $.kCGMouseEventClickState, 2);
        $.CGEventSetIntegerValueField(up2, $.kCGMouseEventClickState, 2);
        $.CGEventPost($.kCGHIDEventTap, down2);
        $.CGEventPost($.kCGHIDEventTap, up2);
      }
      JSON.stringify({ ok: true, x: ${x}, y: ${y}, button: btn, double: isDouble });
    `;
    return runMacJxa(code);
  }

  throw new Error(`desktopClick is not supported on platform: ${process.platform}`);
}

export async function desktopType(params: DesktopTypeParams): Promise<DesktopTypeResult> {
  const text = params.text;
  if (!text) {
    return { ok: true, text: "", length: 0 };
  }

  if (process.platform === "win32") {
    const res = await runWindowsDesktopCommand<DesktopTypeResult>(["type", text]);
    return { ok: true, text: res.text, length: res.length };
  }

  if (process.platform === "darwin") {
    // AppleScript keystroke natively supports Unicode characters and does not alter based on active keyboard layout.
    // Split on newlines so CR/LF never break AppleScript string literals or get dropped.
    const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
    const commands: string[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].length > 0) {
        commands.push(`keystroke "${escapeAppleScriptString(lines[i])}"`);
      }
      if (i < lines.length - 1) {
        commands.push("key code 36");
      }
    }
    if (commands.length > 0) {
      const script = `tell application "System Events"\n${commands.join("\n")}\nend tell`;
      await runMacAppleScript(script);
    }
    return { ok: true, text, length: text.length };
  }

  throw new Error(`desktopType is not supported on platform: ${process.platform}`);
}

const MAC_KEY_CODES: Record<string, number> = {
  enter: 36,
  return: 36,
  tab: 48,
  space: 49,
  backspace: 51,
  delete: 51,
  escape: 53,
  esc: 53,
  left: 123,
  right: 124,
  down: 125,
  up: 126,
  pageup: 116,
  pagedown: 121,
  home: 115,
  end: 119,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111
};

export async function desktopKeyPress(params: DesktopKeyPressParams): Promise<DesktopKeyPressResult> {
  const key = (params.key || "").trim();
  if (!key) {
    throw new Error("Key parameter is required for desktopKeyPress.");
  }
  const modifiers = params.modifiers || [];

  if (process.platform === "win32") {
    const modsStr = modifiers.join(",");
    const res = await runWindowsDesktopCommand<DesktopKeyPressResult>(["key", key, modsStr]);
    return { ok: true, key: res.key, modifiers };
  }

  if (process.platform === "darwin") {
    const modMap: Record<string, string> = {
      ctrl: "control down",
      control: "control down",
      alt: "option down",
      option: "option down",
      shift: "shift down",
      cmd: "command down",
      meta: "command down",
      command: "command down"
    };

    const macModifiers = modifiers
      .map(m => modMap[m.toLowerCase()])
      .filter(Boolean);

    const usingClause = macModifiers.length > 0 ? ` using {${macModifiers.join(", ")}}` : "";
    const lowerKey = key.toLowerCase();
    const keyCode = MAC_KEY_CODES[lowerKey];

    let script = "";
    if (keyCode !== undefined) {
      script = `tell application "System Events" to key code ${keyCode}${usingClause}`;
    } else if (key.length === 1) {
      const escaped = escapeAppleScriptString(key.toLowerCase());
      script = `tell application "System Events" to keystroke "${escaped}"${usingClause}`;
    } else {
      throw new Error(`Unsupported key for macOS desktopKeyPress: "${key}"`);
    }

    await runMacAppleScript(script);
    return { ok: true, key, modifiers };
  }

  throw new Error(`desktopKeyPress is not supported on platform: ${process.platform}`);
}

export async function desktopListWindows(params: DesktopListWindowsParams = {}): Promise<DesktopListWindowsResult> {
  const filter = (params.filter || "").trim();

  if (process.platform === "win32") {
    const args = ["windows"];
    if (filter) args.push(filter);
    const res = await runWindowsDesktopCommand<DesktopListWindowsResult>(args);
    return { ok: true, windows: res.windows || [] };
  }

  if (process.platform === "darwin") {
    try {
      const code = `
        var app = Application('System Events');
        var procs = app.processes.whose({ backgroundOnly: false })();
        var filter = ${JSON.stringify(filter.toLowerCase())};
        var res = [];
        for (var i = 0; i < procs.length; i++) {
          try {
            var p = procs[i];
            var pName = p.name();
            var pId = p.unixId();
            var ws = p.windows();
            for (var j = 0; j < ws.length; j++) {
              var w = ws[j];
              var title = w.name() || '';
              if (filter && !pName.toLowerCase().includes(filter) && !title.toLowerCase().includes(filter)) {
                continue;
              }
              var pos = w.position();
              var size = w.size();
              res.push({
                id: pId * 1000 + (j + 1),
                title: title,
                processName: pName,
                pid: pId,
                bounds: {
                  x: Math.round(pos[0] || 0),
                  y: Math.round(pos[1] || 0),
                  width: Math.round(size[0] || 0),
                  height: Math.round(size[1] || 0)
                }
              });
            }
          } catch (e) {}
        }
        JSON.stringify({ ok: true, windows: res });
      `;
      return await runMacJxa(code);
    } catch {
      return { ok: true, windows: [] };
    }
  }

  throw new Error(`desktopListWindows is not supported on platform: ${process.platform}`);
}

export async function desktopFocusWindow(params: DesktopFocusWindowParams): Promise<DesktopFocusWindowResult> {
  if (process.platform === "win32") {
    const args = ["focus"];
    if (params.id !== undefined) {
      args.push(String(params.id));
    } else if (params.title) {
      args.push(params.title);
      if (params.processName) args.push(params.processName);
    } else if (params.processName) {
      args.push("", params.processName);
    } else {
      throw new Error("Must provide id, title, or processName to focus a window.");
    }

    const res = await runWindowsDesktopCommand<DesktopFocusWindowResult>(args);
    return {
      ok: Boolean(res.ok),
      focused: Boolean(res.focused),
      window: res.window,
      error: res.error
    };
  }

  if (process.platform === "darwin") {
    if (params.processName) {
      const script = `tell application "${escapeAppleScriptString(params.processName)}" to activate`;
      await runMacAppleScript(script);
      return {
        ok: true,
        focused: true,
        window: { id: params.id || 0, title: params.title || "", processName: params.processName }
      };
    }

    if (params.title || params.id) {
      // Find matching window first
      const list = await desktopListWindows({ filter: params.title });
      const target = list.windows.find(w =>
        (params.id && w.id === params.id) ||
        (params.title && w.title.toLowerCase().includes(params.title.toLowerCase()))
      );

      if (!target) {
        return { ok: false, focused: false, error: "window not found" };
      }

      const script = target.pid
        ? `tell application "System Events" to set frontmost of first process whose unix id is ${target.pid} to true`
        : `tell application "${escapeAppleScriptString(target.processName)}" to activate`;

      await runMacAppleScript(script);
      return { ok: true, focused: true, window: target };
    }

    throw new Error("Must provide id, title, or processName to focus a window.");
  }

  throw new Error(`desktopFocusWindow is not supported on platform: ${process.platform}`);
}
