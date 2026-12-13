import Cocoa
import CryptoKit
import Darwin
import Foundation

struct MiniMeta: Codable {
    var miniBaseUrl: String?
    var clusterId: String?
    var clusterSlug: String?
    var clusterName: String?
    var innerDeviceId: String?
    var displayName: String?
    var userEmail: String?
    var mcpUrl: String?
    var portalUrl: String?
    var accessMode: String?
    var enrolledAt: String?
}

@main
final class NomsodMiniApp: NSObject, NSApplicationDelegate {
    private static let defaultMiniBaseUrl = "https://mini.nomsod.net"
    private static let agentLabel = "net.nomsod.mini.agent"

    private var installDir: URL!
    private var appDir: URL!
    private var logsDir: URL!
    private var identityPath: URL!
    private var envPath: URL!
    private var metaPath: URL!
    private var triggerFile: URL!
    private var launchAgentPath: URL!
    private var lockFd: Int32 = -1
    private var triggerSignInOnLaunch = false

    private var statusItem: NSStatusItem!
    private var miHeader = NSMenuItem(title: "Nomsod Mini", action: nil, keyEquivalent: "")
    private var miStatus = NSMenuItem(title: "Status: Not signed in", action: nil, keyEquivalent: "")
    private var miAccount = NSMenuItem(title: "Account: -", action: nil, keyEquivalent: "")
    private var miWorkspace = NSMenuItem(title: "Workspace: -", action: nil, keyEquivalent: "")
    private var miDevice = NSMenuItem(title: "Device: -", action: nil, keyEquivalent: "")
    private var miSignIn = NSMenuItem(title: "Sign in with Google...", action: #selector(handleSignIn), keyEquivalent: "")
    private var miCopyMcp = NSMenuItem(title: "Copy MCP URL (for Gemini)", action: #selector(handleCopyMcp), keyEquivalent: "")
    private var miOpenPortal = NSMenuItem(title: "Open Web Portal...", action: #selector(handleOpenPortal), keyEquivalent: "")
    private var miShowInfo = NSMenuItem(title: "Show Connection Info...", action: #selector(handleShowInfo), keyEquivalent: "")
    private var miSwitchAccount = NSMenuItem(title: "Switch Account / Re-sign in...", action: #selector(handleSwitchAccount), keyEquivalent: "")
    private var miSignOut = NSMenuItem(title: "Sign out & disconnect", action: #selector(handleSignOut), keyEquivalent: "")
    private var miRestart = NSMenuItem(title: "Restart Agent", action: #selector(handleRestartAgent), keyEquivalent: "")
    private var miLogs = NSMenuItem(title: "Open logs folder", action: #selector(handleOpenLogs), keyEquivalent: "")
    private var miQuit = NSMenuItem(title: "Quit Mini Control", action: #selector(handleQuit), keyEquivalent: "")

    private var meta = MiniMeta()
    private var miniBaseUrl = NomsodMiniApp.defaultMiniBaseUrl
    private var version = "0.0.0"
    private var isEnrolled = false
    private var agentRunning = false
    private var authInProgress = false
    private var authListenFd: Int32 = -1
    private var authGeneration = 0
    private let authLock = NSLock()
    private var pollTimer: Timer?
    private var tickCount = 0

    static func main() {
        let app = NSApplication.shared
        let delegate = NomsodMiniApp()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let args = CommandLine.arguments
        var customDir: String? = nil
        var i = 1
        while i < args.count {
            if args[i] == "--signin" {
                triggerSignInOnLaunch = true
            } else if args[i] == "--dir", i + 1 < args.count {
                customDir = args[i + 1]
                i += 1
            }
            i += 1
        }

        let home = FileManager.default.homeDirectoryForCurrentUser
        installDir = customDir != nil
            ? URL(fileURLWithPath: NSString(string: customDir!).expandingTildeInPath, isDirectory: true)
            : home.appendingPathComponent(".local/share/nomsod-mini", isDirectory: true)
        appDir = installDir.appendingPathComponent("app", isDirectory: true)
        logsDir = installDir.appendingPathComponent("logs", isDirectory: true)
        identityPath = installDir.appendingPathComponent("device.json")
        envPath = appDir.appendingPathComponent(".env")
        metaPath = installDir.appendingPathComponent("meta.json")
        triggerFile = installDir.appendingPathComponent(".trigger-signin")
        launchAgentPath = home.appendingPathComponent("Library/LaunchAgents/\(Self.agentLabel).plist")

        try? FileManager.default.createDirectory(at: installDir, withIntermediateDirectories: true)
        try? FileManager.default.createDirectory(at: logsDir, withIntermediateDirectories: true)

        if !acquireSingleInstanceLock() {
            if triggerSignInOnLaunch {
                try? "1".write(to: triggerFile, atomically: true, encoding: .utf8)
            }
            NSApp.terminate(nil)
            return
        }

        setupStatusItem()
        reloadStateFromDisk()
        refreshAgentStatusAsync()
        refreshMenu()

        pollTimer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            self?.onTick()
        }

        if triggerSignInOnLaunch && !isEnrolled {
            DispatchQueue.main.async { [weak self] in
                self?.startSignIn(forceLogin: false)
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        cancelPendingSignIn()
        if lockFd >= 0 {
            close(lockFd)
            lockFd = -1
        }
    }

    private func acquireSingleInstanceLock() -> Bool {
        let lockPath = installDir.appendingPathComponent(".control.lock").path
        let fd = open(lockPath, O_CREAT | O_RDWR, 0o600)
        if fd < 0 { return true }
        if flock(fd, LOCK_EX | LOCK_NB) != 0 {
            close(fd)
            return false
        }
        lockFd = fd
        return true
    }

    private func setupStatusItem() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let btn = statusItem.button {
            let iconUrl = installDir.appendingPathComponent("mini-icon.png")
            if let customImg = NSImage(contentsOf: iconUrl) {
                customImg.size = NSSize(width: 18, height: 18)
                customImg.isTemplate = false
                btn.image = customImg
            } else if let img = NSImage(systemSymbolName: "desktopcomputer", accessibilityDescription: "Nomsod Mini") {
                img.isTemplate = true
                btn.image = img
            } else {
                btn.title = "NM"
            }
            btn.toolTip = "Nomsod Mini"
        }

        let menu = NSMenu()
        menu.autoenablesItems = false
        for item in [miHeader, miStatus, miAccount, miWorkspace, miDevice] {
            item.isEnabled = false
            menu.addItem(item)
        }
        menu.addItem(NSMenuItem.separator())
        for item in [miSignIn, miCopyMcp, miOpenPortal, miShowInfo, miSwitchAccount, miSignOut] {
            item.target = self
            menu.addItem(item)
        }
        menu.addItem(NSMenuItem.separator())
        for item in [miRestart, miLogs] {
            item.target = self
            menu.addItem(item)
        }
        menu.addItem(NSMenuItem.separator())
        miQuit.target = self
        menu.addItem(miQuit)
        statusItem.menu = menu
    }

    private func onTick() {
        tickCount += 1
        if FileManager.default.fileExists(atPath: triggerFile.path) {
            try? FileManager.default.removeItem(at: triggerFile)
            if !isEnrolled {
                startSignIn(forceLogin: false)
            }
        }
        if tickCount % 4 == 0 {
            reloadStateFromDisk()
            refreshAgentStatusAsync()
        }
    }

    private func reloadStateFromDisk() {
        miniBaseUrl = Self.defaultMiniBaseUrl
        let baseFile = installDir.appendingPathComponent("mini-base-url.txt")
        if let raw = try? String(contentsOf: baseFile, encoding: .utf8) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if trimmed.hasPrefix("https://") || trimmed.hasPrefix("http://") {
                miniBaseUrl = trimmed
            }
        }

        version = "0.0.0"
        let verFile = appDir.appendingPathComponent("VERSION")
        if let rawVer = try? String(contentsOf: verFile, encoding: .utf8) {
            let trimmed = rawVer.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { version = trimmed }
        }

        var loaded = MiniMeta()
        if let data = try? Data(contentsOf: metaPath),
           let decoded = try? JSONDecoder().decode(MiniMeta.self, from: data) {
            loaded = decoded
        }

        var enrolled = false
        if FileManager.default.fileExists(atPath: identityPath.path),
           FileManager.default.fileExists(atPath: envPath.path),
           let idData = try? Data(contentsOf: identityPath),
           let obj = try? JSONSerialization.jsonObject(with: idData) as? [String: Any],
           let tok = obj["deviceToken"] as? String, !tok.isEmpty,
           let did = obj["deviceId"] as? String, !did.isEmpty {
            enrolled = true
            if (loaded.innerDeviceId ?? "").isEmpty { loaded.innerDeviceId = did }
            if (loaded.displayName ?? "").isEmpty, let dn = obj["displayName"] as? String {
                loaded.displayName = dn
            }
        }

        if let savedBase = loaded.miniBaseUrl, !savedBase.isEmpty {
            miniBaseUrl = savedBase.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        }
        if (loaded.mcpUrl ?? "").isEmpty, let cid = loaded.clusterId, !cid.isEmpty {
            loaded.mcpUrl = "\(miniBaseUrl)/c/\(cid)/mcp"
        }
        if (loaded.portalUrl ?? "").isEmpty {
            if let cid = loaded.clusterId, !cid.isEmpty {
                loaded.portalUrl = "\(miniBaseUrl)/portal/c/\(cid)"
            } else {
                loaded.portalUrl = "\(miniBaseUrl)/portal"
            }
        }

        meta = loaded
        isEnrolled = enrolled
    }

    private func statusText() -> String {
        if authInProgress { return "Waiting for Google sign-in..." }
        if !isEnrolled { return "Not signed in" }
        return agentRunning ? "Online" : "Offline"
    }

    private func refreshMenu() {
        let status = statusText()
        let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.boldSystemFont(ofSize: 13)]
        miHeader.attributedTitle = NSAttributedString(string: "Nomsod Mini v\(version)", attributes: attrs)
        miStatus.title = "Status: \(status)"

        let email = meta.userEmail ?? ""
        miAccount.isHidden = !(isEnrolled && !email.isEmpty)
        miAccount.title = "Account: \(email)"

        let ws = (meta.clusterSlug?.isEmpty == false ? meta.clusterSlug : meta.clusterId) ?? ""
        miWorkspace.isHidden = !(isEnrolled && !ws.isEmpty)
        miWorkspace.title = "Workspace: \(ws)"

        let dev = (meta.displayName?.isEmpty == false ? meta.displayName : meta.innerDeviceId) ?? ""
        miDevice.isHidden = !(isEnrolled && !dev.isEmpty)
        miDevice.title = "Device: \(dev)"

        miSignIn.isHidden = isEnrolled
        miCopyMcp.isEnabled = isEnrolled && !(meta.mcpUrl ?? "").isEmpty
        miSwitchAccount.isHidden = !isEnrolled
        miSignOut.isHidden = !isEnrolled
        miRestart.isEnabled = isEnrolled
        statusItem.button?.toolTip = "Nomsod Mini — \(status)"
    }

    private func refreshAgentStatusAsync() {
        guard isEnrolled else {
            agentRunning = false
            refreshMenu()
            return
        }
        let uid = getuid()
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let output = Self.runCommand("/bin/launchctl", ["print", "gui/\(uid)/\(Self.agentLabel)"])
            let running = output.contains("state = running") || output.contains("pid = ")
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.agentRunning = running
                self.refreshMenu()
            }
        }
    }

    @objc private func handleSignIn() {
        startSignIn(forceLogin: false)
    }

    @objc private func handleSwitchAccount() {
        startSignIn(forceLogin: true)
    }

    @objc private func handleCopyMcp() {
        guard let url = meta.mcpUrl, !url.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(url, forType: .string)
    }

    @objc private func handleOpenPortal() {
        let raw = (meta.portalUrl?.isEmpty == false ? meta.portalUrl! : "\(miniBaseUrl)/portal")
        if let url = URL(string: raw) {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func handleShowInfo() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Nomsod Mini — Connection Info"
        alert.alertStyle = .informational

        let wsDisplay: String
        if let slug = meta.clusterSlug, !slug.isEmpty, let cid = meta.clusterId, !cid.isEmpty {
            wsDisplay = "\(slug) (\(cid))"
        } else {
            wsDisplay = meta.clusterId ?? "-"
        }
        let summary = [
            "Version: v\(version)",
            "Status: \(statusText())",
            "Account: \(meta.userEmail ?? "-")",
            "Workspace: \(wsDisplay)",
            "Device: \(meta.displayName ?? "-")",
            "Device ID: \(meta.innerDeviceId ?? "-")",
            "MCP URL (Gemini): \(isEnrolled ? (meta.mcpUrl ?? "-") : "-")",
            "Web Portal: \(meta.portalUrl ?? "\(miniBaseUrl)/portal")"
        ].joined(separator: "\n")

        let scroll = NSScrollView(frame: NSRect(x: 0, y: 0, width: 440, height: 150))
        scroll.hasVerticalScroller = true
        scroll.borderType = .bezelBorder
        let tv = NSTextView(frame: scroll.bounds)
        tv.isEditable = false
        tv.isSelectable = true
        tv.font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
        tv.string = summary
        scroll.documentView = tv
        alert.accessoryView = scroll

        alert.addButton(withTitle: "Close")
        if isEnrolled, !(meta.mcpUrl ?? "").isEmpty {
            alert.addButton(withTitle: "Copy MCP URL")
        }
        alert.addButton(withTitle: "Open Web Portal")

        let resp = alert.runModal()
        if isEnrolled, !(meta.mcpUrl ?? "").isEmpty {
            if resp == .alertSecondButtonReturn { handleCopyMcp() }
            else if resp == .alertThirdButtonReturn { handleOpenPortal() }
        } else if resp == .alertSecondButtonReturn {
            handleOpenPortal()
        }
    }

    @objc private func handleSignOut() {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Sign out & disconnect?"
        alert.informativeText = "Local device credentials will be removed and the background agent will be stopped."
        alert.alertStyle = .warning
        alert.addButton(withTitle: "Sign Out")
        alert.addButton(withTitle: "Cancel")
        if alert.runModal() != .alertFirstButtonReturn { return }

        cancelPendingSignIn()
        revokeCurrentDeviceBestEffort()
        let uid = getuid()
        _ = Self.runCommand("/bin/launchctl", ["bootout", "gui/\(uid)/\(Self.agentLabel)"])
        try? FileManager.default.removeItem(at: identityPath)
        try? FileManager.default.removeItem(at: envPath)
        let cleared = MiniMeta(miniBaseUrl: miniBaseUrl, portalUrl: "\(miniBaseUrl)/portal")
        if let encoded = try? JSONEncoder().encode(cleared) {
            try? encoded.write(to: metaPath, options: .atomic)
        }
        agentRunning = false
        reloadStateFromDisk()
        refreshMenu()
    }

    private func revokeCurrentDeviceBestEffort() {
        guard let idData = try? Data(contentsOf: identityPath),
              let obj = try? JSONSerialization.jsonObject(with: idData) as? [String: Any],
              let tok = obj["deviceToken"] as? String, !tok.isEmpty,
              let url = URL(string: "\(miniBaseUrl)/agent/self-revoke") else {
            return
        }
        var req = URLRequest(url: url, timeoutInterval: 4)
        req.httpMethod = "POST"
        req.setValue("Bearer \(tok)", forHTTPHeaderField: "Authorization")
        let sem = DispatchSemaphore(value: 0)
        URLSession.shared.dataTask(with: req) { _, _, _ in
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 4.5)
    }

    @objc private func handleRestartAgent() {
        guard isEnrolled else { return }
        restartAgentLaunchAgent()
    }

    @objc private func handleOpenLogs() {
        try? FileManager.default.createDirectory(at: logsDir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(logsDir)
    }

    @objc private func handleQuit() {
        NSApp.terminate(nil)
    }

    private func ensureAgentPlist() {
        let startScript = installDir.appendingPathComponent("start-agent.sh").path
        let logFile = logsDir.appendingPathComponent("agent.log").path
        let esc = { (s: String) -> String in
            s.replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
        }
        let plist = """
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0"><dict>
          <key>Label</key><string>\(Self.agentLabel)</string>
          <key>ProgramArguments</key><array><string>\(esc(startScript))</string></array>
          <key>WorkingDirectory</key><string>\(esc(appDir.path))</string>
          <key>StandardOutPath</key><string>\(esc(logFile))</string>
          <key>StandardErrorPath</key><string>\(esc(logFile))</string>
          <key>RunAtLoad</key><true/>
          <key>KeepAlive</key><true/>
        </dict></plist>
        """
        try? FileManager.default.createDirectory(at: launchAgentPath.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? plist.write(to: launchAgentPath, atomically: true, encoding: .utf8)
    }

    private func restartAgentLaunchAgent() {
        ensureAgentPlist()
        let uid = getuid()
        let plistPath = launchAgentPath.path
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            _ = Self.runCommand("/bin/launchctl", ["bootout", "gui/\(uid)/\(Self.agentLabel)"])
            _ = Self.runCommand("/bin/launchctl", ["bootstrap", "gui/\(uid)", plistPath])
            _ = Self.runCommand("/bin/launchctl", ["kickstart", "-k", "gui/\(uid)/\(Self.agentLabel)"])
            Thread.sleep(forTimeInterval: 1.0)
            self?.refreshAgentStatusAsync()
        }
    }

    private func cancelPendingSignIn() {
        authLock.lock()
        authGeneration += 1
        authInProgress = false
        let fd = authListenFd
        authListenFd = -1
        authLock.unlock()
        if fd >= 0 {
            close(fd)
        }
    }

    private func startSignIn(forceLogin: Bool) {
        cancelPendingSignIn()
        let (fd, port) = Self.openLoopbackListener()
        guard fd >= 0, port > 0 else {
            showErrorAlert("Unable to open local loopback port for Google sign-in.")
            return
        }

        let codeVerifier = Self.randomBase64Url(32)
        let codeChallenge = Self.sha256Base64Url(codeVerifier)
        let expectedState = Self.randomBase64Url(24)
        let redirectUri = "http://127.0.0.1:\(port)/callback"
        let rawName = Host.current().localizedName ?? ProcessInfo.processInfo.hostName
        let deviceName = String(rawName.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80))

        var comps = URLComponents(string: "\(miniBaseUrl)/enroll/desktop/start")!
        var items = [
            URLQueryItem(name: "redirect_uri", value: redirectUri),
            URLQueryItem(name: "code_challenge", value: codeChallenge),
            URLQueryItem(name: "code_challenge_method", value: "S256"),
            URLQueryItem(name: "state", value: expectedState),
            URLQueryItem(name: "platform", value: "darwin"),
            URLQueryItem(name: "device_name", value: deviceName.isEmpty ? "Mac" : deviceName)
        ]
        if forceLogin {
            items.append(URLQueryItem(name: "prompt", value: "login"))
        }
        comps.queryItems = items

        authLock.lock()
        authListenFd = fd
        authInProgress = true
        let generation = authGeneration
        authLock.unlock()
        refreshMenu()

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            self?.runLoopbackServer(
                fd: fd,
                generation: generation,
                redirectUri: redirectUri,
                codeVerifier: codeVerifier,
                expectedState: expectedState,
                defaultDeviceName: deviceName.isEmpty ? "Mac" : deviceName
            )
        }

        if let url = comps.url {
            NSWorkspace.shared.open(url)
        }
    }

    private func isAuthCurrent(_ generation: Int) -> Bool {
        authLock.lock()
        defer { authLock.unlock() }
        return authGeneration == generation && authListenFd >= 0
    }

    private func clearAuthIfCurrent(_ generation: Int) {
        authLock.lock()
        var fdToClose: Int32 = -1
        if authGeneration == generation {
            authInProgress = false
            fdToClose = authListenFd
            authListenFd = -1
        }
        authLock.unlock()
        if fdToClose >= 0 { close(fdToClose) }
    }

    private func runLoopbackServer(
        fd: Int32,
        generation: Int,
        redirectUri: String,
        codeVerifier: String,
        expectedState: String,
        defaultDeviceName: String
    ) {
        defer {
            clearAuthIfCurrent(generation)
            DispatchQueue.main.async { [weak self] in self?.refreshMenu() }
        }
        let deadline = Date().addingTimeInterval(600)
        while isAuthCurrent(generation) && Date() < deadline {
            var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
            let pr = Darwin.poll(&pfd, 1, 250)
            if pr <= 0 { continue }
            var addr = sockaddr_in()
            var len = socklen_t(MemoryLayout<sockaddr_in>.size)
            let client = withUnsafeMutablePointer(to: &addr) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    accept(fd, $0, &len)
                }
            }
            if client < 0 { continue }
            var tv = timeval(tv_sec: 5, tv_usec: 0)
            setsockopt(client, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
            setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))

            guard let reqLine = Self.readRequestLine(client) else {
                close(client)
                continue
            }
            let parts = reqLine.split(separator: " ")
            guard parts.count >= 2 else {
                close(client)
                continue
            }
            let target = String(parts[1])
            if !target.hasPrefix("/callback") {
                Self.sendHtml(client, status: "404 Not Found", html: Self.callbackHtml(heading: "Not found", message: "Return to the Nomsod Mini sign-in tab.", portalUrl: nil))
                close(client)
                continue
            }

            let comps = URLComponents(string: "http://127.0.0.1\(target)")
            let query = Dictionary(uniqueKeysWithValues: (comps?.queryItems ?? []).map { ($0.name, $0.value ?? "") })
            let state = query["state"] ?? ""
            let err = query["error"] ?? ""
            let code = query["code"] ?? ""

            guard Self.fixedTimeEqual(state, expectedState) else {
                Self.sendHtml(client, status: "400 Bad Request", html: Self.callbackHtml(heading: "Sign-in cancelled", message: "State verification failed. Start Sign in with Google again from the menu bar.", portalUrl: nil))
                close(client)
                return
            }
            if !err.isEmpty || code.isEmpty {
                Self.sendHtml(client, status: "200 OK", html: Self.callbackHtml(heading: "Sign-in cancelled", message: "No changes were made to this Mac. You can close this tab.", portalUrl: nil))
                close(client)
                return
            }

            let result = exchangeCode(code: code, codeVerifier: codeVerifier, redirectUri: redirectUri)
            switch result {
            case .failure(let reason):
                Self.sendHtml(client, status: "400 Bad Request", html: Self.callbackHtml(heading: "Connection failed", message: "Could not complete enrollment (\(reason)). Please try again.", portalUrl: nil))
                close(client)
                DispatchQueue.main.async { [weak self] in
                    self?.showErrorAlert("Enrollment failed: \(reason)")
                }
                return
            case .success(let payload):
                do {
                    try saveEnrollment(payload: payload, fallbackName: defaultDeviceName)
                } catch {
                    Self.sendHtml(client, status: "500 Internal Server Error", html: Self.callbackHtml(heading: "Save failed", message: "Unable to write credentials locally.", portalUrl: nil))
                    close(client)
                    return
                }
                let email = payload["userEmail"] as? String ?? ""
                let slug = payload["clusterSlug"] as? String ?? ""
                let portalUrl = payload["portalUrl"] as? String
                let msg = "Connected as \(email)\(slug.isEmpty ? "" : " to workspace \(slug)"). You can close this tab and use the Nomsod Mini menu bar icon to copy your MCP URL for Gemini."
                Self.sendHtml(client, status: "200 OK", html: Self.callbackHtml(heading: "Mac connected", message: msg, portalUrl: portalUrl))
                close(client)
                DispatchQueue.main.async { [weak self] in
                    guard let self = self else { return }
                    self.clearAuthIfCurrent(generation)
                    self.reloadStateFromDisk()
                    self.refreshMenu()
                    self.restartAgentLaunchAgent()
                }
                return
            }
        }
    }

    private enum ExchangeError: Error, CustomStringConvertible {
        case message(String)
        var description: String {
            switch self { case .message(let m): return m }
        }
    }

    private func exchangeCode(code: String, codeVerifier: String, redirectUri: String) -> Result<[String: Any], ExchangeError> {
        guard let url = URL(string: "\(miniBaseUrl)/enroll/desktop/exchange") else {
            return .failure(.message("invalid_url"))
        }
        var req = URLRequest(url: url, timeoutInterval: 20)
        req.httpMethod = "POST"
        req.setValue("application/json; charset=utf-8", forHTTPHeaderField: "content-type")
        let body: [String: String] = [
            "code": code,
            "codeVerifier": codeVerifier,
            "redirectUri": redirectUri
        ]
        req.httpBody = try? JSONSerialization.data(withJSONObject: body)

        let sem = DispatchSemaphore(value: 0)
        var outcome: Result<[String: Any], ExchangeError> = .failure(.message("timeout"))
        URLSession.shared.dataTask(with: req) { data, response, error in
            defer { sem.signal() }
            if let error = error {
                outcome = .failure(.message(error.localizedDescription))
                return
            }
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            let obj = data.flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            guard status >= 200 && status < 300, let payload = obj,
                  let tok = payload["deviceToken"] as? String, !tok.isEmpty,
                  let ws = payload["gatewayUrl"] as? String, !ws.isEmpty,
                  let did = payload["innerDeviceId"] as? String, !did.isEmpty else {
                let codeStr = (obj?["error"] as? String) ?? "http_\(status)"
                outcome = .failure(.message(codeStr))
                return
            }
            outcome = .success(payload)
        }.resume()
        _ = sem.wait(timeout: .now() + 25)
        return outcome
    }

    private func saveEnrollment(payload: [String: Any], fallbackName: String) throws {
        try FileManager.default.createDirectory(at: installDir, withIntermediateDirectories: true)
        try FileManager.default.createDirectory(at: appDir, withIntermediateDirectories: true)

        let clean = { (s: String) -> String in
            s.replacingOccurrences(of: "\r", with: "").replacingOccurrences(of: "\n", with: "")
        }
        let innerDeviceId = payload["innerDeviceId"] as? String ?? ""
        let deviceToken = payload["deviceToken"] as? String ?? ""
        let gatewayUrl = clean(payload["gatewayUrl"] as? String ?? "")
        let clusterId = payload["clusterId"] as? String ?? ""
        let base = ((payload["miniBaseUrl"] as? String) ?? miniBaseUrl).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let serverDisplayName = (payload["displayName"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let resolvedDisplayName = serverDisplayName.isEmpty ? fallbackName : serverDisplayName

        let identityObj: [String: Any] = [
            "deviceId": innerDeviceId,
            "deviceToken": deviceToken,
            "displayName": resolvedDisplayName
        ]
        let idData = try JSONSerialization.data(withJSONObject: identityObj, options: [.prettyPrinted])
        try idData.write(to: identityPath, options: .atomic)
        chmod(identityPath.path, 0o600)

        let envText = [
            "NOMSOD_MINI_MODE=1",
            "NOMSOD_GATEWAY_WS=\(gatewayUrl)",
            "NOMSOD_IDENTITY_PATH=\(clean(identityPath.path))",
            "NOMSOD_DEVICE_NAME=\(clean(resolvedDisplayName))",
            "NOMSOD_AGENT_INSTALL_ROLE=agent",
            "NOMSOD_SSH_MESH_ENABLED=0",
            "NOMSOD_ALLOW_AUTOLOGON=0",
            "NOMSOD_CDP_AUTO_ENABLE=0"
        ].joined(separator: "\n") + "\n"
        try envText.write(to: envPath, atomically: true, encoding: .utf8)
        chmod(envPath.path, 0o600)

        let newMeta = MiniMeta(
            miniBaseUrl: base,
            clusterId: clusterId,
            clusterSlug: payload["clusterSlug"] as? String,
            clusterName: payload["clusterName"] as? String,
            innerDeviceId: innerDeviceId,
            displayName: resolvedDisplayName,
            userEmail: payload["userEmail"] as? String,
            mcpUrl: (payload["mcpUrl"] as? String) ?? "\(base)/c/\(clusterId)/mcp",
            portalUrl: (payload["portalUrl"] as? String) ?? "\(base)/portal/c/\(clusterId)",
            accessMode: payload["accessMode"] as? String,
            enrolledAt: ISO8601DateFormatter().string(from: Date())
        )
        let metaData = try JSONEncoder().encode(newMeta)
        try metaData.write(to: metaPath, options: .atomic)
    }

    private func showErrorAlert(_ msg: String) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = "Nomsod Mini"
        alert.informativeText = msg
        alert.alertStyle = .warning
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    private static func runCommand(_ path: String, _ args: [String]) -> String {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: path)
        proc.arguments = args
        let pipe = Pipe()
        proc.standardOutput = pipe
        proc.standardError = pipe
        do {
            try proc.run()
            proc.waitUntilExit()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            return String(data: data, encoding: .utf8) ?? ""
        } catch {
            return ""
        }
    }

    private static func openLoopbackListener() -> (Int32, UInt16) {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        if fd < 0 { return (-1, 0) }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindOk = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        if bindOk != 0 || listen(fd, 4) != 0 {
            close(fd)
            return (-1, 0)
        }
        var bound = sockaddr_in()
        var len = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameOk = withUnsafeMutablePointer(to: &bound) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &len)
            }
        }
        if nameOk != 0 {
            close(fd)
            return (-1, 0)
        }
        return (fd, UInt16(bigEndian: bound.sin_port))
    }

    private static func readRequestLine(_ client: Int32) -> String? {
        var buffer = [UInt8](repeating: 0, count: 16384)
        var total = 0
        while total < buffer.count {
            let n = recv(client, &buffer[total], buffer.count - total, 0)
            if n <= 0 { break }
            total += n
            if let text = String(bytes: buffer[0..<total], encoding: .ascii),
               let range = text.range(of: "\r\n") {
                return String(text[..<range.lowerBound])
            }
        }
        return nil
    }

    private static func sendHtml(_ client: Int32, status: String, html: String) {
        let body = Data(html.utf8)
        let header = "HTTP/1.1 \(status)\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: \(body.count)\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
        var full = Data(header.utf8)
        full.append(body)
        full.withUnsafeBytes { raw in
            guard let base = raw.baseAddress else { return }
            var sent = 0
            while sent < full.count {
                let n = send(client, base.advanced(by: sent), full.count - sent, 0)
                if n <= 0 { break }
                sent += n
            }
        }
    }

    private static func htmlEscape(_ s: String) -> String {
        s.replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
            .replacingOccurrences(of: "\"", with: "&quot;")
            .replacingOccurrences(of: "'", with: "&#39;")
    }

    private static func callbackHtml(heading: String, message: String, portalUrl: String?) -> String {
        let linkHtml: String
        if let p = portalUrl, !p.isEmpty {
            linkHtml = "<p style=\"margin-top:18px\"><a href=\"\(htmlEscape(p))\" style=\"display:inline-block;padding:10px 16px;border-radius:8px;background:#f4f4f6;color:#0a0a0c;text-decoration:none;font-weight:600\">Open Web Portal</a></p>"
        } else {
            linkHtml = ""
        }
        return "<!doctype html><html><head><meta charset=\"utf-8\" /><title>\(htmlEscape(heading)) — Nomsod Mini</title></head><body style=\"margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0a0a0c;color:#f4f4f6;font-family:-apple-system,sans-serif;padding:24px\"><div style=\"max-width:440px;background:#121216;border:1px solid #26262e;border-radius:14px;padding:26px\"><div style=\"font-size:12px;color:#a1a1aa;text-transform:uppercase;font-weight:700;margin-bottom:6px\">Nomsod Mini</div><h1 style=\"margin:0 0 8px;font-size:22px\">\(htmlEscape(heading))</h1><p style=\"margin:0;color:#d4d4dc;font-size:14px;line-height:1.55\">\(htmlEscape(message))</p>\(linkHtml)</div></body></html>"
    }

    private static func randomBase64Url(_ count: Int) -> String {
        var bytes = [UInt8](repeating: 0, count: count)
        arc4random_buf(&bytes, count)
        return base64Url(Data(bytes))
    }

    private static func sha256Base64Url(_ input: String) -> String {
        let digest = SHA256.hash(data: Data(input.utf8))
        return base64Url(Data(digest))
    }

    private static func base64Url(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private static func fixedTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        if ab.count != bb.count { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count { diff |= ab[i] ^ bb[i] }
        return diff == 0
    }
}
