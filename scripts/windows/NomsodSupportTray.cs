using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

namespace NomsodSupportLauncher
{
    internal sealed class LauncherConfig
    {
        public string NodeExe = "";
        public string WsUrl = "wss://mcp.nomsod.net/agent";
        public string TaskName = "";
        public string SessionType = "interactive";
        public string WorkDir = "";
        public string TmpDir = "";
        public string ProfilesDir = "";
    }

    internal static class JsonMini
    {
        public static string GetString(string json, string key, string fallback)
        {
            if (string.IsNullOrEmpty(json) || string.IsNullOrEmpty(key)) return fallback;
            var pattern = "\"" + Regex.Escape(key) + "\"\\s*:\\s*\"((?:\\\\.|[^\"\\\\])*)\"";
            var m = Regex.Match(json, pattern);
            if (!m.Success) return fallback;
            try
            {
                return Regex.Unescape(m.Groups[1].Value);
            }
            catch
            {
                return m.Groups[1].Value;
            }
        }
    }

    internal sealed class SupportSupervisor
    {
        public const int ApplyUpdateExitCode = 75;

        private readonly LauncherConfig cfg;
        private readonly object procLock = new object();
        private readonly object logLock = new object();
        private Process childProcess;
        private volatile bool stopRequested = false;
        private volatile bool restartRequested = false;
        private string initialRedeemToken;
        private Thread workerThread;

        public event Action StatusChanged;
        public event Action SupervisorExited;

        public string CurrentState { get; private set; }
        public string CurrentVersion { get; private set; }
        public string CurrentLabel { get; private set; }

        public SupportSupervisor(LauncherConfig config, string redeemToken)
        {
            cfg = config;
            initialRedeemToken = redeemToken;
            CurrentState = "Starting...";
            CurrentVersion = ReadAppVersion();
            CurrentLabel = Environment.MachineName;
        }

        public void Start()
        {
            workerThread = new Thread(RunLoop);
            workerThread.IsBackground = true;
            workerThread.Start();
        }

        public void RequestRestart()
        {
            LogEvent("User requested restart");
            restartRequested = true;
            KillChild();
        }

        public void RequestStop()
        {
            LogEvent("User requested stop");
            stopRequested = true;
            KillChild();
        }

        public string ReadAppVersion()
        {
            try
            {
                var verPath = Path.Combine(Path.Combine(cfg.WorkDir, "app"), "VERSION");
                if (File.Exists(verPath))
                {
                    var v = File.ReadAllText(verPath, Encoding.UTF8).Trim();
                    if (!string.IsNullOrEmpty(v)) return v;
                }
            }
            catch { }
            return "unknown";
        }

        public void RefreshStatusFromDisk()
        {
            CurrentVersion = ReadAppVersion();
            try
            {
                var statusPath = Path.Combine(cfg.TmpDir, "status.json");
                if (File.Exists(statusPath))
                {
                    var text = File.ReadAllText(statusPath, Encoding.UTF8);
                    var st = JsonMini.GetString(text, "state", "");
                    var lbl = JsonMini.GetString(text, "label", "");
                    if (!string.IsNullOrEmpty(st)) CurrentState = st;
                    if (!string.IsNullOrEmpty(lbl)) CurrentLabel = lbl;
                }
            }
            catch { }
        }

        private void LogEvent(string message)
        {
            lock (logLock)
            {
                try
                {
                    if (string.IsNullOrEmpty(cfg.TmpDir)) return;
                    Directory.CreateDirectory(cfg.TmpDir);
                    var logPath = Path.Combine(cfg.TmpDir, "support-tray.log");
                    try
                    {
                        if (File.Exists(logPath) && new FileInfo(logPath).Length > 262144)
                        {
                            var bakPath = logPath + ".1";
                            if (File.Exists(bakPath)) File.Delete(bakPath);
                            File.Move(logPath, bakPath);
                        }
                    }
                    catch { }
                    var line = "[" + DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ssZ") + "] " + message + Environment.NewLine;
                    var bytes = Encoding.UTF8.GetBytes(line);
                    using (var fs = new FileStream(logPath, FileMode.Append, FileAccess.Write, FileShare.ReadWrite))
                    {
                        fs.Write(bytes, 0, bytes.Length);
                    }
                }
                catch { }
            }
        }

        private void NotifyStatus()
        {
            var handler = StatusChanged;
            if (handler != null)
            {
                try { handler(); } catch { }
            }
        }

        private void KillChild()
        {
            Process p = null;
            lock (procLock)
            {
                p = childProcess;
            }
            if (p != null)
            {
                try
                {
                    if (!p.HasExited)
                    {
                        p.Kill();
                    }
                }
                catch { }
            }
        }

        private bool ApplyPendingUpdate(out string appliedPrevDir, out string appliedZipPath)
        {
            appliedPrevDir = null;
            appliedZipPath = null;
            var markerPath = Path.Combine(cfg.TmpDir, "pending-update.json");
            if (!File.Exists(markerPath)) return false;

            string stageDir = "";
            string zipPath = "";
            try
            {
                var text = File.ReadAllText(markerPath, Encoding.UTF8);
                stageDir = JsonMini.GetString(text, "stageDir", "");
                zipPath = JsonMini.GetString(text, "zipPath", "");
            }
            catch
            {
                return false;
            }

            if (string.IsNullOrEmpty(stageDir) || !Directory.Exists(stageDir))
            {
                LogEvent("ApplyPendingUpdate skipped: missing stageDir (" + stageDir + ")");
                try { File.Delete(markerPath); } catch { }
                return false;
            }

            var appDir = Path.Combine(cfg.WorkDir, "app");
            var prevDir = Path.Combine(cfg.WorkDir, "app.prev");

            Thread.Sleep(400);
            try
            {
                if (Directory.Exists(prevDir))
                {
                    try { Directory.Delete(prevDir, true); } catch { }
                }

                var moved = false;
                for (int i = 0; i < 12; i++)
                {
                    try
                    {
                        if (Directory.Exists(appDir))
                        {
                            Directory.Move(appDir, prevDir);
                        }
                        moved = true;
                        break;
                    }
                    catch
                    {
                        Thread.Sleep(350);
                    }
                }

                if (!moved)
                {
                    LogEvent("ApplyPendingUpdate failed: could not move app directory after retries");
                    try { File.Delete(markerPath); } catch { }
                    try { if (Directory.Exists(stageDir)) Directory.Delete(stageDir, true); } catch { }
                    return false;
                }

                Directory.Move(stageDir, appDir);
                try { File.Delete(markerPath); } catch { }
                appliedPrevDir = prevDir;
                appliedZipPath = zipPath;
                CurrentVersion = ReadAppVersion();
                LogEvent("ApplyPendingUpdate succeeded -> version=" + CurrentVersion);
                TryUpgradeLauncherBinary(appDir);
                return true;
            }
            catch (Exception ex)
            {
                LogEvent("ApplyPendingUpdate failed: " + ex.Message);
                try { File.Delete(markerPath); } catch { }
                try
                {
                    if (Directory.Exists(prevDir) && !Directory.Exists(appDir))
                    {
                        Directory.Move(prevDir, appDir);
                    }
                }
                catch (Exception rbEx)
                {
                    LogEvent("ApplyPendingUpdate rollback restore failed: " + rbEx.Message);
                }
                return false;
            }
        }

        private void TryUpgradeLauncherBinary(string appDir)
        {
            try
            {
                var trayCs = Path.Combine(Path.Combine(Path.Combine(appDir, "scripts"), "windows"), "NomsodSupportTray.cs");
                if (!File.Exists(trayCs)) return;
                string newHash;
                using (var sha = SHA256.Create())
                {
                    var hashBytes = sha.ComputeHash(File.ReadAllBytes(trayCs));
                    var sb = new StringBuilder(hashBytes.Length * 2);
                    for (int i = 0; i < hashBytes.Length; i++) sb.Append(hashBytes[i].ToString("x2"));
                    newHash = sb.ToString();
                }
                var hashFile = Path.Combine(cfg.TmpDir, "launcher-src.sha256");
                var curHash = File.Exists(hashFile) ? File.ReadAllText(hashFile, Encoding.UTF8).Trim() : "";
                if (string.Equals(curHash, newHash, StringComparison.OrdinalIgnoreCase)) return;

                var winDir = Environment.GetFolderPath(Environment.SpecialFolder.Windows);
                var csc64 = Path.Combine(winDir, "Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe");
                var csc32 = Path.Combine(winDir, "Microsoft.NET\\Framework\\v4.0.30319\\csc.exe");
                var csc = File.Exists(csc64) ? csc64 : (File.Exists(csc32) ? csc32 : null);
                if (string.IsNullOrEmpty(csc)) return;

                var launcherExe = Application.ExecutablePath;
                var nextExe = launcherExe + ".next.exe";
                var oldExe = launcherExe + ".old";
                var iconFile = Path.Combine(Path.Combine(appDir, "assets"), "nomsod-mcp-transparent.ico");
                var args = "/nologo /target:winexe /optimize+ /reference:System.dll /reference:System.Core.dll /reference:System.Drawing.dll /reference:System.Windows.Forms.dll";
                if (File.Exists(iconFile)) args += " \"/win32icon:" + iconFile + "\"";
                args += " \"/out:" + nextExe + "\" \"" + trayCs + "\"";

                var psi = new ProcessStartInfo(csc, args);
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                using (var p = Process.Start(psi))
                {
                    if (p == null || !p.WaitForExit(30000) || p.ExitCode != 0 || !File.Exists(nextExe))
                    {
                        LogEvent("Launcher self-upgrade compile failed (exitCode=" + (p != null && p.HasExited ? p.ExitCode.ToString() : "timeout") + ")");
                        try { if (File.Exists(nextExe)) File.Delete(nextExe); } catch { }
                        return;
                    }
                }
                try { if (File.Exists(oldExe)) File.Delete(oldExe); } catch { }
                File.Move(launcherExe, oldExe);
                File.Move(nextExe, launcherExe);
                File.WriteAllText(hashFile, newHash, new UTF8Encoding(false));
                LogEvent("Launcher self-upgrade replaced NomsodSupportLauncher.exe (sha256=" + newHash.Substring(0, 12) + ")");
            }
            catch (Exception ex)
            {
                LogEvent("Launcher self-upgrade failed: " + ex.Message);
            }
        }

        private void RollbackUpdate(string prevDir)
        {
            if (string.IsNullOrEmpty(prevDir) || !Directory.Exists(prevDir)) return;
            var appDir = Path.Combine(cfg.WorkDir, "app");
            try
            {
                if (Directory.Exists(appDir))
                {
                    for (int i = 0; i < 6; i++)
                    {
                        try
                        {
                            Directory.Delete(appDir, true);
                            break;
                        }
                        catch (Exception delEx)
                        {
                            if (i == 5) LogEvent("RollbackUpdate could not delete broken appDir: " + delEx.Message);
                            else Thread.Sleep(300);
                        }
                    }
                }
                if (!Directory.Exists(appDir))
                {
                    Directory.Move(prevDir, appDir);
                    LogEvent("RollbackUpdate restored app.prev -> version=" + ReadAppVersion());
                }
                else
                {
                    LogEvent("RollbackUpdate skipped restore because appDir still exists");
                }
            }
            catch (Exception ex)
            {
                LogEvent("RollbackUpdate failed: " + ex.Message);
            }
        }

        private string ResolveNodeExe()
        {
            if (!string.IsNullOrEmpty(cfg.NodeExe) && File.Exists(cfg.NodeExe))
            {
                return cfg.NodeExe;
            }
            var localNode = Path.Combine(Path.Combine(cfg.WorkDir, "node"), "node.exe");
            if (File.Exists(localNode)) return localNode;
            var pfNode = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs\\node.exe");
            if (File.Exists(pfNode)) return pfNode;
            return "node.exe";
        }

        private void RunLoop()
        {
            int backoffMs = 2000;
            string pendingPrevDir = null;
            string pendingZipPath = null;
            LogEvent("SupportSupervisor started (workDir=" + cfg.WorkDir + ", version=" + CurrentVersion + ")");
            try { var oldExe = Application.ExecutablePath + ".old"; if (File.Exists(oldExe)) File.Delete(oldExe); } catch { }

            while (!stopRequested)
            {
                var appDir = Path.Combine(cfg.WorkDir, "app");
                var entryJs = Path.Combine(Path.Combine(Path.Combine(appDir, "dist"), "agent"), "support-main.js");
                if (!File.Exists(entryJs))
                {
                    if (!string.IsNullOrEmpty(pendingPrevDir) && Directory.Exists(pendingPrevDir))
                    {
                        RollbackUpdate(pendingPrevDir);
                        pendingPrevDir = null;
                    }
                    else
                    {
                        CurrentState = "Missing agent entry";
                        NotifyStatus();
                        Thread.Sleep(5000);
                        continue;
                    }
                }

                var nodeExe = ResolveNodeExe();
                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "\"" + entryJs + "\"",
                    WorkingDirectory = cfg.WorkDir,
                    UseShellExecute = false,
                    CreateNoWindow = true,
                    WindowStyle = ProcessWindowStyle.Hidden
                };

                psi.EnvironmentVariables["NOMSOD_EPHEMERAL_SUPPORT"] = "true";
                psi.EnvironmentVariables["NOMSOD_EPHEMERAL_TMP_DIR"] = cfg.TmpDir;
                psi.EnvironmentVariables["NOMSOD_BROWSER_PROFILES_DIR"] = cfg.ProfilesDir;
                psi.EnvironmentVariables["NOMSOD_SUPPORT_WORK_DIR"] = cfg.WorkDir;
                psi.EnvironmentVariables["NOMSOD_SUPPORT_WS_URL"] = cfg.WsUrl;
                psi.EnvironmentVariables["NOMSOD_SUPPORT_PERSISTENT"] = "true";
                psi.EnvironmentVariables["NOMSOD_SUPPORT_SUPERVISED"] = "1";
                if (!string.IsNullOrEmpty(cfg.TaskName))
                {
                    psi.EnvironmentVariables["NOMSOD_SUPPORT_TASK_NAME"] = cfg.TaskName;
                }
                if (!string.IsNullOrEmpty(cfg.SessionType))
                {
                    psi.EnvironmentVariables["NOMSOD_SUPPORT_SESSION_TYPE"] = cfg.SessionType;
                }
                if (!string.IsNullOrEmpty(initialRedeemToken))
                {
                    psi.EnvironmentVariables["NOMSOD_SUPPORT_REDEEM_TOKEN"] = initialRedeemToken;
                    initialRedeemToken = null;
                }

                restartRequested = false;
                var startedAt = DateTime.UtcNow;
                int exitCode = 1;

                try
                {
                    using (var p = Process.Start(psi))
                    {
                        if (p == null)
                        {
                            Thread.Sleep(backoffMs);
                            backoffMs = Math.Min(backoffMs * 2, 30000);
                            continue;
                        }
                        lock (procLock) { childProcess = p; }
                        CurrentVersion = ReadAppVersion();
                        LogEvent("Child started pid=" + p.Id + " version=" + CurrentVersion + " node=" + nodeExe);
                        NotifyStatus();
                        p.WaitForExit();
                        exitCode = p.ExitCode;
                        LogEvent("Child exited pid=" + p.Id + " exitCode=" + exitCode + " uptimeSec=" + Math.Round((DateTime.UtcNow - startedAt).TotalSeconds, 1));
                        lock (procLock)
                        {
                            if (childProcess == p) childProcess = null;
                        }
                    }
                }
                catch (Exception ex)
                {
                    exitCode = 70;
                    LogEvent("Child start/wait exception: " + ex.Message);
                }

                if (stopRequested) break;

                var uptimeSec = (DateTime.UtcNow - startedAt).TotalSeconds;
                if (uptimeSec >= 10)
                {
                    backoffMs = 2000;
                    if (!string.IsNullOrEmpty(pendingPrevDir))
                    {
                        try { if (Directory.Exists(pendingPrevDir)) Directory.Delete(pendingPrevDir, true); } catch { }
                        pendingPrevDir = null;
                    }
                    if (!string.IsNullOrEmpty(pendingZipPath))
                    {
                        try { if (File.Exists(pendingZipPath)) File.Delete(pendingZipPath); } catch { }
                        pendingZipPath = null;
                    }
                }

                if (exitCode == ApplyUpdateExitCode)
                {
                    CurrentState = "Updating...";
                    NotifyStatus();
                    string prevDir;
                    string zipPath;
                    if (ApplyPendingUpdate(out prevDir, out zipPath))
                    {
                        pendingPrevDir = prevDir;
                        pendingZipPath = zipPath;
                    }
                    backoffMs = 2000;
                    continue;
                }

                if (restartRequested)
                {
                    CurrentState = "Restarting...";
                    NotifyStatus();
                    backoffMs = 2000;
                    Thread.Sleep(300);
                    continue;
                }

                // If session was revoked/self-destructed (state.json deleted and exitCode == 0), stop cleanly
                var stateFile = Path.Combine(cfg.WorkDir, "state.json");
                if (exitCode == 0 && !File.Exists(stateFile))
                {
                    LogEvent("Session revoked (exitCode=0 and state.json missing); stopping tray.");
                    break;
                }

                // If a freshly applied update crashed immediately, roll back to app.prev
                if (uptimeSec < 8 && !string.IsNullOrEmpty(pendingPrevDir) && Directory.Exists(pendingPrevDir))
                {
                    RollbackUpdate(pendingPrevDir);
                    pendingPrevDir = null;
                    CurrentState = "Rolled back update";
                    NotifyStatus();
                    Thread.Sleep(1500);
                    continue;
                }

                CurrentState = "Reconnecting...";
                NotifyStatus();
                Thread.Sleep(backoffMs);
                backoffMs = Math.Min(backoffMs * 2, 30000);
            }

            var exited = SupervisorExited;
            if (exited != null)
            {
                try { exited(); } catch { }
            }
        }
    }

    internal sealed class SupportTrayContext : ApplicationContext
    {
        private readonly LauncherConfig cfg;
        private readonly SupportSupervisor supervisor;
        private readonly NotifyIcon tray;
        private readonly System.Windows.Forms.Timer timer;
        private readonly ToolStripMenuItem headerItem;
        private readonly ToolStripMenuItem statusItem;
        private readonly SynchronizationContext uiSyncContext;

        public SupportTrayContext(LauncherConfig config, SupportSupervisor sup)
        {
            cfg = config;
            supervisor = sup;

            Icon appIcon = SystemIcons.Application;
            try
            {
                var extracted = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (extracted != null) appIcon = extracted;
            }
            catch { }

            tray = new NotifyIcon();
            tray.Icon = appIcon;
            tray.Text = "Nomsod MCP Support";
            tray.Visible = true;

            var menu = new ContextMenuStrip();
            menu.Font = new Font("Segoe UI", 9.5f);
            menu.Opening += delegate { UpdateUi(); };

            headerItem = new ToolStripMenuItem("Nomsod MCP Support v" + supervisor.CurrentVersion);
            headerItem.Enabled = false;
            headerItem.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            menu.Items.Add(headerItem);

            statusItem = new ToolStripMenuItem("Status: Starting...");
            statusItem.Enabled = false;
            menu.Items.Add(statusItem);

            menu.Items.Add(new ToolStripSeparator());

            var restartItem = new ToolStripMenuItem("Restart Support Agent");
            restartItem.Click += delegate
            {
                supervisor.RequestRestart();
                tray.ShowBalloonTip(1500, "Nomsod MCP Support", "Restarting support agent...", ToolTipIcon.Info);
            };
            menu.Items.Add(restartItem);

            var openDirItem = new ToolStripMenuItem("Open Support Folder");
            openDirItem.Click += delegate
            {
                try { Process.Start(new ProcessStartInfo("explorer.exe", "\"" + cfg.WorkDir + "\"") { UseShellExecute = true }); } catch { }
            };
            menu.Items.Add(openDirItem);

            menu.Items.Add(new ToolStripSeparator());

            var exitItem = new ToolStripMenuItem("Exit Support Agent");
            exitItem.Click += delegate
            {
                var res = MessageBox.Show(
                    "Stop Nomsod MCP Support agent on this computer?\n\nYou can restart it anytime by rebooting or running the scheduled task.",
                    "Nomsod MCP Support",
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (res == DialogResult.Yes)
                {
                    supervisor.RequestStop();
                    CleanupAndExit();
                }
            };
            menu.Items.Add(exitItem);

            tray.ContextMenuStrip = menu;
            uiSyncContext = SynchronizationContext.Current ?? new WindowsFormsSynchronizationContext();

            timer = new System.Windows.Forms.Timer();
            timer.Interval = 3000;
            timer.Tick += delegate { UpdateUi(); };
            timer.Start();

            supervisor.SupervisorExited += delegate
            {
                try
                {
                    if (uiSyncContext != null)
                    {
                        uiSyncContext.Post(delegate { CleanupAndExit(); }, null);
                    }
                    else if (menu.IsHandleCreated)
                    {
                        menu.BeginInvoke((MethodInvoker)delegate { CleanupAndExit(); });
                    }
                    else
                    {
                        Application.Exit();
                    }
                }
                catch
                {
                    try { Application.Exit(); } catch { }
                }
            };

            UpdateUi();
            supervisor.Start();
        }

        private void UpdateUi()
        {
            supervisor.RefreshStatusFromDisk();
            var ver = supervisor.CurrentVersion;
            var st = supervisor.CurrentState;
            headerItem.Text = "Nomsod MCP Support v" + ver;
            statusItem.Text = "Status: " + st;
            var tip = "Nomsod Support v" + ver + " (" + st + ")";
            if (tip.Length > 63) tip = tip.Substring(0, 63);
            try { tray.Text = tip; } catch { }
        }

        private void CleanupAndExit()
        {
            try { timer.Stop(); } catch { }
            try { tray.Visible = false; tray.Dispose(); } catch { }
            ExitThread();
        }
    }

    internal static class Program
    {
        private static LauncherConfig LoadConfig()
        {
            var exeDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\', '/');
            var cfg = new LauncherConfig
            {
                WorkDir = exeDir,
                TmpDir = Path.Combine(exeDir, "tmp"),
                ProfilesDir = Path.Combine(exeDir, "browser-profiles")
            };

            var configPath = Path.Combine(exeDir, "launcher-config.json");
            if (File.Exists(configPath))
            {
                try
                {
                    var text = File.ReadAllText(configPath, Encoding.UTF8);
                    cfg.NodeExe = JsonMini.GetString(text, "nodeExe", cfg.NodeExe);
                    cfg.WsUrl = JsonMini.GetString(text, "wsUrl", cfg.WsUrl);
                    cfg.TaskName = JsonMini.GetString(text, "taskName", cfg.TaskName);
                    cfg.SessionType = JsonMini.GetString(text, "sessionType", cfg.SessionType);
                    cfg.WorkDir = JsonMini.GetString(text, "workDir", cfg.WorkDir);
                    cfg.TmpDir = JsonMini.GetString(text, "tmpDir", Path.Combine(cfg.WorkDir, "tmp"));
                    cfg.ProfilesDir = JsonMini.GetString(text, "profilesDir", Path.Combine(cfg.WorkDir, "browser-profiles"));
                }
                catch { }
            }

            if (string.IsNullOrEmpty(cfg.WsUrl) || cfg.WsUrl == "wss://mcp.nomsod.net/agent")
            {
                var statePath = Path.Combine(cfg.WorkDir, "state.json");
                if (File.Exists(statePath))
                {
                    try
                    {
                        var st = File.ReadAllText(statePath, Encoding.UTF8);
                        cfg.WsUrl = JsonMini.GetString(st, "wsUrl", cfg.WsUrl);
                        if (string.IsNullOrEmpty(cfg.TaskName))
                        {
                            cfg.TaskName = JsonMini.GetString(st, "taskName", cfg.TaskName);
                        }
                    }
                    catch { }
                }
            }

            try { Directory.CreateDirectory(cfg.TmpDir); } catch { }
            try { Directory.CreateDirectory(cfg.ProfilesDir); } catch { }
            return cfg;
        }

        private static string ComputeMutexName(string workDir)
        {
            using (var sha = SHA256.Create())
            {
                var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes((workDir ?? "").ToLowerInvariant()));
                var sb = new StringBuilder();
                for (int i = 0; i < 8; i++) sb.Append(bytes[i].ToString("x2"));
                return "Local\\NomsodSupportLauncher_" + sb.ToString();
            }
        }

        [STAThread]
        private static int Main()
        {
            var cfg = LoadConfig();
            bool createdNew;
            using (var mutex = new Mutex(true, ComputeMutexName(cfg.WorkDir), out createdNew))
            {
                if (!createdNew)
                {
                    return 0;
                }

                var redeemToken = Environment.GetEnvironmentVariable("NOMSOD_SUPPORT_REDEEM_TOKEN");
                if (!string.IsNullOrEmpty(redeemToken))
                {
                    Environment.SetEnvironmentVariable("NOMSOD_SUPPORT_REDEEM_TOKEN", null);
                }

                var supervisor = new SupportSupervisor(cfg, redeemToken);
                var showTray = Environment.UserInteractive && !string.Equals(cfg.SessionType, "service_session0", StringComparison.OrdinalIgnoreCase);

                if (showTray)
                {
                    Application.EnableVisualStyles();
                    Application.SetCompatibleTextRenderingDefault(false);
                    Application.Run(new SupportTrayContext(cfg, supervisor));
                }
                else
                {
                    var done = new ManualResetEvent(false);
                    supervisor.SupervisorExited += delegate { done.Set(); };
                    supervisor.Start();
                    done.WaitOne();
                }

                return 0;
            }
        }
    }
}
