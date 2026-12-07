# TASK-20261208-macos-menubar-setup-keys-ui: Add per-field Copy buttons and MCP OAuth Client ID/Secret to macOS MenuBar

- Status: Completed
- Area: macos-ui
- Tags: macos, swift, menubar, oauth, ui
- Summary: Upgrade macOS MenuBar Setup info & keys window with MCP OAuth Client ID/Secret derivation, Master Security Credentials, and individual Copy buttons
- Owner: single-agent
- Scope: scripts/macos/NomsodMcpMenuBar.swift
- Excluded: Windows binaries, server OAuth code

## 1. Goal and acceptance
- Menu item `Setup info & keys…` opens confirmation alert, then displays a native macOS `NSWindow` (`Nomsod MCP - Setup Information & Keys`) with two sections (`MCP OAuth Configuration` and `Master Security Credentials`).
- Every row includes a selectable single-line monospaced field and an individual `Copy` button with temporary `Copied!` feedback, plus footer `Copy OAuth Config`, `Copy Everything`, and `Close` buttons.
- Derives `Client Secret` (`ngs_...`) via `CryptoKit` HMAC-SHA256 matching `src/gateway/oauth-store.ts` and `scripts/windows/NomsodMcpControl.cs`, and supports `NOMSOD_OAUTH_CLIENT_*` with `NOMSOD_GEMINI_CLIENT_*` fallback and `"nomsod-mcp"` default.
- Acceptance: Compiles cleanly with `/usr/bin/swiftc -parse-as-library -O ... -framework Cocoa` on `nomsod-mac`, Swift vs Node secret derivation parity passes, and `npm test` passes.

## 2. Findings & Context Discoveries
- `scripts/macos/NomsodMcpMenuBar.swift` previously showed a static `NSAlert` with only Owner key, Pairing key, Device token, and a single `Copy All` button — missing MCP OAuth Client ID/Secret and per-field Copy buttons.
- `nomsod-mac` runs Apple Swift 6.4.2 (`arm64-apple-macosx27.2.0`), where `AppDelegate` is `@MainActor`.

## 3. Slices
- [x] Slice 1: Upgrade `scripts/macos/NomsodMcpMenuBar.swift` with `CryptoKit` derivation and native `NSWindow` UI
- [x] Slice 2: Compile on `nomsod-mac`, verify Swift vs Node parity, and run `npm test`

## 4. Verification
- Check: `/usr/bin/swiftc -parse-as-library -O NomsodMcpMenuBar.swift -o /tmp/nomsod-menubar-check -framework Cocoa` on `nomsod-mac` (Swift 6.4.2) -> exit 0, 0 errors/warnings (`188K` binary built and cleaned up).
- Check: Swift `CryptoKit` vs Node `OAuthStore` `ngs_*` derivation parity -> `explicitMatch=True`, `pairingMatch=True`.
- Check: `npm test` -> 38 test files passed, 237/237 tests passed.
- Review: Self-review (single-agent mode 1).

## 5. Completion
- Completed macOS MenuBar `Setup info & keys…` native window with per-field `Copy` buttons and cluster-consistent OAuth Client ID / Client Secret derivation.
- Committed scoped files and bumped release `v0.4.56` on `main`, pushed to `origin/main`, and deployed cleanly via detached worktree (preserving unrelated `scripts/windows/autologon.ps1` untouched).
