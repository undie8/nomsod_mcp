import Cocoa
import CryptoKit
import Foundation

enum NomsodState {
    case online
    case agentOnly
    case offline
}

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var timer: Timer?
    private var headerMenuItem: NSMenuItem!
    private var statusMenuItem: NSMenuItem!
    private var deviceMenuItem: NSMenuItem!
    private var gatewayMenuItem: NSMenuItem!
    private var clusterHealthMenuItem: NSMenuItem!
    private var restartAgentItem: NSMenuItem!
    private var restartSupervisorItem: NSMenuItem!
    private var checkUpdatesItem: NSMenuItem!

    private let repoRoot: String
    private var env: [String: String] = [:]
    private var isCheckingUpdates = false
    private var isRefreshingStatus = false
    private var lastClusterHealthDetail: String = "Cluster health unavailable (Supervisor not running locally)."
    private var keysWindow: NSWindow?
    private var copyPayloads: [Int: (value: String, defaultTitle: String)] = [:]
    private var copyButtons: [Int: NSButton] = [:]

    override init() {
        if let configured = Bundle.main.object(forInfoDictionaryKey: "NomsodProjectRoot") as? String,
           !configured.isEmpty {
            repoRoot = configured
        } else {
            repoRoot = FileManager.default.currentDirectoryPath
        }
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        buildMenu()
        refreshStatus()

        timer = Timer.scheduledTimer(withTimeInterval: 5.0, repeats: true) { [weak self] _ in
            Task { @MainActor in
                self?.refreshStatus()
            }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
    }

    private func buildMenu() {
        let menu = NSMenu()
        menu.autoenablesItems = false

        headerMenuItem = NSMenuItem(title: "Nomsod MCP v\(appVersion())", action: nil, keyEquivalent: "")
        headerMenuItem.isEnabled = false
        menu.addItem(headerMenuItem)

        statusMenuItem = NSMenuItem(title: "Status: checking...", action: nil, keyEquivalent: "")
        statusMenuItem.isEnabled = false
        menu.addItem(statusMenuItem)

        deviceMenuItem = NSMenuItem(title: "Device: checking...", action: nil, keyEquivalent: "")
        deviceMenuItem.isEnabled = false
        menu.addItem(deviceMenuItem)

        gatewayMenuItem = NSMenuItem(title: "Gateway: checking...", action: nil, keyEquivalent: "")
        gatewayMenuItem.isEnabled = false
        menu.addItem(gatewayMenuItem)

        clusterHealthMenuItem = NSMenuItem(title: "Cluster: checking...", action: #selector(showClusterHealth), keyEquivalent: "")
        clusterHealthMenuItem.target = self
        menu.addItem(clusterHealthMenuItem)

        menu.addItem(.separator())

        let info = NSMenuItem(title: "Show Nomsod MCP info…", action: #selector(showInfo), keyEquivalent: "")
        info.target = self
        menu.addItem(info)

        let keys = NSMenuItem(title: "Setup info & keys…", action: #selector(revealKeys), keyEquivalent: "")
        keys.target = self
        menu.addItem(keys)

        let enroll = NSMenuItem(title: "Add new computer", action: nil, keyEquivalent: "")
        let enrollMenu = NSMenu(title: "Add new computer")

        let enrollWindows = NSMenuItem(title: "Copy Windows install command", action: #selector(copyWindowsEnrollment), keyEquivalent: "")
        enrollWindows.target = self
        enrollMenu.addItem(enrollWindows)

        let enrollMac = NSMenuItem(title: "Copy macOS install command", action: #selector(copyMacEnrollment), keyEquivalent: "")
        enrollMac.target = self
        enrollMenu.addItem(enrollMac)

        enroll.submenu = enrollMenu
        menu.addItem(enroll)

        let copyUrl = NSMenuItem(title: "Copy MCP URL", action: #selector(copyMcpUrl), keyEquivalent: "")
        copyUrl.target = self
        menu.addItem(copyUrl)

        let openHealth = NSMenuItem(title: "Open MCP health", action: #selector(openHealth), keyEquivalent: "")
        openHealth.target = self
        menu.addItem(openHealth)

        checkUpdatesItem = NSMenuItem(title: "Check for Updates…", action: #selector(checkForUpdates), keyEquivalent: "")
        checkUpdatesItem.target = self
        menu.addItem(checkUpdatesItem)

        menu.addItem(.separator())

        restartAgentItem = NSMenuItem(title: "Restart Agent", action: #selector(restartAgent), keyEquivalent: "")
        restartAgentItem.target = self
        menu.addItem(restartAgentItem)

        restartSupervisorItem = NSMenuItem(title: "Restart Supervisor", action: #selector(restartSupervisor), keyEquivalent: "")
        restartSupervisorItem.target = self
        menu.addItem(restartSupervisorItem)

        let restartAll = NSMenuItem(title: "Restart Nomsod MCP", action: #selector(restartAll), keyEquivalent: "")
        restartAll.target = self
        menu.addItem(restartAll)

        menu.addItem(.separator())

        let logs = NSMenuItem(title: "Open logs folder", action: #selector(openLogs), keyEquivalent: "")
        logs.target = self
        menu.addItem(logs)

        let quit = NSMenuItem(title: "Quit Control", action: #selector(quitControl), keyEquivalent: "q")
        quit.target = self
        menu.addItem(quit)

        statusItem.menu = menu
    }

    private func createStatusIcon(_ state: NomsodState) -> NSImage {
        if let iconPath = Bundle.main.path(forResource: "nomsod-mcp", ofType: "png"),
           let icon = NSImage(contentsOfFile: iconPath) {
            icon.size = NSSize(width: 18, height: 18)
            icon.isTemplate = false
            return icon
        }

        let image = NSImage(size: NSSize(width: 18, height: 18))
        image.lockFocus()
        guard let ctx = NSGraphicsContext.current?.cgContext else {
            image.unlockFocus()
            return image
        }

        let center = CGPoint(x: 9, y: 9)
        ctx.setStrokeColor(CGColor(gray: 0, alpha: 1))
        ctx.setFillColor(CGColor(gray: 0, alpha: 1))
        ctx.setLineWidth(1.2)

        // Milk drop outline.
        let p = CGMutablePath()
        p.move(to: CGPoint(x: center.x, y: 2.5))
        p.addCurve(
            to: CGPoint(x: 4.3, y: 10.5),
            control1: CGPoint(x: 7.2, y: 5.3),
            control2: CGPoint(x: 4.3, y: 7.7)
        )
        p.addCurve(
            to: CGPoint(x: 9, y: 15.5),
            control1: CGPoint(x: 4.3, y: 13.6),
            control2: CGPoint(x: 6.4, y: 15.5)
        )
        p.addCurve(
            to: CGPoint(x: 13.7, y: 10.5),
            control1: CGPoint(x: 11.6, y: 15.5),
            control2: CGPoint(x: 13.7, y: 13.6)
        )
        p.addCurve(
            to: CGPoint(x: 9, y: 2.5),
            control1: CGPoint(x: 13.7, y: 7.7),
            control2: CGPoint(x: 10.8, y: 5.3)
        )
        p.closeSubpath()

        switch state {
        case .online:
            ctx.addPath(p)
            ctx.fillPath()
            ctx.setBlendMode(.clear)
            ctx.fillEllipse(in: CGRect(x: 7.3, y: 9.0, width: 3.4, height: 3.4))
            ctx.setBlendMode(.normal)
        case .agentOnly:
            ctx.addPath(p)
            ctx.strokePath()
            ctx.fillEllipse(in: CGRect(x: 7.7, y: 9.4, width: 2.6, height: 2.6))
        case .offline:
            ctx.addPath(p)
            ctx.strokePath()
        }

        image.unlockFocus()
        image.isTemplate = true
        return image
    }

    private func refreshStatus() {
        headerMenuItem.title = "Nomsod MCP v\(appVersion())"
        env = readEnv()
        guard !isRefreshingStatus else { return }
        isRefreshingStatus = true

        let port = Int(env["NOMSOD_AGENT_GUARDIAN_HEALTH_PORT"] ?? "34122") ?? 34122
        let gatewayPort = Int(env["NOMSOD_GATEWAY_PORT"] ?? "3219") ?? 3219
        let controlPort = Int(env["NOMSOD_CONTROL_PORT"] ?? "") ?? (gatewayPort + 2)
        let keyFromFile = (try? String(contentsOfFile: repoRoot + "/data/control.key", encoding: .utf8))?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let controlKey = keyFromFile.isEmpty ? (env["NOMSOD_CONTROL_KEY"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines) : keyFromFile
        let identity = readIdentity()
        let displayName = stringValue(identity, key: "displayName") ?? env["NOMSOD_DEVICE_NAME"] ?? Host.current().localizedName ?? "Mac"
        let deviceId = stringValue(identity, key: "deviceId") ?? "(not paired)"
        let gatewayWs = env["NOMSOD_GATEWAY_WS"] ?? "(not configured)"

        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.isRefreshingStatus = false }

            async let agentJsonTask = Self.httpGetJson("http://127.0.0.1:\(port)/health")
            async let clusterJsonTask: [String: Any]? = controlKey.isEmpty
                ? nil
                : Self.httpGetJson("http://127.0.0.1:\(controlPort)/cluster/health", controlKey: controlKey)
            async let serviceFlagsTask: (Bool, Bool) = Task.detached(priority: .utility) {
                let agentExists = Self.launchServiceExistsSync("com.nomsod.mcp.agent", user: true)
                let supervisorExists =
                    Self.launchServiceExistsSync("com.nomsod.mcp.supervisor", user: true) ||
                    Self.launchServiceExistsSync("com.nomsod.mcp.supervisor", user: false)
                return (agentExists, supervisorExists)
            }.value

            let agentJson = await agentJsonTask
            let clusterJson = await clusterJsonTask
            let (agentExists, supervisorExists) = await serviceFlagsTask

            let agentOk = self.boolValue(agentJson, key: "ok")
            let connected = self.boolValue(agentJson, key: "gatewayConnected")

            let state: NomsodState
            if connected {
                state = .online
                self.statusMenuItem.title = "Status: Online"
            } else if agentOk {
                state = .agentOnly
                self.statusMenuItem.title = "Status: Agent running / Gateway offline"
            } else {
                state = .offline
                self.statusMenuItem.title = "Status: Offline"
            }

            self.deviceMenuItem.title = "Device: \(displayName) [\(self.shortId(deviceId))]"
            self.gatewayMenuItem.title = "Gateway: \(gatewayWs)"

            if let clusterJson {
                let summary = self.stringValue(clusterJson, key: "summaryLine") ?? "Cluster: Connected"
                let detail = self.stringValue(clusterJson, key: "detailText") ?? summary
                self.clusterHealthMenuItem.title = summary
                self.lastClusterHealthDetail = detail
            } else {
                self.clusterHealthMenuItem.title = "Cluster: Supervisor offline / Agent-only"
                self.lastClusterHealthDetail = "Cluster health is only available on nodes running the Nomsod Supervisor."
            }

            if let button = self.statusItem.button {
                button.image = self.createStatusIcon(state)
                button.imagePosition = .imageOnly
                button.title = ""
                button.toolTip = connected
                    ? "Nomsod MCP - Online"
                    : "Nomsod MCP - Offline"
            }

            self.restartAgentItem.isEnabled = agentExists
            self.restartSupervisorItem.isEnabled = supervisorExists
        }
    }

    private func appVersion() -> String {
        let path = repoRoot + "/VERSION"
        if let value = try? String(contentsOfFile: path, encoding: .utf8)
            .trimmingCharacters(in: .whitespacesAndNewlines),
           !value.isEmpty {
            return value
        }
        return "0.0.0"
    }

    private func readEnv() -> [String: String] {
        let path = repoRoot + "/.env"
        guard let text = try? String(contentsOfFile: path, encoding: .utf8) else { return [:] }

        var values: [String: String] = [:]
        for raw in text.components(separatedBy: .newlines) {
            let line = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if line.isEmpty || line.hasPrefix("#") { continue }
            guard let idx = line.firstIndex(of: "=") else { continue }
            let key = String(line[..<idx]).trimmingCharacters(in: .whitespaces)
            var value = String(line[line.index(after: idx)...]).trimmingCharacters(in: .whitespaces)
            if value.count >= 2,
               (value.hasPrefix("\"") && value.hasSuffix("\"")) ||
               (value.hasPrefix("'") && value.hasSuffix("'")) {
                value = String(value.dropFirst().dropLast())
            }
            values[key] = value
        }
        return values
    }

    private func identityPath() -> String {
        if let configured = env["NOMSOD_IDENTITY_PATH"], !configured.isEmpty {
            return NSString(string: configured).expandingTildeInPath
        }
        return NSString(string: "~/.nomsod-mcp/device.json").expandingTildeInPath
    }

    private func readIdentity() -> [String: Any] {
        guard let data = try? Data(contentsOf: URL(fileURLWithPath: identityPath())),
              let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else { return [:] }
        return object
    }

    private func boolValue(_ json: [String: Any]?, key: String) -> Bool {
        return json?[key] as? Bool ?? false
    }

    private func stringValue(_ json: [String: Any], key: String) -> String? {
        return json[key] as? String
    }

    private func shortId(_ id: String) -> String {
        if id.hasPrefix("(") || id.count <= 12 { return id }
        return String(id.prefix(12)) + "…"
    }

    private nonisolated static func httpGetJson(_ urlString: String, controlKey: String? = nil) async -> [String: Any]? {
        guard let url = URL(string: urlString) else { return nil }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 2)
        request.httpMethod = "GET"
        if let key = controlKey, !key.isEmpty {
            request.setValue(key, forHTTPHeaderField: "X-Nomsod-Control-Key")
        }
        do {
            let (data, response) = try await URLSession.shared.data(for: request)
            if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
                return nil
            }
            return try JSONSerialization.jsonObject(with: data) as? [String: Any]
        } catch {
            return nil
        }
    }

    private func publicBaseUrl() -> String {
        if let configured = env["NOMSOD_PUBLIC_BASE_URL"], !configured.isEmpty {
            return configured.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        }
        if let ws = env["NOMSOD_GATEWAY_WS"], let url = URL(string: ws), let host = url.host {
            return (url.scheme == "ws" ? "http://" : "https://") + host
        }
        return "https://mcp.nomsod.net"
    }

    private func mcpUrl() -> String { publicBaseUrl() + "/mcp" }

    @objc private func showClusterHealth() {
        refreshStatus()
        let alert = NSAlert()
        alert.messageText = "Nomsod MCP — Cluster Health"
        alert.informativeText = lastClusterHealthDetail
        alert.alertStyle = .informational
        alert.addButton(withTitle: "OK")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }

    @objc private func showInfo() {
        refreshStatus()
        let identity = readIdentity()
        let id = stringValue(identity, key: "deviceId") ?? "(not paired)"
        let isPaired = id != "(not paired)" && !id.isEmpty
        let name = stringValue(identity, key: "displayName") ?? env["NOMSOD_DEVICE_NAME"] ?? Host.current().localizedName ?? "Mac"

        let alert = NSAlert()
        alert.messageText = "Nomsod MCP v\(appVersion())"
        alert.informativeText = """
        Computer: \(Host.current().localizedName ?? "Mac")
        Device name: \(isPaired ? name : "(not paired)")
        Device ID: \(id)
        Platform: macOS
        Gateway: \(env["NOMSOD_GATEWAY_WS"] ?? "(not configured)")
        MCP: \(mcpUrl())
        Project: \(repoRoot)
        """
        alert.runModal()
    }

    private static func base64UrlEncode(_ data: Data) -> String {
        return data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    private func envTrimmed(_ key: String) -> String {
        return (env[key] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func resolveClusterKey() -> String {
        let explicitKey = envTrimmed("NOMSOD_CLUSTER_KEY")
        if !explicitKey.isEmpty { return explicitKey }

        let pairingToken = envTrimmed("NOMSOD_PAIRING_TOKEN")
        if pairingToken.isEmpty { return "" }

        var input = Data("nomsod-cluster-v1".utf8)
        input.append(0)
        input.append(Data(pairingToken.utf8))
        let digest = SHA256.hash(data: input)
        return Self.base64UrlEncode(Data(digest))
    }

    private func oauthClientId() -> String {
        let primary = envTrimmed("NOMSOD_OAUTH_CLIENT_ID")
        if !primary.isEmpty { return primary }
        let legacy = envTrimmed("NOMSOD_GEMINI_CLIENT_ID")
        return legacy.isEmpty ? "nomsod-mcp" : legacy
    }

    private func oauthClientSecret() -> String {
        let envSecretPrimary = envTrimmed("NOMSOD_OAUTH_CLIENT_SECRET")
        if !envSecretPrimary.isEmpty { return envSecretPrimary }
        let envSecretLegacy = envTrimmed("NOMSOD_GEMINI_CLIENT_SECRET")
        if !envSecretLegacy.isEmpty { return envSecretLegacy }

        let explicitPrimary = envTrimmed("NOMSOD_OAUTH_CLIENT_SECRET_PATH")
        let explicitPath = explicitPrimary.isEmpty ? envTrimmed("NOMSOD_GEMINI_CLIENT_SECRET_PATH") : explicitPrimary
        let clusterKey = resolveClusterKey()
        if !clusterKey.isEmpty && explicitPath.isEmpty {
            let key = SymmetricKey(data: Data(clusterKey.utf8))
            let mac = HMAC<SHA256>.authenticationCode(for: Data("nomsod-gemini-client-secret-v1".utf8), using: key)
            let derived = Self.base64UrlEncode(Data(mac))
            return "ngs_" + String(derived.prefix(32))
        }

        let secretPath = explicitPath.isEmpty
            ? repoRoot + "/data/gemini-client.secret"
            : NSString(string: explicitPath).expandingTildeInPath
        if let raw = try? String(contentsOfFile: secretPath, encoding: .utf8) {
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty { return trimmed }
        }
        return "(not generated yet)"
    }

    @objc private func revealKeys() {
        refreshStatus()

        let confirm = NSAlert()
        confirm.messageText = "Reveal sensitive keys?"
        confirm.informativeText = "Owner, pairing, OAuth client secret and device tokens are credentials. Only reveal them when you need to inspect or copy them."
        confirm.alertStyle = .warning
        confirm.addButton(withTitle: "Reveal")
        confirm.addButton(withTitle: "Cancel")
        guard confirm.runModal() == .alertFirstButtonReturn else { return }

        showSetupInfoWindow()
    }

    private func showSetupInfoWindow() {
        let identity = readIdentity()
        let mcp = mcpUrl()
        let authUrl = publicBaseUrl() + "/oauth/authorize"
        let tokenUrl = publicBaseUrl() + "/oauth/token"
        let clientId = oauthClientId()
        let clientSecret = oauthClientSecret()
        let scope = "mcp"

        let ownerRaw = envTrimmed("NOMSOD_OWNER_KEY")
        let pairingRaw = envTrimmed("NOMSOD_PAIRING_TOKEN")
        let owner = !ownerRaw.isEmpty ? ownerRaw : (!pairingRaw.isEmpty ? pairingRaw : "(not stored on this computer)")
        let pairing = !pairingRaw.isEmpty ? pairingRaw : "(not stored on this computer)"
        let deviceIdRaw = (stringValue(identity, key: "deviceId") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let deviceId = deviceIdRaw.isEmpty ? "(not paired)" : deviceIdRaw
        let deviceTokenRaw = (stringValue(identity, key: "deviceToken") ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let deviceToken = deviceTokenRaw.isEmpty ? "(not paired)" : deviceTokenRaw
        let gatewayWsRaw = envTrimmed("NOMSOD_GATEWAY_WS")
        let gatewayWs = gatewayWsRaw.isEmpty ? "wss://mcp.nomsod.net/agent" : gatewayWsRaw

        copyPayloads.removeAll()
        copyButtons.removeAll()
        var nextTag = 1

        func registerCopy(_ button: NSButton, value: String, defaultTitle: String) {
            let tag = nextTag
            nextTag += 1
            button.tag = tag
            button.target = self
            button.action = #selector(handleCopyButton(_:))
            copyPayloads[tag] = (value: value, defaultTitle: defaultTitle)
            copyButtons[tag] = button
        }

        func makeRow(label: String, value: String) -> NSView {
            let row = NSStackView()
            row.orientation = .horizontal
            row.alignment = .centerY
            row.spacing = 8

            let lbl = NSTextField(labelWithString: label)
            lbl.alignment = .right
            lbl.font = NSFont.systemFont(ofSize: 12)
            lbl.translatesAutoresizingMaskIntoConstraints = false
            lbl.widthAnchor.constraint(equalToConstant: 132).isActive = true

            let field = NSTextField(string: value)
            field.isEditable = false
            field.isSelectable = true
            field.isBezeled = true
            field.bezelStyle = .roundedBezel
            field.font = NSFont.monospacedSystemFont(ofSize: 11.5, weight: .regular)
            field.cell?.isScrollable = true
            field.cell?.wraps = false
            field.setContentHuggingPriority(.defaultLow, for: .horizontal)
            field.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

            let btn = NSButton(title: "Copy", target: nil, action: nil)
            btn.bezelStyle = .rounded
            btn.translatesAutoresizingMaskIntoConstraints = false
            btn.widthAnchor.constraint(equalToConstant: 74).isActive = true
            registerCopy(btn, value: value, defaultTitle: "Copy")

            row.addArrangedSubview(lbl)
            row.addArrangedSubview(field)
            row.addArrangedSubview(btn)
            return row
        }

        func makeSection(title: String, rows: [(String, String)]) -> NSBox {
            let box = NSBox()
            box.title = title
            box.titleFont = NSFont.boldSystemFont(ofSize: 12)
            box.contentViewMargins = NSSize(width: 12, height: 10)

            let stack = NSStackView()
            stack.orientation = .vertical
            stack.alignment = .leading
            stack.spacing = 8
            stack.translatesAutoresizingMaskIntoConstraints = false

            for (label, value) in rows {
                let row = makeRow(label: label, value: value)
                row.translatesAutoresizingMaskIntoConstraints = false
                stack.addArrangedSubview(row)
                row.widthAnchor.constraint(equalTo: stack.widthAnchor).isActive = true
            }

            let content = NSView()
            content.translatesAutoresizingMaskIntoConstraints = false
            box.contentView = content
            content.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 8),
                stack.bottomAnchor.constraint(equalTo: content.bottomAnchor, constant: -8),
                stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 10),
                stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -10)
            ])
            return box
        }

        let oauthBox = makeSection(title: "MCP OAuth Configuration", rows: [
            ("Server URL:", mcp),
            ("Authorization URL:", authUrl),
            ("Token URL:", tokenUrl),
            ("Client ID:", clientId),
            ("Client Secret:", clientSecret),
            ("Scope:", scope)
        ])

        let masterBox = makeSection(title: "Master Security Credentials", rows: [
            ("Owner Key:", owner),
            ("Pairing Token:", pairing),
            ("Device ID:", deviceId),
            ("Device Token:", deviceToken),
            ("Gateway WS:", gatewayWs)
        ])

        let oauthBundle = """
        Server URL: \(mcp)
        Authorization URL: \(authUrl)
        Token URL: \(tokenUrl)
        Client ID: \(clientId)
        Client Secret: \(clientSecret)
        Scope: \(scope)
        Owner Key: \(owner)
        """

        let everythingBundle = """
        === MCP OAuth Configuration ===
        MCP URL: \(mcp)
        Auth URL: \(authUrl)
        Token URL: \(tokenUrl)
        Client ID: \(clientId)
        Client Secret: \(clientSecret)
        Scope: \(scope)

        === Master Credentials ===
        Owner Key: \(owner)
        Pairing Token: \(pairing)
        Device ID: \(deviceId)
        Device Token: \(deviceToken)
        Gateway WS: \(gatewayWs)
        """

        let btnCopyOAuth = NSButton(title: "Copy OAuth Config", target: nil, action: nil)
        btnCopyOAuth.bezelStyle = .rounded
        registerCopy(btnCopyOAuth, value: oauthBundle, defaultTitle: "Copy OAuth Config")

        let btnCopyAll = NSButton(title: "Copy Everything", target: nil, action: nil)
        btnCopyAll.bezelStyle = .rounded
        registerCopy(btnCopyAll, value: everythingBundle, defaultTitle: "Copy Everything")

        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let btnClose = NSButton(title: "Close", target: self, action: #selector(closeKeysWindow))
        btnClose.bezelStyle = .rounded
        btnClose.keyEquivalent = "\u{1b}"

        let footer = NSStackView(views: [btnCopyOAuth, btnCopyAll, spacer, btnClose])
        footer.orientation = .horizontal
        footer.spacing = 8

        let rootStack = NSStackView(views: [oauthBox, masterBox, footer])
        rootStack.orientation = .vertical
        rootStack.alignment = .leading
        rootStack.spacing = 12
        rootStack.translatesAutoresizingMaskIntoConstraints = false

        let container = NSView(frame: NSRect(x: 0, y: 0, width: 680, height: 560))
        container.addSubview(rootStack)
        NSLayoutConstraint.activate([
            rootStack.topAnchor.constraint(equalTo: container.topAnchor, constant: 16),
            rootStack.bottomAnchor.constraint(equalTo: container.bottomAnchor, constant: -16),
            rootStack.leadingAnchor.constraint(equalTo: container.leadingAnchor, constant: 16),
            rootStack.trailingAnchor.constraint(equalTo: container.trailingAnchor, constant: -16),
            oauthBox.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            masterBox.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            footer.widthAnchor.constraint(equalTo: rootStack.widthAnchor)
        ])

        let window = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 680, height: 560),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        window.title = "Nomsod MCP - Setup Information & Keys"
        window.isReleasedWhenClosed = false
        window.contentView = container
        window.center()
        keysWindow = window

        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    @objc private func handleCopyButton(_ sender: NSButton) {
        let tag = sender.tag
        guard let info = copyPayloads[tag] else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(info.value, forType: .string)
        sender.title = "Copied!"
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard let self, let btn = self.copyButtons[tag], let current = self.copyPayloads[tag] else { return }
            if btn.title == "Copied!" {
                btn.title = current.defaultTitle
            }
        }
    }

    @objc private func closeKeysWindow() {
        keysWindow?.close()
    }

    @objc private func copyWindowsEnrollment() {
        Task { await copyEnrollmentCommand(platform: "windows") }
    }

    @objc private func copyMacEnrollment() {
        Task { await copyEnrollmentCommand(platform: "macos") }
    }

    private func copyEnrollmentCommand(platform: String) async {
        refreshStatus()

        guard let controlKey = readControlKey(), !controlKey.isEmpty else {
            showEnrollmentError("Local control key is unavailable. Restart Supervisor once and try again.")
            return
        }

        let gatewayPort = Int(env["NOMSOD_GATEWAY_PORT"] ?? "3219") ?? 3219
        let controlPort = Int(env["NOMSOD_CONTROL_PORT"] ?? String(gatewayPort + 2)) ?? (gatewayPort + 2)
        guard let url = URL(string: "http://127.0.0.1:\(controlPort)/enrollment/invite") else {
            showEnrollmentError("Invalid local control URL.")
            return
        }

        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.timeoutInterval = 5
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(controlKey, forHTTPHeaderField: "X-Nomsod-Control-Key")

        do {
            request.httpBody = try JSONSerialization.data(withJSONObject: [
                "platform": platform,
                "ttlSeconds": 600
            ])

            let (data, response) = try await URLSession.shared.data(for: request)
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else {
                showEnrollmentError("Supervisor rejected the enrollment request.")
                return
            }

            guard
                let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                let command = json[platform == "macos" ? "macosCommand" : "windowsCommand"] as? String,
                !command.isEmpty
            else {
                showEnrollmentError("Supervisor did not return an enrollment command.")
                return
            }

            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(command, forType: .string)

            let alert = NSAlert()
            alert.messageText = "Enrollment command copied"
            alert.informativeText = "\(platform == "macos" ? "macOS" : "Windows") install command is on the clipboard. The invite expires in 10 minutes."
            alert.runModal()
        } catch {
            showEnrollmentError(error.localizedDescription)
        }
    }

    @objc private func exportRecoveryKit() {
        let confirm = NSAlert()
        confirm.messageText = "Create sensitive recovery kit?"
        confirm.informativeText = "This ZIP can restore the same Nomsod cluster even if every Nomsod computer is wiped. Anyone who obtains it can restore the cluster. Save it only to protected external storage."
        confirm.alertStyle = .warning
        confirm.addButton(withTitle: "Export")
        confirm.addButton(withTitle: "Cancel")
        guard confirm.runModal() == .alertFirstButtonReturn else { return }

        let panel = NSSavePanel()
        panel.title = "Save Nomsod MCP Recovery Kit"
        panel.nameFieldStringValue = "Nomsod-Recovery-Kit-SENSITIVE.zip"
        panel.allowedContentTypes = []
        panel.canCreateDirectories = true
        guard panel.runModal() == .OK, let destination = panel.url?.path else { return }

        let script = repoRoot + "/scripts/recovery/export.sh"
        guard FileManager.default.fileExists(atPath: script) else {
            showEnrollmentError("Recovery exporter is not installed.")
            return
        }

        let root = repoRoot
        Task.detached(priority: .userInitiated) {
            let code = Self.runProcess("/bin/sh", [script, root, destination])
            await MainActor.run {
                if code != 0 {
                    self.showEnrollmentError("Recovery exporter failed with exit code \(code).")
                    return
                }

                let alert = NSAlert()
                alert.messageText = "Recovery kit created"
                alert.informativeText = "Store this ZIP outside Nomsod computers. It is the credential backup used to restore the same cluster when no old machine is available."
                alert.runModal()
            }
        }
    }

    private func readControlKey() -> String? {
        let path = repoRoot + "/data/control.key"
        guard let value = try? String(contentsOfFile: path, encoding: .utf8) else { return nil }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private func showEnrollmentError(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "Could not create enrollment command"
        alert.informativeText = message
        alert.alertStyle = .warning
        alert.runModal()
    }

    @objc private func copyMcpUrl() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(mcpUrl(), forType: .string)
    }

    @objc private func openHealth() {
        if let url = URL(string: publicBaseUrl() + "/health") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func checkForUpdates() {
        guard !isCheckingUpdates else { return }
        isCheckingUpdates = true
        checkUpdatesItem.title = "Checking for Updates…"
        checkUpdatesItem.isEnabled = false

        Task { @MainActor [weak self] in
            guard let self else { return }
            defer {
                self.isCheckingUpdates = false
                self.checkUpdatesItem.title = "Check for Updates…"
                self.checkUpdatesItem.isEnabled = true
            }

            self.env = self.readEnv()
            let current = self.appVersion()
            let manifestBaseUrl = self.publicBaseUrl() + "/releases/latest/macos.json"
            let fetchUrlString = "\(manifestBaseUrl)?t=\(Int(Date().timeIntervalSince1970))"

            guard let url = URL(string: fetchUrlString) else {
                self.showUpdateAlert(title: "Could not check for updates", message: "Invalid release manifest URL.", style: .warning)
                return
            }

            var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 10)
            request.httpMethod = "GET"
            request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
            request.setValue("no-cache", forHTTPHeaderField: "Pragma")
            request.setValue("Nomsod-MCP-Control/\(current)", forHTTPHeaderField: "User-Agent")

            do {
                let (data, response) = try await URLSession.shared.data(for: request)
                if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                    self.showUpdateAlert(title: "Could not check for updates", message: "Release server returned HTTP \(http.statusCode).", style: .warning)
                    return
                }
                guard
                    let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
                    let rawVersion = json["version"] as? String
                else {
                    self.showUpdateAlert(title: "Could not check for updates", message: "Release manifest is missing a version field.", style: .warning)
                    return
                }

                let latest = rawVersion.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !latest.isEmpty else {
                    self.showUpdateAlert(title: "Could not check for updates", message: "Release manifest returned an empty version.", style: .warning)
                    return
                }

                let cmp = self.compareSemver(latest, current)
                if cmp > 0 {
                    NSApp.activate(ignoringOtherApps: true)
                    let confirm = NSAlert()
                    confirm.messageText = "Update available"
                    confirm.informativeText = "Nomsod MCP v\(latest) is available (current: v\(current)).\n\nDownload and install now? Nomsod MCP will restart automatically when complete."
                    confirm.alertStyle = .informational
                    confirm.addButton(withTitle: "Update Now")
                    confirm.addButton(withTitle: "Later")
                    if confirm.runModal() == .alertFirstButtonReturn {
                        self.startBackgroundUpdate(manifestUrl: manifestBaseUrl, currentVersion: current, targetVersion: latest)
                    }
                } else if cmp == 0 {
                    self.showUpdateAlert(title: "You're up to date", message: "Nomsod MCP v\(current) is the latest version.", style: .informational)
                } else {
                    self.showUpdateAlert(title: "You're up to date", message: "Nomsod MCP v\(current) is newer than the latest published release (v\(latest)).", style: .informational)
                }
            } catch {
                self.showUpdateAlert(title: "Could not check for updates", message: error.localizedDescription, style: .warning)
            }
        }
    }

    private func startBackgroundUpdate(manifestUrl: String, currentVersion: String, targetVersion: String) {
        let script = repoRoot + "/scripts/macos/update.sh"
        guard FileManager.default.fileExists(atPath: script) else {
            showUpdateAlert(title: "Could not start update", message: "Updater script is not installed at \(script).", style: .warning)
            return
        }

        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        p.arguments = [script, repoRoot, manifestUrl]
        p.standardInput = FileHandle.nullDevice
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice

        do {
            try p.run()
            showUpdateAlert(
                title: "Update started",
                message: "Updating Nomsod MCP from v\(currentVersion) to v\(targetVersion) in the background. It will restart automatically when complete.",
                style: .informational
            )
        } catch {
            showUpdateAlert(title: "Could not start update", message: error.localizedDescription, style: .warning)
        }
    }

    private func showUpdateAlert(title: String, message: String, style: NSAlert.Style) {
        NSApp.activate(ignoringOtherApps: true)
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = message
        alert.alertStyle = style
        alert.addButton(withTitle: "OK")
        alert.runModal()
    }

    private func compareSemver(_ a: String, _ b: String) -> Int {
        let pa = a.split(separator: ".").map { Int($0) ?? 0 }
        let pb = b.split(separator: ".").map { Int($0) ?? 0 }
        let len = max(pa.count, pb.count)
        for i in 0..<len {
            let na = i < pa.count ? pa[i] : 0
            let nb = i < pb.count ? pb[i] : 0
            if na != nb { return na < nb ? -1 : 1 }
        }
        return 0
    }

    @objc private func openLogs() {
        let path = repoRoot + "/data/logs"
        try? FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
        NSWorkspace.shared.open(URL(fileURLWithPath: path))
    }

    private nonisolated static func launchServiceExistsSync(_ label: String, user: Bool) -> Bool {
        let domain = user ? "gui/\(getuid())" : "system"
        return runProcess("/bin/launchctl", ["print", "\(domain)/\(label)"]) == 0
    }

    private func restart(_ label: String) {
        Task.detached(priority: .userInitiated) { [weak self] in
            if Self.launchServiceExistsSync(label, user: true) {
                _ = Self.runProcess("/bin/launchctl", ["kickstart", "-k", "gui/\(getuid())/\(label)"])
            } else if Self.launchServiceExistsSync(label, user: false) {
                _ = Self.runProcess("/bin/launchctl", ["kickstart", "-k", "system/\(label)"])
            }
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            await MainActor.run { [weak self] in
                self?.refreshStatus()
            }
        }
    }

    @objc private func restartAgent() { restart("com.nomsod.mcp.agent") }
    @objc private func restartSupervisor() { restart("com.nomsod.mcp.supervisor") }

    @objc private func restartAll() {
        restart("com.nomsod.mcp.supervisor")
        restart("com.nomsod.mcp.agent")
    }

    private nonisolated static func runProcess(_ executable: String, _ args: [String]) -> Int32 {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: executable)
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do {
            try p.run()
            p.waitUntilExit()
            return p.terminationStatus
        } catch {
            return -1
        }
    }

    @objc private func quitControl() {
        NSApplication.shared.terminate(nil)
    }
}

@main
struct NomsodMcpControlApplication {
    @MainActor
    static func main() {
        let app = NSApplication.shared
        let delegate = AppDelegate()
        app.delegate = delegate
        app.run()
    }
}
