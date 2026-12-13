using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

namespace NomsodMiniControl
{
    internal sealed class MiniMeta
    {
        public string miniBaseUrl;
        public string clusterId;
        public string clusterSlug;
        public string clusterName;
        public string innerDeviceId;
        public string displayName;
        public string userEmail;
        public string mcpUrl;
        public string portalUrl;
        public string accessMode;
        public string enrolledAt;
    }

    internal static class Program
    {
        private const string MutexName = "Local\\NomsodMiniControlSingleInstance";

        [STAThread]
        private static void Main(string[] args)
        {
            ServicePointManager.SecurityProtocol =
                SecurityProtocolType.Tls12 | SecurityProtocolType.Tls11 | SecurityProtocolType.Tls;

            bool triggerSignIn = false;
            string customDir = null;
            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] ?? "";
                if (string.Equals(a, "--signin", StringComparison.OrdinalIgnoreCase))
                {
                    triggerSignIn = true;
                }
                else if (string.Equals(a, "--dir", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                {
                    customDir = args[++i];
                }
            }

            string installDir = ResolveInstallDir(customDir);
            bool createdNew;
            using (Mutex mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    if (triggerSignIn)
                    {
                        try
                        {
                            Directory.CreateDirectory(installDir);
                            File.WriteAllText(Path.Combine(installDir, ".trigger-signin"), DateTime.UtcNow.ToString("o"));
                        }
                        catch
                        {
                        }
                    }
                    return;
                }

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                using (MiniTrayContext ctx = new MiniTrayContext(installDir, triggerSignIn))
                {
                    Application.Run(ctx);
                }
            }
        }

        private static string ResolveInstallDir(string customDir)
        {
            if (!string.IsNullOrWhiteSpace(customDir))
            {
                return Path.GetFullPath(customDir.Trim());
            }
            string exeDir = AppDomain.CurrentDomain.BaseDirectory;
            if (!string.IsNullOrWhiteSpace(exeDir))
            {
                string trimmed = exeDir.TrimEnd('\\', '/');
                if (Directory.Exists(Path.Combine(trimmed, "app")) ||
                    File.Exists(Path.Combine(trimmed, "mini-base-url.txt")))
                {
                    return trimmed;
                }
            }
            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            return Path.Combine(localApp, "NomsodMini");
        }
    }

    internal sealed class MiniTrayContext : ApplicationContext
    {
        private const string DefaultMiniBaseUrl = "https://mini.nomsod.net";
        private const long MaxLogBytes = 2 * 1024 * 1024;

        private readonly string _installDir;
        private readonly string _appDir;
        private readonly string _logsDir;
        private readonly string _logFile;
        private readonly string _identityPath;
        private readonly string _envPath;
        private readonly string _metaPath;
        private readonly string _triggerFile;
        private readonly Control _uiMarshal;
        private readonly NotifyIcon _trayIcon;
        private readonly ContextMenuStrip _menu;
        private readonly System.Windows.Forms.Timer _pollTimer;
        private readonly object _agentLock = new object();
        private readonly object _logLock = new object();
        private readonly object _authLock = new object();
        private readonly JavaScriptSerializer _json = new JavaScriptSerializer();

        private ToolStripMenuItem _miHeader;
        private ToolStripMenuItem _miStatus;
        private ToolStripMenuItem _miAccount;
        private ToolStripMenuItem _miWorkspace;
        private ToolStripMenuItem _miDevice;
        private ToolStripMenuItem _miSignIn;
        private ToolStripMenuItem _miCopyMcp;
        private ToolStripMenuItem _miOpenPortal;
        private ToolStripMenuItem _miShowInfo;
        private ToolStripMenuItem _miSwitchAccount;
        private ToolStripMenuItem _miSignOut;
        private ToolStripMenuItem _miRestartAgent;
        private ToolStripMenuItem _miOpenLogs;
        private ToolStripMenuItem _miQuit;

        private MiniMeta _meta = new MiniMeta();
        private string _miniBaseUrl = DefaultMiniBaseUrl;
        private string _version = "0.0.0";
        private bool _isEnrolled;
        private bool _quitting;
        private bool _agentStopRequested;
        private bool _agentOnline;
        private DateTime _agentStartedUtc = DateTime.MinValue;
        private DateTime _nextRestartUtc = DateTime.MinValue;
        private int _backoffSeconds = 3;
        private Process _agentProc;

        private TcpListener _authListener;
        private int _authGeneration;
        private bool _authInProgress;
        private Form _infoDialog;

        public MiniTrayContext(string installDir, bool triggerSignIn)
        {
            _installDir = installDir;
            _appDir = Path.Combine(installDir, "app");
            _logsDir = Path.Combine(installDir, "logs");
            _logFile = Path.Combine(_logsDir, "agent.log");
            _identityPath = Path.Combine(installDir, "device.json");
            _envPath = Path.Combine(_appDir, ".env");
            _metaPath = Path.Combine(installDir, "meta.json");
            _triggerFile = Path.Combine(installDir, ".trigger-signin");

            Directory.CreateDirectory(_installDir);
            Directory.CreateDirectory(_logsDir);

            _uiMarshal = new Control();
            IntPtr handle = _uiMarshal.Handle;
            if (handle == IntPtr.Zero)
            {
                throw new InvalidOperationException("Failed to initialize message loop handle.");
            }

            _menu = BuildMenu();
            _trayIcon = new NotifyIcon();
            _trayIcon.Icon = LoadTrayIcon();
            _trayIcon.ContextMenuStrip = _menu;
            _trayIcon.Text = "Nomsod Mini";
            _trayIcon.Visible = true;
            _trayIcon.DoubleClick += OnTrayDoubleClick;

            ReloadStateFromDisk();
            RefreshUi();

            if (_isEnrolled)
            {
                EnsureAgentRunning();
            }

            _pollTimer = new System.Windows.Forms.Timer();
            _pollTimer.Interval = 1000;
            _pollTimer.Tick += OnPollTick;
            _pollTimer.Start();

            if (triggerSignIn && !_isEnrolled)
            {
                BeginUiAction(delegate { StartSignIn(false); });
            }
            else if (triggerSignIn && _isEnrolled)
            {
                ShowBalloon("Nomsod Mini", "Already connected. Right-click the tray icon to copy your MCP URL or switch accounts.", ToolTipIcon.Info);
            }
            else if (!_isEnrolled)
            {
                ShowBalloon("Nomsod Mini", "Click the tray icon and choose Sign in with Google to connect this PC.", ToolTipIcon.Info);
            }
        }

        private Icon LoadTrayIcon()
        {
            try
            {
                string icoPath = Path.Combine(_installDir, "mini.ico");
                if (File.Exists(icoPath))
                {
                    return new Icon(icoPath);
                }
            }
            catch
            {
            }
            try
            {
                Icon assoc = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (assoc != null) return assoc;
            }
            catch
            {
            }
            return SystemIcons.Application;
        }

        private ContextMenuStrip BuildMenu()
        {
            ContextMenuStrip menu = new ContextMenuStrip();

            _miHeader = new ToolStripMenuItem("Nomsod Mini");
            _miHeader.Enabled = false;
            _miHeader.Font = new Font(menu.Font, FontStyle.Bold);

            _miStatus = new ToolStripMenuItem("Status: Not signed in");
            _miStatus.Enabled = false;

            _miAccount = new ToolStripMenuItem("Account: -");
            _miAccount.Enabled = false;

            _miWorkspace = new ToolStripMenuItem("Workspace: -");
            _miWorkspace.Enabled = false;

            _miDevice = new ToolStripMenuItem("Device: -");
            _miDevice.Enabled = false;

            _miSignIn = new ToolStripMenuItem("Sign in with Google...");
            _miSignIn.Click += delegate { StartSignIn(false); };

            _miCopyMcp = new ToolStripMenuItem("Copy MCP URL (for Gemini)");
            _miCopyMcp.Click += delegate { CopyMcpUrl(); };

            _miOpenPortal = new ToolStripMenuItem("Open Web Portal...");
            _miOpenPortal.Click += delegate { OpenPortal(); };

            _miShowInfo = new ToolStripMenuItem("Show Connection Info...");
            _miShowInfo.Click += delegate { ShowConnectionInfoDialog(); };

            _miSwitchAccount = new ToolStripMenuItem("Switch Account / Re-sign in...");
            _miSwitchAccount.Click += delegate { StartSignIn(true); };

            _miSignOut = new ToolStripMenuItem("Sign out && disconnect");
            _miSignOut.Click += delegate { SignOutAndDisconnect(); };

            _miRestartAgent = new ToolStripMenuItem("Restart Agent");
            _miRestartAgent.Click += delegate { RestartAgent(); };

            _miOpenLogs = new ToolStripMenuItem("Open logs folder");
            _miOpenLogs.Click += delegate { OpenLogsFolder(); };

            _miQuit = new ToolStripMenuItem("Quit Mini Control");
            _miQuit.Click += delegate { QuitApp(); };

            menu.Items.Add(_miHeader);
            menu.Items.Add(_miStatus);
            menu.Items.Add(_miAccount);
            menu.Items.Add(_miWorkspace);
            menu.Items.Add(_miDevice);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(_miSignIn);
            menu.Items.Add(_miCopyMcp);
            menu.Items.Add(_miOpenPortal);
            menu.Items.Add(_miShowInfo);
            menu.Items.Add(_miSwitchAccount);
            menu.Items.Add(_miSignOut);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(_miRestartAgent);
            menu.Items.Add(_miOpenLogs);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(_miQuit);
            return menu;
        }

        private void BeginUiAction(Action action)
        {
            if (_quitting || _uiMarshal.IsDisposed || !_uiMarshal.IsHandleCreated) return;
            try
            {
                _uiMarshal.BeginInvoke(action);
            }
            catch
            {
            }
        }

        private void OnTrayDoubleClick(object sender, EventArgs e)
        {
            if (_isEnrolled)
            {
                ShowConnectionInfoDialog();
            }
            else
            {
                StartSignIn(false);
            }
        }

        private void OnPollTick(object sender, EventArgs e)
        {
            if (_quitting) return;

            if (File.Exists(_triggerFile))
            {
                try { File.Delete(_triggerFile); } catch { }
                StartSignIn(false);
            }

            lock (_agentLock)
            {
                bool running = _agentProc != null && !_agentProc.HasExited;
                if (_isEnrolled)
                {
                    if (!running)
                    {
                        _agentOnline = false;
                        if (!_agentStopRequested && DateTime.UtcNow >= _nextRestartUtc)
                        {
                            StartAgentLocked();
                        }
                    }
                }
                else
                {
                    _agentOnline = false;
                }
            }

            RefreshUi();
        }

        private void ReloadStateFromDisk()
        {
            _miniBaseUrl = DefaultMiniBaseUrl;
            try
            {
                string baseFile = Path.Combine(_installDir, "mini-base-url.txt");
                if (File.Exists(baseFile))
                {
                    string raw = (File.ReadAllText(baseFile, Encoding.UTF8) ?? "").Trim().TrimEnd('/');
                    if (raw.StartsWith("https://", StringComparison.OrdinalIgnoreCase) ||
                        raw.StartsWith("http://", StringComparison.OrdinalIgnoreCase))
                    {
                        _miniBaseUrl = raw;
                    }
                }
            }
            catch
            {
            }

            _version = "0.0.0";
            try
            {
                string verFile = Path.Combine(_appDir, "VERSION");
                if (File.Exists(verFile))
                {
                    string v = (File.ReadAllText(verFile, Encoding.UTF8) ?? "").Trim();
                    if (!string.IsNullOrEmpty(v)) _version = v;
                }
            }
            catch
            {
            }

            MiniMeta loaded = new MiniMeta();
            try
            {
                if (File.Exists(_metaPath))
                {
                    string rawMeta = File.ReadAllText(_metaPath, Encoding.UTF8);
                    MiniMeta parsed = _json.Deserialize<MiniMeta>(rawMeta);
                    if (parsed != null) loaded = parsed;
                }
            }
            catch
            {
            }

            bool hasIdentity = false;
            try
            {
                if (File.Exists(_identityPath) && File.Exists(_envPath))
                {
                    string rawId = File.ReadAllText(_identityPath, Encoding.UTF8);
                    Dictionary<string, object> idObj = _json.Deserialize<Dictionary<string, object>>(rawId);
                    if (idObj != null)
                    {
                        string tok = GetDictString(idObj, "deviceToken");
                        string did = GetDictString(idObj, "deviceId");
                        string dname = GetDictString(idObj, "displayName");
                        if (!string.IsNullOrWhiteSpace(tok) && !string.IsNullOrWhiteSpace(did))
                        {
                            hasIdentity = true;
                            if (string.IsNullOrWhiteSpace(loaded.innerDeviceId)) loaded.innerDeviceId = did;
                            if (string.IsNullOrWhiteSpace(loaded.displayName)) loaded.displayName = dname;
                        }
                    }
                }
            }
            catch
            {
            }

            if (!string.IsNullOrWhiteSpace(loaded.miniBaseUrl))
            {
                _miniBaseUrl = loaded.miniBaseUrl.Trim().TrimEnd('/');
            }
            if (string.IsNullOrWhiteSpace(loaded.mcpUrl) && !string.IsNullOrWhiteSpace(loaded.clusterId))
            {
                loaded.mcpUrl = _miniBaseUrl + "/c/" + loaded.clusterId + "/mcp";
            }
            if (string.IsNullOrWhiteSpace(loaded.portalUrl))
            {
                loaded.portalUrl = !string.IsNullOrWhiteSpace(loaded.clusterId)
                    ? (_miniBaseUrl + "/portal/c/" + loaded.clusterId)
                    : (_miniBaseUrl + "/portal");
            }

            _meta = loaded;
            _isEnrolled = hasIdentity;
        }

        private string GetStatusText()
        {
            if (_authInProgress) return "Waiting for Google sign-in...";
            if (!_isEnrolled) return "Not signed in";
            lock (_agentLock)
            {
                bool running = _agentProc != null && !_agentProc.HasExited;
                if (running && _agentOnline) return "Online";
                if (running) return "Starting...";
            }
            return "Offline";
        }

        private void RefreshUi()
        {
            string status = GetStatusText();
            _miHeader.Text = "Nomsod Mini v" + _version;
            _miStatus.Text = "Status: " + status;

            _miAccount.Visible = _isEnrolled && !string.IsNullOrWhiteSpace(_meta.userEmail);
            _miAccount.Text = "Account: " + EscapeMenu(_meta.userEmail ?? "");

            string wsLabel = !string.IsNullOrWhiteSpace(_meta.clusterSlug)
                ? _meta.clusterSlug
                : (_meta.clusterId ?? "");
            _miWorkspace.Visible = _isEnrolled && !string.IsNullOrWhiteSpace(wsLabel);
            _miWorkspace.Text = "Workspace: " + EscapeMenu(wsLabel);

            string devLabel = !string.IsNullOrWhiteSpace(_meta.displayName)
                ? _meta.displayName
                : (_meta.innerDeviceId ?? "");
            _miDevice.Visible = _isEnrolled && !string.IsNullOrWhiteSpace(devLabel);
            _miDevice.Text = "Device: " + EscapeMenu(devLabel);

            _miSignIn.Visible = !_isEnrolled;
            _miCopyMcp.Enabled = _isEnrolled && !string.IsNullOrWhiteSpace(_meta.mcpUrl);
            _miSwitchAccount.Visible = _isEnrolled;
            _miSignOut.Visible = _isEnrolled;
            _miRestartAgent.Enabled = _isEnrolled;

            string tip = "Nomsod Mini — " + status;
            if (tip.Length > 63) tip = tip.Substring(0, 63);
            _trayIcon.Text = tip;
        }

        private static string EscapeMenu(string text)
        {
            return (text ?? "").Replace("&", "&&");
        }

        private void ShowBalloon(string title, string text, ToolTipIcon icon)
        {
            try
            {
                _trayIcon.BalloonTipTitle = title;
                _trayIcon.BalloonTipText = text;
                _trayIcon.BalloonTipIcon = icon;
                _trayIcon.ShowBalloonTip(4000);
            }
            catch
            {
            }
        }

        private void CopyMcpUrl()
        {
            if (string.IsNullOrWhiteSpace(_meta.mcpUrl))
            {
                ShowBalloon("Nomsod Mini", "Sign in with Google first to get your MCP URL.", ToolTipIcon.Warning);
                return;
            }
            try
            {
                Clipboard.SetText(_meta.mcpUrl);
                ShowBalloon("MCP URL Copied", _meta.mcpUrl + "\nPaste this URL in Gemini MCP settings.", ToolTipIcon.Info);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Unable to copy to clipboard: " + ex.Message, "Nomsod Mini", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OpenPortal()
        {
            string url = !string.IsNullOrWhiteSpace(_meta.portalUrl)
                ? _meta.portalUrl
                : (_miniBaseUrl + "/portal");
            OpenBrowserUrl(url);
        }

        private static void OpenBrowserUrl(string url)
        {
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo(url);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Failed to open browser: " + ex.Message, "Nomsod Mini", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void OpenLogsFolder()
        {
            try
            {
                Directory.CreateDirectory(_logsDir);
                ProcessStartInfo psi = new ProcessStartInfo("explorer.exe", _logsDir);
                psi.UseShellExecute = true;
                Process.Start(psi);
            }
            catch (Exception ex)
            {
                MessageBox.Show("Failed to open logs folder: " + ex.Message, "Nomsod Mini", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            }
        }

        private void ShowConnectionInfoDialog()
        {
            if (_infoDialog != null && !_infoDialog.IsDisposed)
            {
                _infoDialog.BringToFront();
                _infoDialog.Activate();
                return;
            }

            Form dlg = new Form();
            dlg.Text = "Nomsod Mini — Connection Info";
            dlg.FormBorderStyle = FormBorderStyle.FixedDialog;
            dlg.MaximizeBox = false;
            dlg.MinimizeBox = false;
            dlg.StartPosition = FormStartPosition.CenterScreen;
            dlg.ClientSize = new Size(520, 310);
            dlg.Font = new Font("Segoe UI", 9.5f);

            int y = 16;
            Action<string, string> addRow = delegate(string label, string value)
            {
                Label lbl = new Label();
                lbl.Text = label;
                lbl.Location = new Point(16, y + 3);
                lbl.Size = new Size(125, 22);
                lbl.ForeColor = Color.DimGray;

                TextBox tb = new TextBox();
                tb.Text = string.IsNullOrEmpty(value) ? "-" : value;
                tb.Location = new Point(146, y);
                tb.Size = new Size(356, 24);
                tb.ReadOnly = true;
                tb.BorderStyle = BorderStyle.FixedSingle;

                dlg.Controls.Add(lbl);
                dlg.Controls.Add(tb);
                y += 32;
            };

            addRow("Version", "v" + _version);
            addRow("Status", GetStatusText());
            addRow("Account", _meta.userEmail);
            addRow("Workspace", !string.IsNullOrWhiteSpace(_meta.clusterSlug) ? (_meta.clusterSlug + " (" + _meta.clusterId + ")") : _meta.clusterId);
            addRow("Device", _meta.displayName);
            addRow("Device ID", _meta.innerDeviceId);
            addRow("MCP URL (Gemini)", _isEnrolled ? _meta.mcpUrl : "");
            addRow("Web Portal", _meta.portalUrl);

            Button btnCopy = new Button();
            btnCopy.Text = "Copy MCP URL";
            btnCopy.Location = new Point(16, 266);
            btnCopy.Size = new Size(132, 30);
            btnCopy.Enabled = _isEnrolled && !string.IsNullOrWhiteSpace(_meta.mcpUrl);
            btnCopy.Click += delegate { CopyMcpUrl(); };

            Button btnPortal = new Button();
            btnPortal.Text = "Open Web Portal";
            btnPortal.Location = new Point(156, 266);
            btnPortal.Size = new Size(132, 30);
            btnPortal.Click += delegate { OpenPortal(); };

            Button btnClose = new Button();
            btnClose.Text = "Close";
            btnClose.Location = new Point(412, 266);
            btnClose.Size = new Size(90, 30);
            btnClose.DialogResult = DialogResult.OK;

            dlg.Controls.Add(btnCopy);
            dlg.Controls.Add(btnPortal);
            dlg.Controls.Add(btnClose);
            dlg.AcceptButton = btnClose;
            dlg.CancelButton = btnClose;
            dlg.FormClosed += delegate { _infoDialog = null; };

            _infoDialog = dlg;
            dlg.Show();
            dlg.Activate();
        }

        private void SignOutAndDisconnect()
        {
            DialogResult res = MessageBox.Show(
                "Sign out and disconnect this computer from Nomsod Mini?\n\nLocal device credentials will be removed from this PC.",
                "Sign out — Nomsod Mini",
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question
            );
            if (res != DialogResult.Yes) return;

            CancelPendingSignIn();
            RevokeCurrentDeviceBestEffort();
            StopAgent();

            try { if (File.Exists(_identityPath)) File.Delete(_identityPath); } catch { }
            try { if (File.Exists(_envPath)) File.Delete(_envPath); } catch { }

            MiniMeta cleared = new MiniMeta();
            cleared.miniBaseUrl = _miniBaseUrl;
            cleared.portalUrl = _miniBaseUrl + "/portal";
            try
            {
                WriteFileAtomic(_metaPath, _json.Serialize(cleared), false);
            }
            catch
            {
            }

            ReloadStateFromDisk();
            RefreshUi();
            ShowBalloon("Nomsod Mini", "Signed out and disconnected. Click Sign in with Google to reconnect.", ToolTipIcon.Info);
        }

        private void RevokeCurrentDeviceBestEffort()
        {
            try
            {
                if (!File.Exists(_identityPath)) return;
                string rawId = File.ReadAllText(_identityPath, Encoding.UTF8);
                Dictionary<string, object> idObj = _json.Deserialize<Dictionary<string, object>>(rawId);
                string tok = idObj != null ? GetDictString(idObj, "deviceToken") : "";
                if (string.IsNullOrWhiteSpace(tok)) return;
                string endpoint = _miniBaseUrl + "/agent/self-revoke";
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(endpoint);
                req.Method = "POST";
                req.Headers["Authorization"] = "Bearer " + tok;
                req.ContentLength = 0;
                req.Timeout = 4000;
                req.ReadWriteTimeout = 4000;
                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                {
                    // Best-effort revocation acknowledged.
                }
            }
            catch
            {
                // Non-fatal: still clear local credentials even if offline.
            }
        }

        private void RestartAgent()
        {
            if (!_isEnrolled) return;
            StopAgent();
            lock (_agentLock)
            {
                _agentStopRequested = false;
                _backoffSeconds = 3;
                _nextRestartUtc = DateTime.MinValue;
                StartAgentLocked();
            }
            RefreshUi();
            ShowBalloon("Nomsod Mini", "Restarting background agent...", ToolTipIcon.Info);
        }

        private void QuitApp()
        {
            _quitting = true;
            _pollTimer.Stop();
            CancelPendingSignIn();
            StopAgent();
            _trayIcon.Visible = false;
            _trayIcon.Dispose();
            ExitThread();
        }

        private string ResolveNodeExecutable()
        {
            try
            {
                string nodeFile = Path.Combine(_installDir, "node-path.txt");
                if (File.Exists(nodeFile))
                {
                    string saved = (File.ReadAllText(nodeFile, Encoding.UTF8) ?? "").Trim();
                    if (!string.IsNullOrEmpty(saved) && File.Exists(saved)) return saved;
                }
            }
            catch
            {
            }

            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            for (int i = 0; i < dirs.Length; i++)
            {
                try
                {
                    string candidate = Path.Combine(dirs[i].Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch
                {
                }
            }

            string pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            string pfNode = Path.Combine(pf, "nodejs", "node.exe");
            if (File.Exists(pfNode)) return pfNode;
            return null;
        }

        private void EnsureAgentRunning()
        {
            lock (_agentLock)
            {
                _agentStopRequested = false;
                if (_agentProc == null || _agentProc.HasExited)
                {
                    StartAgentLocked();
                }
            }
        }

        private static void StripInheritedNomsodEnv(ProcessStartInfo psi)
        {
            List<string> toRemove = new List<string>();
            foreach (string key in psi.EnvironmentVariables.Keys)
            {
                if (key != null && key.StartsWith("NOMSOD_", StringComparison.OrdinalIgnoreCase))
                {
                    toRemove.Add(key);
                }
            }
            foreach (string key in toRemove)
            {
                psi.EnvironmentVariables.Remove(key);
            }
        }

        private void StartAgentLocked()
        {
            if (_quitting || !_isEnrolled) return;
            string bundlePath = Path.Combine(_appDir, "agent-bundle.mjs");
            if (!File.Exists(bundlePath))
            {
                AppendLog("[control] Missing agent-bundle.mjs at " + bundlePath);
                _nextRestartUtc = DateTime.UtcNow.AddSeconds(15);
                return;
            }
            string nodeExe = ResolveNodeExecutable();
            if (string.IsNullOrEmpty(nodeExe))
            {
                AppendLog("[control] Node.js executable not found.");
                _nextRestartUtc = DateTime.UtcNow.AddSeconds(15);
                return;
            }

            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                psi.Arguments = "\"" + bundlePath + "\"";
                psi.WorkingDirectory = _appDir;
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                StripInheritedNomsodEnv(psi);

                Process proc = new Process();
                proc.StartInfo = psi;
                proc.EnableRaisingEvents = true;
                proc.OutputDataReceived += delegate(object s, DataReceivedEventArgs ev)
                {
                    if (ev.Data != null) HandleAgentOutput(ev.Data);
                };
                proc.ErrorDataReceived += delegate(object s, DataReceivedEventArgs ev)
                {
                    if (ev.Data != null) HandleAgentOutput("[stderr] " + ev.Data);
                };
                proc.Exited += delegate
                {
                    int code = -1;
                    try { code = proc.ExitCode; } catch { }
                    AppendLog("[control] Agent exited with code " + code);
                    lock (_agentLock)
                    {
                        if (object.ReferenceEquals(_agentProc, proc))
                        {
                            _agentProc = null;
                            _agentOnline = false;
                            if (!_agentStopRequested && !_quitting)
                            {
                                _nextRestartUtc = DateTime.UtcNow.AddSeconds(_backoffSeconds);
                                _backoffSeconds = Math.Min(30, _backoffSeconds * 2);
                            }
                        }
                    }
                    try { proc.Dispose(); } catch { }
                    BeginUiAction(RefreshUi);
                };

                AppendLog("[control] Starting agent via " + nodeExe);
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                _agentProc = proc;
                _agentStartedUtc = DateTime.UtcNow;
                _agentOnline = false;
            }
            catch (Exception ex)
            {
                AppendLog("[control] Failed to start agent: " + ex.Message);
                _agentOnline = false;
                _nextRestartUtc = DateTime.UtcNow.AddSeconds(_backoffSeconds);
                _backoffSeconds = Math.Min(30, _backoffSeconds * 2);
            }
        }

        private void HandleAgentOutput(string line)
        {
            AppendLog(line);
            string low = line.ToLowerInvariant();
            if (low.Contains("welcome") || low.Contains("connected to") || low.Contains("authenticated") || low.Contains("agent online") || low.Contains("registered"))
            {
                lock (_agentLock)
                {
                    _agentOnline = true;
                    _backoffSeconds = 3;
                }
                BeginUiAction(RefreshUi);
            }
            else if (low.Contains("disconnected") || low.Contains("connection closed") || low.Contains("reconnecting") || low.Contains("auth_failed") || low.Contains("unauthorized"))
            {
                lock (_agentLock)
                {
                    _agentOnline = false;
                }
                BeginUiAction(RefreshUi);
            }
        }

        private void StopAgent()
        {
            Process procToStop = null;
            lock (_agentLock)
            {
                _agentStopRequested = true;
                _agentOnline = false;
                procToStop = _agentProc;
                _agentProc = null;
            }
            if (procToStop != null)
            {
                try
                {
                    if (!procToStop.HasExited)
                    {
                        procToStop.Kill();
                        procToStop.WaitForExit(3000);
                    }
                }
                catch
                {
                }
                try { procToStop.Dispose(); } catch { }
            }
        }

        private void AppendLog(string line)
        {
            lock (_logLock)
            {
                try
                {
                    Directory.CreateDirectory(_logsDir);
                    FileInfo fi = new FileInfo(_logFile);
                    if (fi.Exists && fi.Length > MaxLogBytes)
                    {
                        string backup = _logFile + ".1";
                        if (File.Exists(backup)) File.Delete(backup);
                        File.Move(_logFile, backup);
                    }
                    string stamped = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine;
                    File.AppendAllText(_logFile, stamped, Encoding.UTF8);
                }
                catch
                {
                }
            }
        }

        private bool IsAuthGenerationActive(int generation)
        {
            lock (_authLock)
            {
                return !_quitting && _authGeneration == generation && _authListener != null;
            }
        }

        private void CancelPendingSignIn()
        {
            lock (_authLock)
            {
                _authGeneration++;
                _authInProgress = false;
                if (_authListener != null)
                {
                    try { _authListener.Stop(); } catch { }
                    _authListener = null;
                }
            }
        }

        private void StartSignIn(bool forceLogin)
        {
            CancelPendingSignIn();

            TcpListener listener = new TcpListener(IPAddress.Loopback, 0);
            int port;
            int myGen;
            try
            {
                listener.Start(4);
                port = ((IPEndPoint)listener.LocalEndpoint).Port;
            }
            catch (Exception ex)
            {
                MessageBox.Show("Unable to open local sign-in listener: " + ex.Message, "Nomsod Mini", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return;
            }

            string codeVerifier = RandomBase64Url(32);
            string codeChallenge = Sha256Base64Url(codeVerifier);
            string expectedState = RandomBase64Url(24);
            string redirectUri = "http://127.0.0.1:" + port + "/callback";
            string deviceName = (Environment.MachineName ?? "Windows PC").Trim();
            if (deviceName.Length > 80) deviceName = deviceName.Substring(0, 80);

            string authUrl = _miniBaseUrl + "/enroll/desktop/start"
                + "?redirect_uri=" + Uri.EscapeDataString(redirectUri)
                + "&code_challenge=" + Uri.EscapeDataString(codeChallenge)
                + "&code_challenge_method=S256"
                + "&state=" + Uri.EscapeDataString(expectedState)
                + "&platform=win32"
                + "&device_name=" + Uri.EscapeDataString(deviceName)
                + (forceLogin ? "&prompt=login" : "");

            lock (_authLock)
            {
                _authListener = listener;
                _authInProgress = true;
                myGen = _authGeneration;
            }
            RefreshUi();

            Thread worker = new Thread(delegate()
            {
                RunLoopbackCallback(listener, myGen, redirectUri, codeVerifier, expectedState, deviceName);
            });
            worker.IsBackground = true;
            worker.Start();

            OpenBrowserUrl(authUrl);
        }

        private void RunLoopbackCallback(
            TcpListener listener,
            int generation,
            string redirectUri,
            string codeVerifier,
            string expectedState,
            string defaultDeviceName)
        {
            DateTime deadline = DateTime.UtcNow.AddMinutes(10);
            try
            {
                while (IsAuthGenerationActive(generation) && DateTime.UtcNow < deadline)
                {
                    if (!listener.Pending())
                    {
                        Thread.Sleep(100);
                        continue;
                    }
                    using (TcpClient client = listener.AcceptTcpClient())
                    {
                        client.ReceiveTimeout = 5000;
                        client.SendTimeout = 5000;
                        using (NetworkStream stream = client.GetStream())
                        {
                            string requestLine = ReadHttpRequestLine(stream);
                            if (string.IsNullOrEmpty(requestLine)) continue;
                            string[] parts = requestLine.Split(' ');
                            if (parts.Length < 2) continue;
                            string target = parts[1];
                            if (!target.StartsWith("/callback", StringComparison.Ordinal))
                            {
                                WriteHttpHtml(stream, "404 Not Found", RenderCallbackHtml("Not found", "Return to your Nomsod Mini sign-in tab.", null));
                                continue;
                            }

                            Dictionary<string, string> query = ParseQueryString(target);
                            string err = GetDictStringPlain(query, "error");
                            string state = GetDictStringPlain(query, "state");
                            string code = GetDictStringPlain(query, "code");

                            if (!FixedTimeEquals(state, expectedState))
                            {
                                WriteHttpHtml(stream, "400 Bad Request", RenderCallbackHtml("Sign-in cancelled", "State verification failed. Please click Sign in with Google from the Nomsod Mini tray icon again.", null));
                                FinishSignInError(generation, "Sign-in state mismatch. Please try again.");
                                return;
                            }
                            if (!string.IsNullOrEmpty(err))
                            {
                                WriteHttpHtml(stream, "200 OK", RenderCallbackHtml("Sign-in cancelled", "No changes were made to this computer. You can close this tab.", null));
                                FinishSignInError(generation, "Sign-in was cancelled.");
                                return;
                            }
                            if (string.IsNullOrEmpty(code))
                            {
                                WriteHttpHtml(stream, "400 Bad Request", RenderCallbackHtml("Missing code", "Authorization code was missing. Please try again from the tray icon.", null));
                                FinishSignInError(generation, "Missing authorization code.");
                                return;
                            }

                            string exchangeError;
                            Dictionary<string, object> result = ExchangeDesktopCode(code, codeVerifier, redirectUri, out exchangeError);
                            if (result == null)
                            {
                                WriteHttpHtml(stream, "400 Bad Request", RenderCallbackHtml("Connection failed", "Could not finish enrolling this computer (" + exchangeError + "). Please try again.", null));
                                FinishSignInError(generation, "Enrollment failed: " + exchangeError);
                                return;
                            }

                            SaveEnrollmentResult(result, defaultDeviceName);
                            string wsSlug = GetDictString(result, "clusterSlug");
                            string email = GetDictString(result, "userEmail");
                            string portalUrl = GetDictString(result, "portalUrl");
                            string msg = "Connected as " + email + (string.IsNullOrEmpty(wsSlug) ? "" : (" to workspace " + wsSlug)) + ". You can close this tab and use the Nomsod Mini tray icon to copy your MCP URL for Gemini.";
                            WriteHttpHtml(stream, "200 OK", RenderCallbackHtml("Computer connected", msg, portalUrl));

                            BeginUiAction(delegate
                            {
                                ClearAuthStateIfCurrent(generation);
                                ReloadStateFromDisk();
                                RestartAgent();
                                ShowBalloon("Nomsod Mini Connected", "Signed in as " + email + ". Right-click the tray icon to copy MCP URL for Gemini.", ToolTipIcon.Info);
                            });
                            return;
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                if (IsAuthGenerationActive(generation))
                {
                    AppendLog("[control] Sign-in callback error: " + ex.Message);
                    FinishSignInError(generation, "Sign-in interrupted: " + ex.Message);
                }
            }
            finally
            {
                try { listener.Stop(); } catch { }
                BeginUiAction(delegate
                {
                    ClearAuthStateIfCurrent(generation);
                    RefreshUi();
                });
            }
        }

        private bool ClearAuthStateIfCurrent(int generation)
        {
            lock (_authLock)
            {
                if (_authGeneration == generation)
                {
                    _authInProgress = false;
                    _authListener = null;
                    return true;
                }
                return false;
            }
        }

        private void FinishSignInError(int generation, string message)
        {
            BeginUiAction(delegate
            {
                if (!ClearAuthStateIfCurrent(generation)) return;
                RefreshUi();
                ShowBalloon("Nomsod Mini", message, ToolTipIcon.Warning);
            });
        }

        private Dictionary<string, object> ExchangeDesktopCode(
            string code,
            string codeVerifier,
            string redirectUri,
            out string errorOut)
        {
            errorOut = "unknown_error";
            try
            {
                string endpoint = _miniBaseUrl + "/enroll/desktop/exchange";
                HttpWebRequest req = (HttpWebRequest)WebRequest.Create(endpoint);
                req.Method = "POST";
                req.ContentType = "application/json; charset=utf-8";
                req.Timeout = 20000;
                req.ReadWriteTimeout = 20000;

                Dictionary<string, object> payload = new Dictionary<string, object>();
                payload["code"] = code;
                payload["codeVerifier"] = codeVerifier;
                payload["redirectUri"] = redirectUri;
                byte[] bodyBytes = Encoding.UTF8.GetBytes(_json.Serialize(payload));
                req.ContentLength = bodyBytes.Length;
                using (Stream reqStream = req.GetRequestStream())
                {
                    reqStream.Write(bodyBytes, 0, bodyBytes.Length);
                }

                using (HttpWebResponse resp = (HttpWebResponse)req.GetResponse())
                using (StreamReader reader = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                {
                    string raw = reader.ReadToEnd();
                    Dictionary<string, object> parsed = _json.Deserialize<Dictionary<string, object>>(raw);
                    if (parsed == null ||
                        string.IsNullOrWhiteSpace(GetDictString(parsed, "deviceToken")) ||
                        string.IsNullOrWhiteSpace(GetDictString(parsed, "gatewayUrl")) ||
                        string.IsNullOrWhiteSpace(GetDictString(parsed, "innerDeviceId")))
                    {
                        errorOut = "incomplete_response";
                        return null;
                    }
                    errorOut = null;
                    return parsed;
                }
            }
            catch (WebException wex)
            {
                errorOut = wex.Message;
                try
                {
                    if (wex.Response != null)
                    {
                        using (StreamReader reader = new StreamReader(wex.Response.GetResponseStream(), Encoding.UTF8))
                        {
                            string rawErr = reader.ReadToEnd();
                            Dictionary<string, object> parsedErr = _json.Deserialize<Dictionary<string, object>>(rawErr);
                            string codeStr = parsedErr != null ? GetDictString(parsedErr, "error") : null;
                            if (!string.IsNullOrEmpty(codeStr)) errorOut = codeStr;
                        }
                    }
                }
                catch
                {
                }
                return null;
            }
            catch (Exception ex)
            {
                errorOut = ex.Message;
                return null;
            }
        }

        private void SaveEnrollmentResult(Dictionary<string, object> result, string fallbackName)
        {
            Directory.CreateDirectory(_installDir);
            Directory.CreateDirectory(_appDir);

            string innerDeviceId = GetDictString(result, "innerDeviceId");
            string deviceToken = GetDictString(result, "deviceToken");
            string gatewayUrl = CleanEnv(GetDictString(result, "gatewayUrl"));
            string clusterId = GetDictString(result, "clusterId");
            string clusterSlug = GetDictString(result, "clusterSlug");
            string clusterName = GetDictString(result, "clusterName");
            string userEmail = GetDictString(result, "userEmail");
            string accessMode = GetDictString(result, "accessMode");
            string baseUrl = GetDictString(result, "miniBaseUrl");
            if (string.IsNullOrWhiteSpace(baseUrl)) baseUrl = _miniBaseUrl;
            baseUrl = baseUrl.Trim().TrimEnd('/');
            string mcpUrl = GetDictString(result, "mcpUrl");
            if (string.IsNullOrWhiteSpace(mcpUrl)) mcpUrl = baseUrl + "/c/" + clusterId + "/mcp";
            string portalUrl = GetDictString(result, "portalUrl");
            if (string.IsNullOrWhiteSpace(portalUrl)) portalUrl = baseUrl + "/portal/c/" + clusterId;
            string displayName = GetDictString(result, "displayName");
            if (string.IsNullOrWhiteSpace(displayName)) displayName = fallbackName;

            Dictionary<string, object> identity = new Dictionary<string, object>();
            identity["deviceId"] = innerDeviceId;
            identity["deviceToken"] = deviceToken;
            identity["displayName"] = displayName;
            WriteFileAtomic(_identityPath, _json.Serialize(identity) + "\n", true);

            string[] envLines = new string[]
            {
                "NOMSOD_MINI_MODE=1",
                "NOMSOD_GATEWAY_WS=" + gatewayUrl,
                "NOMSOD_IDENTITY_PATH=" + CleanEnv(_identityPath),
                "NOMSOD_DEVICE_NAME=" + CleanEnv(displayName),
                "NOMSOD_AGENT_INSTALL_ROLE=agent",
                "NOMSOD_SSH_MESH_ENABLED=0",
                "NOMSOD_ALLOW_AUTOLOGON=0",
                "NOMSOD_CDP_AUTO_ENABLE=0"
            };
            WriteFileAtomic(_envPath, string.Join("\n", envLines) + "\n", true);

            MiniMeta meta = new MiniMeta();
            meta.miniBaseUrl = baseUrl;
            meta.clusterId = clusterId;
            meta.clusterSlug = clusterSlug;
            meta.clusterName = clusterName;
            meta.innerDeviceId = innerDeviceId;
            meta.displayName = displayName;
            meta.userEmail = userEmail;
            meta.mcpUrl = mcpUrl;
            meta.portalUrl = portalUrl;
            meta.accessMode = accessMode;
            meta.enrolledAt = DateTime.UtcNow.ToString("o");
            WriteFileAtomic(_metaPath, _json.Serialize(meta) + "\n", false);
        }

        private static string CleanEnv(string value)
        {
            return (value ?? "").Replace("\r", "").Replace("\n", "");
        }

        private static void WriteFileAtomic(string targetPath, string content, bool restrictAcl)
        {
            string tempPath = targetPath + ".tmp." + Guid.NewGuid().ToString("N");
            UTF8Encoding utf8NoBom = new UTF8Encoding(false);
            File.WriteAllText(tempPath, content, utf8NoBom);
            if (restrictAcl)
            {
                ApplyCurrentUserOnlyAcl(tempPath);
            }
            if (File.Exists(targetPath))
            {
                File.Replace(tempPath, targetPath, null);
            }
            else
            {
                File.Move(tempPath, targetPath);
            }
            if (restrictAcl)
            {
                ApplyCurrentUserOnlyAcl(targetPath);
            }
        }

        private static void ApplyCurrentUserOnlyAcl(string filePath)
        {
            FileSecurity security = new FileSecurity();
            security.SetAccessRuleProtection(true, false);
            SecurityIdentifier userSid = WindowsIdentity.GetCurrent().User;
            security.AddAccessRule(new FileSystemAccessRule(
                userSid,
                FileSystemRights.FullControl,
                AccessControlType.Allow
            ));
            File.SetAccessControl(filePath, security);
        }

        private static string ReadHttpRequestLine(NetworkStream stream)
        {
            byte[] buf = new byte[16384];
            int total = 0;
            while (total < buf.Length)
            {
                int n = stream.Read(buf, total, buf.Length - total);
                if (n <= 0) break;
                total += n;
                string soFar = Encoding.ASCII.GetString(buf, 0, total);
                int idx = soFar.IndexOf("\r\n", StringComparison.Ordinal);
                if (idx >= 0)
                {
                    return soFar.Substring(0, idx);
                }
            }
            return null;
        }

        private static void WriteHttpHtml(NetworkStream stream, string status, string html)
        {
            byte[] body = Encoding.UTF8.GetBytes(html);
            string headers = "HTTP/1.1 " + status + "\r\n"
                + "Content-Type: text/html; charset=utf-8\r\n"
                + "Content-Length: " + body.Length + "\r\n"
                + "Cache-Control: no-store\r\n"
                + "X-Content-Type-Options: nosniff\r\n"
                + "Connection: close\r\n\r\n";
            byte[] headerBytes = Encoding.ASCII.GetBytes(headers);
            stream.Write(headerBytes, 0, headerBytes.Length);
            stream.Write(body, 0, body.Length);
            stream.Flush();
        }

        private static string RenderCallbackHtml(string heading, string message, string portalUrl)
        {
            string link = "";
            if (!string.IsNullOrWhiteSpace(portalUrl))
            {
                link = "<p style=\"margin-top:18px\"><a href=\"" + HtmlEncode(portalUrl)
                    + "\" style=\"display:inline-block;padding:10px 16px;border-radius:8px;background:#f4f4f6;color:#0a0a0c;text-decoration:none;font-weight:600\">Open Web Portal</a></p>";
            }
            return "<!doctype html><html><head><meta charset=\"utf-8\" /><title>" + HtmlEncode(heading)
                + " — Nomsod Mini</title></head><body style=\"margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0c;color:#f4f4f6;font-family:-apple-system,Segoe UI,sans-serif;padding:24px\">"
                + "<div style=\"max-width:440px;background:#121216;border:1px solid #26262e;border-radius:14px;padding:26px\">"
                + "<div style=\"font-size:12px;color:#a1a1aa;text-transform:uppercase;font-weight:700;margin-bottom:6px\">Nomsod Mini</div>"
                + "<h1 style=\"margin:0 0 8px;font-size:22px\">" + HtmlEncode(heading) + "</h1>"
                + "<p style=\"margin:0;color:#d4d4dc;font-size:14px;line-height:1.55\">" + HtmlEncode(message) + "</p>"
                + link + "</div></body></html>";
        }

        private static string HtmlEncode(string value)
        {
            return (value ?? "")
                .Replace("&", "&amp;")
                .Replace("<", "&lt;")
                .Replace(">", "&gt;")
                .Replace("\"", "&quot;")
                .Replace("'", "&#39;");
        }

        private static Dictionary<string, string> ParseQueryString(string target)
        {
            Dictionary<string, string> map = new Dictionary<string, string>(StringComparer.Ordinal);
            int qIdx = target.IndexOf('?');
            if (qIdx < 0 || qIdx + 1 >= target.Length) return map;
            string raw = target.Substring(qIdx + 1);
            string[] pairs = raw.Split('&');
            for (int i = 0; i < pairs.Length; i++)
            {
                if (string.IsNullOrEmpty(pairs[i])) continue;
                int eq = pairs[i].IndexOf('=');
                if (eq < 0)
                {
                    map[Uri.UnescapeDataString(pairs[i].Replace('+', ' '))] = "";
                }
                else
                {
                    string k = Uri.UnescapeDataString(pairs[i].Substring(0, eq).Replace('+', ' '));
                    string v = Uri.UnescapeDataString(pairs[i].Substring(eq + 1).Replace('+', ' '));
                    map[k] = v;
                }
            }
            return map;
        }

        private static string GetDictString(Dictionary<string, object> dict, string key)
        {
            object val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null)
            {
                return Convert.ToString(val);
            }
            return "";
        }

        private static string GetDictStringPlain(Dictionary<string, string> dict, string key)
        {
            string val;
            if (dict != null && dict.TryGetValue(key, out val) && val != null)
            {
                return val;
            }
            return "";
        }

        private static string RandomBase64Url(int byteCount)
        {
            byte[] bytes = new byte[byteCount];
            using (RNGCryptoServiceProvider rng = new RNGCryptoServiceProvider())
            {
                rng.GetBytes(bytes);
            }
            return ToBase64Url(bytes);
        }

        private static string Sha256Base64Url(string input)
        {
            using (SHA256 sha = SHA256.Create())
            {
                byte[] hash = sha.ComputeHash(Encoding.ASCII.GetBytes(input));
                return ToBase64Url(hash);
            }
        }

        private static string ToBase64Url(byte[] bytes)
        {
            return Convert.ToBase64String(bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=');
        }

        private static bool FixedTimeEquals(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            int diff = 0;
            for (int i = 0; i < a.Length; i++)
            {
                diff |= a[i] ^ b[i];
            }
            return diff == 0;
        }
    }
}
