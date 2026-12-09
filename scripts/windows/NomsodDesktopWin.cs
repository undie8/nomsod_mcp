using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;

public class Program {
    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenWindowStation(string lpszWinSta, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetProcessWindowStation(IntPtr hWinSta);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenDesktop(string lpszDesktop, uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr OpenInputDesktop(uint dwFlags, bool fInherit, uint dwDesiredAccess);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool CloseDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool SetThreadDesktop(IntPtr hDesktop);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool GetUserObjectInformation(IntPtr hObj, int nIndex, byte[] pvInfo, uint nLength, out uint lpnLengthNeeded);

    [UnmanagedFunctionPointer(CallingConvention.StdCall)]
    public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern bool EnumDesktopWindows(IntPtr hDesktop, EnumWindowsProc lpfn, IntPtr lParam);

    [DllImport("user32.dll")]
    public static extern bool SetCursorPos(int X, int Y);

    [DllImport("user32.dll")]
    public static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    public static extern bool SetProcessDpiAwarenessContext(IntPtr value);

    [DllImport("user32.dll")]
    public static extern int GetSystemMetrics(int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern IntPtr GetDC(IntPtr hWnd);

    [DllImport("user32.dll", SetLastError = true)]
    public static extern int ReleaseDC(IntPtr hWnd, IntPtr hDC);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern IntPtr CreateCompatibleDC(IntPtr hdc);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern bool DeleteDC(IntPtr hdc);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern IntPtr CreateCompatibleBitmap(IntPtr hdc, int nWidth, int nHeight);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern IntPtr SelectObject(IntPtr hdc, IntPtr hgdiobj);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern bool DeleteObject(IntPtr hObject);

    [DllImport("gdi32.dll", SetLastError = true)]
    public static extern bool BitBlt(
        IntPtr hdcDest, int nXDest, int nYDest, int nWidth, int nHeight,
        IntPtr hdcSrc, int nXSrc, int nYSrc, uint dwRop);

    [DllImport("kernel32.dll")]
    public static extern uint WTSGetActiveConsoleSessionId();

    [DllImport("kernel32.dll")]
    public static extern IntPtr GetCurrentProcess();

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool GetExitCodeProcess(IntPtr hProcess, out uint lpExitCode);

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool CloseHandle(IntPtr hObject);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool OpenProcessToken(IntPtr ProcessHandle, uint DesiredAccess, out IntPtr TokenHandle);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool DuplicateTokenEx(
        IntPtr hExistingToken,
        uint dwDesiredAccess,
        IntPtr lpTokenAttributes,
        int ImpersonationLevel,
        int TokenType,
        out IntPtr phNewToken);

    [DllImport("advapi32.dll", SetLastError = true)]
    public static extern bool SetTokenInformation(
        IntPtr TokenHandle,
        int TokenInformationClass,
        ref uint TokenInformation,
        uint TokenInformationLength);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct STARTUPINFO {
        public int cb;
        public string lpReserved;
        public string lpDesktop;
        public string lpTitle;
        public int dwX;
        public int dwY;
        public int dwXSize;
        public int dwYSize;
        public int dwXCountChars;
        public int dwYCountChars;
        public int dwFillAttribute;
        public int dwFlags;
        public short wShowWindow;
        public short cbReserved2;
        public IntPtr lpReserved2;
        public IntPtr hStdInput;
        public IntPtr hStdOutput;
        public IntPtr hStdError;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct PROCESS_INFORMATION {
        public IntPtr hProcess;
        public IntPtr hThread;
        public uint dwProcessId;
        public uint dwThreadId;
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CreateProcessAsUser(
        IntPtr hToken,
        string lpApplicationName,
        StringBuilder lpCommandLine,
        IntPtr lpProcessAttributes,
        IntPtr lpThreadAttributes,
        bool bInheritHandles,
        uint dwCreationFlags,
        IntPtr lpEnvironment,
        string lpCurrentDirectory,
        ref STARTUPINFO lpStartupInfo,
        out PROCESS_INFORMATION lpProcessInformation);

    private static void EnableDpiAwareness() {
        try {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        } catch {}
        try {
            SetProcessDPIAware();
        } catch {}
    }

    [DllImport("user32.dll")]
    public static extern void mouse_event(uint dwFlags, uint dx, uint dy, uint dwData, int dwExtraInfo);

    [DllImport("user32.dll")]
    public static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    public static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    public static extern IntPtr GetWindow(IntPtr hWnd, uint uCmd);

    [DllImport("user32.dll")]
    public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("kernel32.dll")]
    public static extern uint GetCurrentThreadId();

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern bool TerminateProcess(IntPtr hProcess, uint uExitCode);

    [DllImport("user32.dll")]
    public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [StructLayout(LayoutKind.Sequential)]
    public struct POINT { public int X; public int Y; }

    [DllImport("user32.dll")]
    public static extern bool GetCursorPos(out POINT lpPoint);

    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left; public int Top; public int Right; public int Bottom; }

    [DllImport("user32.dll")]
    public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    public static extern bool IsWindowVisible(IntPtr hWnd);

    [StructLayout(LayoutKind.Sequential)]
    public struct INPUT {
        public uint type;
        public MOUSEKEYBDHARDWAREINPUT mi;
    }

    [StructLayout(LayoutKind.Explicit)]
    public struct MOUSEKEYBDHARDWAREINPUT {
        [FieldOffset(0)] public MOUSEINPUT mi;
        [FieldOffset(0)] public KEYBDINPUT ki;
        [FieldOffset(0)] public HARDWAREINPUT hi;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct MOUSEINPUT {
        public int dx;
        public int dy;
        public uint mouseData;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct KEYBDINPUT {
        public ushort wVk;
        public ushort wScan;
        public uint dwFlags;
        public uint time;
        public IntPtr dwExtraInfo;
    }

    [StructLayout(LayoutKind.Sequential)]
    public struct HARDWAREINPUT {
        public uint uMsg;
        public ushort wParamL;
        public ushort wParamH;
    }

    [DllImport("user32.dll", SetLastError = true)]
    public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);

    public const uint INPUT_KEYBOARD = 1;
    public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
    public const uint KEYEVENTF_KEYUP = 0x0002;
    public const uint KEYEVENTF_UNICODE = 0x0004;

    public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
    public const uint MOUSEEVENTF_LEFTUP = 0x0004;
    public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
    public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
    public const uint MOUSEEVENTF_MIDDLEDOWN = 0x0020;
    public const uint MOUSEEVENTF_MIDDLEUP = 0x0040;

    public const int SW_RESTORE = 9;
    public const uint GW_OWNER = 4;

    public const int UOI_NAME = 2;
    public const uint DESKTOP_ALL = 0x01FF;
    public const uint DESKTOP_READ_ENUM = 0x0041;
    public const uint GENERIC_ALL = 0x10000000;
    public const int ERROR_ACCESS_DENIED = 5;

    public const int SM_CXSCREEN = 0;
    public const int SM_CYSCREEN = 1;
    public const int SM_XVIRTUALSCREEN = 76;
    public const int SM_YVIRTUALSCREEN = 77;
    public const int SM_CXVIRTUALSCREEN = 78;
    public const int SM_CYVIRTUALSCREEN = 79;

    public const uint SRCCOPY_CAPTUREBLT = 0x40CC0020;

    public const uint TOKEN_ALL_ACCESS = 0x000F01FF;
    public const uint MAXIMUM_ALLOWED = 0x02000000;
    public const int SecurityImpersonation = 2;
    public const int TokenPrimary = 1;
    public const int TokenSessionId = 12;
    public const uint CREATE_NO_WINDOW = 0x08000000;
    public const uint WAIT_TIMEOUT = 0x00000102;

    public static IntPtr ActiveDesktop = IntPtr.Zero;
    public static string ActiveDesktopName = "Default";
    public static bool IsSecureDesktop = false;
    public static bool SecureDesktopBlocked = false;
    public static int SecureDesktopWin32Error = 0;
    public static string OutputJsonPath = null;

    private static void EmitJson(string json) {
        if (!string.IsNullOrEmpty(OutputJsonPath)) {
            try {
                File.WriteAllText(OutputJsonPath, json + "\n", new UTF8Encoding(false));
            } catch {}
        }
        Console.WriteLine(json);
    }

    private static string GetDesktopName(IntPtr hDesk) {
        if (hDesk == IntPtr.Zero) return "";
        try {
            uint needed;
            GetUserObjectInformation(hDesk, UOI_NAME, null, 0, out needed);
            if (needed == 0 || needed > 4096) return "";
            byte[] buf = new byte[needed];
            if (GetUserObjectInformation(hDesk, UOI_NAME, buf, needed, out needed)) {
                string raw = Encoding.Unicode.GetString(buf, 0, (int)needed);
                int nul = raw.IndexOf('\0');
                return nul >= 0 ? raw.Substring(0, nul) : raw;
            }
        } catch {}
        return "";
    }

    public static void AttachToActiveDesktop() {
        try {
            IntPtr hWinsta = OpenWindowStation("winsta0", false, GENERIC_ALL);
            if (hWinsta != IntPtr.Zero) {
                SetProcessWindowStation(hWinsta);
            }

            IntPtr hInput = OpenInputDesktop(0, false, DESKTOP_ALL);
            if (hInput == IntPtr.Zero) {
                int err = Marshal.GetLastWin32Error();
                if (err == ERROR_ACCESS_DENIED) {
                    // Retry with minimal read/enum access in case full access is restricted on Default;
                    // on Winlogon (UAC / Lock Screen) non-SYSTEM processes still receive ACCESS_DENIED.
                    hInput = OpenInputDesktop(0, false, DESKTOP_READ_ENUM);
                    if (hInput == IntPtr.Zero) {
                        err = Marshal.GetLastWin32Error();
                        if (err == ERROR_ACCESS_DENIED) {
                            SecureDesktopBlocked = true;
                            SecureDesktopWin32Error = err;
                            return;
                        }
                    }
                }
            }

            if (hInput != IntPtr.Zero) {
                SetThreadDesktop(hInput);
                ActiveDesktop = hInput;
                string name = GetDesktopName(hInput);
                if (!string.IsNullOrEmpty(name)) {
                    ActiveDesktopName = name;
                    IsSecureDesktop = !string.Equals(name, "Default", StringComparison.OrdinalIgnoreCase);
                }
                return;
            }

            // Fallback when OpenInputDesktop is unavailable (e.g., disconnected session)
            IntPtr hDesk = OpenDesktop("Default", 0, false, GENERIC_ALL);
            if (hDesk != IntPtr.Zero) {
                SetThreadDesktop(hDesk);
                ActiveDesktop = hDesk;
                ActiveDesktopName = "Default";
                IsSecureDesktop = false;
            }
        } catch {}
    }

    public static string EscapeJson(string s) {
        if (s == null) return "";
        StringBuilder sb = new StringBuilder(s.Length + 8);
        foreach (char c in s) {
            switch (c) {
                case '\\': sb.Append("\\\\"); break;
                case '"': sb.Append("\\\""); break;
                case '\r': sb.Append("\\r"); break;
                case '\n': sb.Append("\\n"); break;
                case '\t': sb.Append("\\t"); break;
                case '\b': sb.Append("\\b"); break;
                case '\f': sb.Append("\\f"); break;
                default:
                    if (c < 0x20) {
                        sb.AppendFormat("\\u{0:x4}", (int)c);
                    } else {
                        sb.Append(c);
                    }
                    break;
            }
        }
        return sb.ToString();
    }

    private static string QuoteWinArg(string arg) {
        if (arg == null) return "\"\"";
        if (arg.Length == 0) return "\"\"";
        bool needsQuotes = false;
        foreach (char c in arg) {
            if (c == ' ' || c == '\t' || c == '"') {
                needsQuotes = true;
                break;
            }
        }
        if (!needsQuotes) return arg;
        StringBuilder sb = new StringBuilder();
        sb.Append('"');
        int backslashes = 0;
        foreach (char c in arg) {
            if (c == '\\') {
                backslashes++;
            } else if (c == '"') {
                sb.Append('\\', backslashes * 2 + 1);
                sb.Append('"');
                backslashes = 0;
            } else {
                if (backslashes > 0) {
                    sb.Append('\\', backslashes);
                    backslashes = 0;
                }
                sb.Append(c);
            }
        }
        if (backslashes > 0) {
            sb.Append('\\', backslashes * 2);
        }
        sb.Append('"');
        return sb.ToString();
    }

    private static int RunInActiveConsoleSession(string[] subArgs) {
        if (subArgs.Length < 2) {
            EmitJson("{\"ok\":false,\"error\":\"usage: session-run <resultJsonPath> <command> [args...]\"}");
            return 1;
        }
        string resultPath = subArgs[0];
        uint sessionId = WTSGetActiveConsoleSessionId();
        if (sessionId == 0xFFFFFFFF) {
            EmitJson("{\"ok\":false,\"error\":\"No active Windows console session found.\"}");
            return 1;
        }

        IntPtr hToken = IntPtr.Zero;
        IntPtr hDupToken = IntPtr.Zero;
        PROCESS_INFORMATION pi = new PROCESS_INFORMATION();

        try {
            if (!OpenProcessToken(GetCurrentProcess(), TOKEN_ALL_ACCESS, out hToken)) {
                int err = Marshal.GetLastWin32Error();
                EmitJson(string.Format("{{\"ok\":false,\"error\":\"OpenProcessToken failed (win32={0})\"}}", err));
                return 1;
            }
            if (!DuplicateTokenEx(hToken, MAXIMUM_ALLOWED, IntPtr.Zero, SecurityImpersonation, TokenPrimary, out hDupToken)) {
                int err = Marshal.GetLastWin32Error();
                EmitJson(string.Format("{{\"ok\":false,\"error\":\"DuplicateTokenEx failed (win32={0})\"}}", err));
                return 1;
            }
            uint sid = sessionId;
            if (!SetTokenInformation(hDupToken, TokenSessionId, ref sid, (uint)Marshal.SizeOf(typeof(uint)))) {
                int err = Marshal.GetLastWin32Error();
                EmitJson(string.Format("{{\"ok\":false,\"error\":\"SetTokenInformation(TokenSessionId={0}) failed (win32={1})\"}}", sid, err));
                return 1;
            }

            string selfExe = Assembly.GetExecutingAssembly().Location;
            List<string> cmdParts = new List<string>();
            cmdParts.Add(QuoteWinArg(selfExe));
            cmdParts.Add("--out-file");
            cmdParts.Add(QuoteWinArg(resultPath));
            for (int i = 1; i < subArgs.Length; i++) {
                cmdParts.Add(QuoteWinArg(subArgs[i]));
            }
            string fullCmd = string.Join(" ", cmdParts.ToArray());

            try {
                if (File.Exists(resultPath)) File.Delete(resultPath);
            } catch {}

            bool launched = false;
            int lastErr = 0;
            string[] desktops = new string[] { "winsta0\\winlogon", "winsta0\\default" };
            foreach (string desktopName in desktops) {
                STARTUPINFO si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                si.lpDesktop = desktopName;
                StringBuilder cmdLine = new StringBuilder(fullCmd);
                if (CreateProcessAsUser(
                    hDupToken,
                    selfExe,
                    cmdLine,
                    IntPtr.Zero,
                    IntPtr.Zero,
                    false,
                    CREATE_NO_WINDOW,
                    IntPtr.Zero,
                    Path.GetDirectoryName(selfExe),
                    ref si,
                    out pi
                )) {
                    launched = true;
                    break;
                }
                lastErr = Marshal.GetLastWin32Error();
            }

            if (!launched) {
                EmitJson(string.Format("{{\"ok\":false,\"error\":\"CreateProcessAsUser failed (session={0}, win32={1})\"}}", sessionId, lastErr));
                return 1;
            }

            uint waitRes = WaitForSingleObject(pi.hProcess, 12000);
            if (waitRes == WAIT_TIMEOUT) {
                TerminateProcess(pi.hProcess, 1);
                EmitJson("{\"ok\":false,\"error\":\"Timed out waiting for active-session desktop helper.\"}");
                return 1;
            }

            if (File.Exists(resultPath)) {
                string childJson = File.ReadAllText(resultPath, Encoding.UTF8).Trim();
                if (!string.IsNullOrEmpty(childJson)) {
                    EmitJson(childJson);
                    return 0;
                }
            }

            uint exitCode = 1;
            GetExitCodeProcess(pi.hProcess, out exitCode);
            EmitJson(string.Format("{{\"ok\":false,\"error\":\"Active-session helper exited without output (code={0})\"}}", exitCode));
            return 1;
        } finally {
            if (pi.hThread != IntPtr.Zero) CloseHandle(pi.hThread);
            if (pi.hProcess != IntPtr.Zero) CloseHandle(pi.hProcess);
            if (hDupToken != IntPtr.Zero) CloseHandle(hDupToken);
            if (hToken != IntPtr.Zero) CloseHandle(hToken);
        }
    }

    private static Bitmap CaptureDesktopBitmap(int originX, int originY, int width, int height) {
        IntPtr hdcScreen = IntPtr.Zero;
        IntPtr hdcMem = IntPtr.Zero;
        IntPtr hBitmap = IntPtr.Zero;
        IntPtr hOld = IntPtr.Zero;
        try {
            hdcScreen = GetDC(IntPtr.Zero);
            if (hdcScreen == IntPtr.Zero) {
                throw new InvalidOperationException("GetDC(NULL) failed (win32=" + Marshal.GetLastWin32Error() + ")");
            }
            hdcMem = CreateCompatibleDC(hdcScreen);
            if (hdcMem == IntPtr.Zero) {
                throw new InvalidOperationException("CreateCompatibleDC failed (win32=" + Marshal.GetLastWin32Error() + ")");
            }
            hBitmap = CreateCompatibleBitmap(hdcScreen, width, height);
            if (hBitmap == IntPtr.Zero) {
                throw new InvalidOperationException("CreateCompatibleBitmap failed (win32=" + Marshal.GetLastWin32Error() + ")");
            }
            hOld = SelectObject(hdcMem, hBitmap);
            bool bltOk = BitBlt(hdcMem, 0, 0, width, height, hdcScreen, originX, originY, SRCCOPY_CAPTUREBLT);
            if (!bltOk) {
                throw new InvalidOperationException("BitBlt failed (win32=" + Marshal.GetLastWin32Error() + ")");
            }
            SelectObject(hdcMem, hOld);
            hOld = IntPtr.Zero;

            using (Bitmap tmp = Image.FromHbitmap(hBitmap)) {
                return new Bitmap(tmp);
            }
        } finally {
            if (hOld != IntPtr.Zero && hdcMem != IntPtr.Zero) SelectObject(hdcMem, hOld);
            if (hBitmap != IntPtr.Zero) DeleteObject(hBitmap);
            if (hdcMem != IntPtr.Zero) DeleteDC(hdcMem);
            if (hdcScreen != IntPtr.Zero) ReleaseDC(IntPtr.Zero, hdcScreen);
        }
    }

    private static int HandleScreenshot(string[] args) {
        if (args.Length < 2) {
            EmitJson("{\"ok\":false,\"error\":\"usage: screenshot <outPath> [screenMode] [format] [maxEdge] [quality]\"}");
            return 1;
        }
        string outPath = args[1];
        string screenMode = args.Length >= 3 && !string.IsNullOrEmpty(args[2]) ? args[2].ToLowerInvariant() : "primary";
        string format = args.Length >= 4 && !string.IsNullOrEmpty(args[3]) ? args[3].ToLowerInvariant() : "png";
        int maxEdge = 0;
        if (args.Length >= 5) int.TryParse(args[4], out maxEdge);
        int quality = 82;
        if (args.Length >= 6) int.TryParse(args[5], out quality);
        if (quality < 1) quality = 1;
        if (quality > 100) quality = 100;

        int originX = 0;
        int originY = 0;
        int width;
        int height;
        if (screenMode == "virtual") {
            originX = GetSystemMetrics(SM_XVIRTUALSCREEN);
            originY = GetSystemMetrics(SM_YVIRTUALSCREEN);
            width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        } else {
            width = GetSystemMetrics(SM_CXSCREEN);
            height = GetSystemMetrics(SM_CYSCREEN);
        }

        if (width <= 0 || height <= 0) {
            EmitJson(string.Format("{{\"ok\":false,\"error\":\"Invalid screen bounds ({0}x{1}) on desktop '{2}'\"}}", width, height, EscapeJson(ActiveDesktopName)));
            return 1;
        }

        string parentDir = Path.GetDirectoryName(outPath);
        if (!string.IsNullOrEmpty(parentDir) && !Directory.Exists(parentDir)) {
            Directory.CreateDirectory(parentDir);
        }

        Bitmap srcBmp = null;
        Bitmap outBmp = null;
        try {
            srcBmp = CaptureDesktopBitmap(originX, originY, width, height);
            int outW = width;
            int outH = height;
            if (maxEdge > 0 && Math.Max(outW, outH) > maxEdge) {
                double ratio = (double)maxEdge / (double)Math.Max(outW, outH);
                outW = Math.Max(1, (int)Math.Round(outW * ratio));
                outH = Math.Max(1, (int)Math.Round(outH * ratio));
            }
            if (outW != width || outH != height) {
                outBmp = new Bitmap(outW, outH);
                using (Graphics g = Graphics.FromImage(outBmp)) {
                    g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    g.DrawImage(srcBmp, 0, 0, outW, outH);
                }
            } else {
                outBmp = srcBmp;
            }

            if (format == "jpeg" || format == "jpg") {
                ImageCodecInfo jpegCodec = null;
                foreach (ImageCodecInfo codec in ImageCodecInfo.GetImageEncoders()) {
                    if (string.Equals(codec.MimeType, "image/jpeg", StringComparison.OrdinalIgnoreCase)) {
                        jpegCodec = codec;
                        break;
                    }
                }
                if (jpegCodec != null) {
                    using (EncoderParameters encParams = new EncoderParameters(1))
                    using (EncoderParameter encParam = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, (long)quality)) {
                        encParams.Param[0] = encParam;
                        outBmp.Save(outPath, jpegCodec, encParams);
                    }
                } else {
                    outBmp.Save(outPath, ImageFormat.Jpeg);
                }
            } else {
                outBmp.Save(outPath, ImageFormat.Png);
            }

            EmitJson(string.Format(
                "{{\"ok\":true,\"outputPath\":\"{0}\",\"desktopName\":\"{1}\",\"secureDesktop\":{2},\"originX\":{3},\"originY\":{4},\"desktopWidth\":{5},\"desktopHeight\":{6},\"imageWidth\":{7},\"imageHeight\":{8}}}",
                EscapeJson(outPath),
                EscapeJson(ActiveDesktopName),
                IsSecureDesktop ? "true" : "false",
                originX,
                originY,
                width,
                height,
                outW,
                outH
            ));
            return 0;
        } finally {
            if (outBmp != null && !object.ReferenceEquals(outBmp, srcBmp)) outBmp.Dispose();
            if (srcBmp != null) srcBmp.Dispose();
        }
    }

    public static void SendUnicodeText(string text) {
        if (string.IsNullOrEmpty(text)) return;
        INPUT[] inputs = new INPUT[text.Length * 2];
        int idx = 0;
        foreach (char c in text) {
            inputs[idx].type = INPUT_KEYBOARD;
            inputs[idx].mi.ki.wVk = 0;
            inputs[idx].mi.ki.wScan = (ushort)c;
            inputs[idx].mi.ki.dwFlags = KEYEVENTF_UNICODE;
            idx++;

            inputs[idx].type = INPUT_KEYBOARD;
            inputs[idx].mi.ki.wVk = 0;
            inputs[idx].mi.ki.wScan = (ushort)c;
            inputs[idx].mi.ki.dwFlags = KEYEVENTF_UNICODE | KEYEVENTF_KEYUP;
            idx++;
        }
        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != (uint)inputs.Length) {
            int err = Marshal.GetLastWin32Error();
            throw new Exception("SendInput failed (sent=" + sent + "/" + inputs.Length + ", win32=" + err + ")");
        }
    }

    public static ushort ResolveVk(string key) {
        switch (key.ToLowerInvariant()) {
            case "enter": case "return": return 0x0D;
            case "tab": return 0x09;
            case "escape": case "esc": return 0x1B;
            case "backspace": return 0x08;
            case "delete": case "del": return 0x2E;
            case "space": return 0x20;
            case "left": return 0x25;
            case "up": return 0x26;
            case "right": return 0x27;
            case "down": return 0x28;
            case "pageup": return 0x21;
            case "pagedown": return 0x22;
            case "home": return 0x24;
            case "end": return 0x23;
            case "f1": return 0x70;
            case "f2": return 0x71;
            case "f3": return 0x72;
            case "f4": return 0x73;
            case "f5": return 0x74;
            case "f6": return 0x75;
            case "f7": return 0x76;
            case "f8": return 0x77;
            case "f9": return 0x78;
            case "f10": return 0x79;
            case "f11": return 0x7A;
            case "f12": return 0x7B;
            default:
                if (key.Length == 1) {
                    char c = char.ToUpperInvariant(key[0]);
                    if (c >= 'A' && c <= 'Z') return (ushort)c;
                    if (c >= '0' && c <= '9') return (ushort)c;
                }
                return 0;
        }
    }

    public static ushort ResolveMod(string mod) {
        switch (mod.ToLowerInvariant()) {
            case "ctrl": case "control": return 0x11;
            case "alt": case "menu": return 0x12;
            case "shift": return 0x10;
            case "cmd": case "meta": case "win": return 0x5B;
            default: return 0;
        }
    }

    public static void SendKey(string key, string[] modifiers) {
        ushort vk = ResolveVk(key);
        if (vk == 0 && key.Length > 0) {
            SendUnicodeText(key);
            return;
        }

        List<ushort> mods = new List<ushort>();
        if (modifiers != null) {
            foreach (var m in modifiers) {
                ushort modVk = ResolveMod(m);
                if (modVk != 0) mods.Add(modVk);
            }
        }

        int count = mods.Count * 2 + 2;
        INPUT[] inputs = new INPUT[count];
        int idx = 0;

        foreach (var m in mods) {
            inputs[idx].type = INPUT_KEYBOARD;
            inputs[idx].mi.ki.wVk = m;
            inputs[idx].mi.ki.dwFlags = 0;
            idx++;
        }

        inputs[idx].type = INPUT_KEYBOARD;
        inputs[idx].mi.ki.wVk = vk;
        inputs[idx].mi.ki.dwFlags = 0;
        idx++;

        inputs[idx].type = INPUT_KEYBOARD;
        inputs[idx].mi.ki.wVk = vk;
        inputs[idx].mi.ki.dwFlags = KEYEVENTF_KEYUP;
        idx++;

        for (int i = mods.Count - 1; i >= 0; i--) {
            inputs[idx].type = INPUT_KEYBOARD;
            inputs[idx].mi.ki.wVk = mods[i];
            inputs[idx].mi.ki.dwFlags = KEYEVENTF_KEYUP;
            idx++;
        }

        uint sent = SendInput((uint)inputs.Length, inputs, Marshal.SizeOf(typeof(INPUT)));
        if (sent != (uint)inputs.Length) {
            int err = Marshal.GetLastWin32Error();
            throw new Exception("SendInput failed (sent=" + sent + "/" + inputs.Length + ", win32=" + err + ")");
        }
    }

    public static void FocusWindow(IntPtr hWnd) {
        if (IsIconic(hWnd)) {
            ShowWindow(hWnd, SW_RESTORE);
        }
        IntPtr fgWnd = GetForegroundWindow();
        uint fgProcId;
        uint fgThread = GetWindowThreadProcessId(fgWnd, out fgProcId);
        uint curThread = GetCurrentThreadId();
        if (fgThread != 0 && fgThread != curThread) {
            AttachThreadInput(curThread, fgThread, true);
            SetForegroundWindow(hWnd);
            BringWindowToTop(hWnd);
            AttachThreadInput(curThread, fgThread, false);
        } else {
            SetForegroundWindow(hWnd);
            BringWindowToTop(hWnd);
        }
    }

    public static int Main(string[] rawArgs) {
        Console.OutputEncoding = Encoding.UTF8;

        string[] args = rawArgs;
        if (args.Length >= 3 && string.Equals(args[0], "--out-file", StringComparison.OrdinalIgnoreCase)) {
            OutputJsonPath = args[1];
            string[] shifted = new string[args.Length - 2];
            Array.Copy(args, 2, shifted, 0, shifted.Length);
            args = shifted;
        }

        if (args.Length == 0) {
            EmitJson("{\"ok\":false,\"error\":\"no command specified\"}");
            return 1;
        }

        string cmd = args[0].ToLowerInvariant();

        if (cmd == "session-run") {
            string[] subArgs = new string[args.Length - 1];
            Array.Copy(args, 1, subArgs, 0, subArgs.Length);
            return RunInActiveConsoleSession(subArgs);
        }

        // Attach to the active input desktop BEFORE DPI awareness or any GDI/USER calls,
        // because SetThreadDesktop fails once a thread owns USER objects or hooks.
        AttachToActiveDesktop();

        if (SecureDesktopBlocked) {
            EmitJson(string.Format(
                "{{\"ok\":false,\"secureDesktopBlocked\":true,\"win32Error\":{0},\"error\":\"Active input desktop is Windows Secure Desktop (UAC or Lock Screen) and cannot be accessed by a non-SYSTEM process.\"}}",
                SecureDesktopWin32Error
            ));
            return 0;
        }

        EnableDpiAwareness();

        try {
            if (cmd == "screenshot") {
                return HandleScreenshot(args);
            }

            if (cmd == "pos") {
                POINT pt;
                GetCursorPos(out pt);
                EmitJson(string.Format(
                    "{{\"ok\":true,\"x\":{0},\"y\":{1},\"desktopName\":\"{2}\",\"secureDesktop\":{3}}}",
                    pt.X, pt.Y, EscapeJson(ActiveDesktopName), IsSecureDesktop ? "true" : "false"
                ));
                return 0;
            }

            if (cmd == "move") {
                if (args.Length < 3) {
                    EmitJson("{\"ok\":false,\"error\":\"usage: move <x> <y>\"}");
                    return 1;
                }
                int x = int.Parse(args[1]);
                int y = int.Parse(args[2]);
                SetCursorPos(x, y);
                EmitJson(string.Format(
                    "{{\"ok\":true,\"x\":{0},\"y\":{1},\"desktopName\":\"{2}\",\"secureDesktop\":{3}}}",
                    x, y, EscapeJson(ActiveDesktopName), IsSecureDesktop ? "true" : "false"
                ));
                return 0;
            }

            if (cmd == "click") {
                POINT pt;
                GetCursorPos(out pt);
                int x = pt.X;
                int y = pt.Y;
                string button = "left";
                bool isDouble = false;

                if (args.Length >= 3 && int.TryParse(args[1], out x) && int.TryParse(args[2], out y)) {
                    SetCursorPos(x, y);
                    if (args.Length >= 4) button = args[3].ToLowerInvariant();
                    if (args.Length >= 5) bool.TryParse(args[4], out isDouble);
                } else if (args.Length >= 2) {
                    button = args[1].ToLowerInvariant();
                    if (args.Length >= 3) bool.TryParse(args[2], out isDouble);
                }

                uint down = MOUSEEVENTF_LEFTDOWN;
                uint up = MOUSEEVENTF_LEFTUP;
                if (button == "right") { down = MOUSEEVENTF_RIGHTDOWN; up = MOUSEEVENTF_RIGHTUP; }
                else if (button == "middle") { down = MOUSEEVENTF_MIDDLEDOWN; up = MOUSEEVENTF_MIDDLEUP; }

                mouse_event(down, 0, 0, 0, 0);
                mouse_event(up, 0, 0, 0, 0);

                if (isDouble) {
                    System.Threading.Thread.Sleep(50);
                    mouse_event(down, 0, 0, 0, 0);
                    mouse_event(up, 0, 0, 0, 0);
                }

                EmitJson(string.Format(
                    "{{\"ok\":true,\"x\":{0},\"y\":{1},\"button\":\"{2}\",\"double\":{3},\"desktopName\":\"{4}\",\"secureDesktop\":{5}}}",
                    x, y, EscapeJson(button), isDouble ? "true" : "false", EscapeJson(ActiveDesktopName), IsSecureDesktop ? "true" : "false"
                ));
                return 0;
            }

            if (cmd == "type") {
                if (args.Length < 2) {
                    EmitJson("{\"ok\":false,\"error\":\"usage: type <text>\"}");
                    return 1;
                }
                string text = args[1];
                SendUnicodeText(text);
                EmitJson(string.Format(
                    "{{\"ok\":true,\"text\":\"{0}\",\"length\":{1},\"desktopName\":\"{2}\",\"secureDesktop\":{3}}}",
                    EscapeJson(text), text.Length, EscapeJson(ActiveDesktopName), IsSecureDesktop ? "true" : "false"
                ));
                return 0;
            }

            if (cmd == "key") {
                if (args.Length < 2) {
                    EmitJson("{\"ok\":false,\"error\":\"usage: key <key> [modifiers]\"}");
                    return 1;
                }
                string key = args[1];
                string[] mods = args.Length >= 3 && !string.IsNullOrEmpty(args[2])
                    ? args[2].Split(new char[] { ',', '+', ' ' }, StringSplitOptions.RemoveEmptyEntries)
                    : new string[0];
                SendKey(key, mods);
                EmitJson(string.Format(
                    "{{\"ok\":true,\"key\":\"{0}\",\"desktopName\":\"{1}\",\"secureDesktop\":{2}}}",
                    EscapeJson(key), EscapeJson(ActiveDesktopName), IsSecureDesktop ? "true" : "false"
                ));
                return 0;
            }

            if (cmd == "windows") {
                string filter = args.Length >= 2 ? args[1].ToLowerInvariant() : "";
                List<string> jsonItems = new List<string>();

                EnumDesktopWindows(ActiveDesktop, (hWnd, lParam) => {
                    if (!IsWindowVisible(hWnd)) return true;

                    StringBuilder sb = new StringBuilder(512);
                    int len = GetWindowText(hWnd, sb, 512);
                    if (len == 0) return true;
                    string title = sb.ToString().Trim();
                    if (string.IsNullOrEmpty(title)) return true;
                    if (title == "Default IME" || title == "MSCTFIME UI" || title == "CiceroUIWndFrame") return true;

                    RECT rect;
                    GetWindowRect(hWnd, out rect);
                    int width = rect.Right - rect.Left;
                    int height = rect.Bottom - rect.Top;
                    if (width <= 10 || height <= 10) return true;

                    IntPtr owner = GetWindow(hWnd, GW_OWNER);
                    if (owner != IntPtr.Zero) return true;

                    uint pid;
                    GetWindowThreadProcessId(hWnd, out pid);
                    string processName = "";
                    try {
                        var p = Process.GetProcessById((int)pid);
                        processName = p.ProcessName;
                    } catch {}

                    if (!string.IsNullOrEmpty(filter)) {
                        if (!title.ToLowerInvariant().Contains(filter) && !processName.ToLowerInvariant().Contains(filter)) {
                            return true;
                        }
                    }

                    string item = string.Format(
                        "{{\"id\":{0},\"title\":\"{1}\",\"processName\":\"{2}\",\"pid\":{3},\"bounds\":{{\"x\":{4},\"y\":{5},\"width\":{6},\"height\":{7}}}}}",
                        hWnd.ToInt64(),
                        EscapeJson(title),
                        EscapeJson(processName),
                        pid,
                        rect.Left,
                        rect.Top,
                        width,
                        height
                    );
                    jsonItems.Add(item);
                    return true;
                }, IntPtr.Zero);

                EmitJson(string.Format(
                    "{{\"ok\":true,\"desktopName\":\"{0}\",\"secureDesktop\":{1},\"windows\":[{2}]}}",
                    EscapeJson(ActiveDesktopName),
                    IsSecureDesktop ? "true" : "false",
                    string.Join(",", jsonItems.ToArray())
                ));
                return 0;
            }

            if (cmd == "focus") {
                long targetId = 0;
                string targetTitle = "";
                string targetProc = "";

                if (args.Length >= 2) {
                    if (!long.TryParse(args[1], out targetId)) {
                        targetTitle = args[1].ToLowerInvariant();
                    }
                }
                if (args.Length >= 3) {
                    targetProc = args[2].ToLowerInvariant();
                }

                IntPtr foundHwnd = IntPtr.Zero;
                string foundTitle = "";
                string foundProc = "";

                EnumDesktopWindows(ActiveDesktop, (hWnd, lParam) => {
                    if (!IsWindowVisible(hWnd)) return true;

                    StringBuilder sb = new StringBuilder(512);
                    int len = GetWindowText(hWnd, sb, 512);
                    if (len == 0) return true;
                    string title = sb.ToString().Trim();
                    if (string.IsNullOrEmpty(title)) return true;
                    if (title == "Default IME" || title == "MSCTFIME UI" || title == "CiceroUIWndFrame") return true;

                    uint pid;
                    GetWindowThreadProcessId(hWnd, out pid);
                    string processName = "";
                    try {
                        var p = Process.GetProcessById((int)pid);
                        processName = p.ProcessName;
                    } catch {}

                    if (targetId != 0 && hWnd.ToInt64() == targetId) {
                        foundHwnd = hWnd;
                        foundTitle = title;
                        foundProc = processName;
                        return false;
                    }

                    if (!string.IsNullOrEmpty(targetTitle) && title.ToLowerInvariant().Contains(targetTitle)) {
                        foundHwnd = hWnd;
                        foundTitle = title;
                        foundProc = processName;
                        return false;
                    }

                    if (!string.IsNullOrEmpty(targetProc) && processName.ToLowerInvariant().Contains(targetProc)) {
                        foundHwnd = hWnd;
                        foundTitle = title;
                        foundProc = processName;
                        return false;
                    }

                    return true;
                }, IntPtr.Zero);

                if (foundHwnd != IntPtr.Zero) {
                    FocusWindow(foundHwnd);
                    EmitJson(string.Format(
                        "{{\"ok\":true,\"focused\":true,\"desktopName\":\"{0}\",\"secureDesktop\":{1},\"window\":{{\"id\":{2},\"title\":\"{3}\",\"processName\":\"{4}\"}}}}",
                        EscapeJson(ActiveDesktopName),
                        IsSecureDesktop ? "true" : "false",
                        foundHwnd.ToInt64(),
                        EscapeJson(foundTitle),
                        EscapeJson(foundProc)
                    ));
                    return 0;
                }

                EmitJson("{\"ok\":false,\"focused\":false,\"error\":\"window not found\"}");
                return 0;
            }

            EmitJson(string.Format("{{\"ok\":false,\"error\":\"unknown command: {0}\"}}", EscapeJson(cmd)));
            return 1;
        } catch (Exception ex) {
            EmitJson(string.Format("{{\"ok\":false,\"error\":\"{0}\"}}", EscapeJson(ex.Message)));
            return 1;
        }
    }
}
