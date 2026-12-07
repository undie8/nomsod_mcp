# Third-Party Notices

Nomsod MCP integrates with the following optional external open-source components:

## Cua Driver (`cua-driver`)

- **Project:** https://github.com/trycua/cua (`libs/cua-driver`)
- **Copyright:** Cua AI, Inc. and contributors
- **License:** MIT License
- **Usage in Nomsod MCP:** Optional external background desktop automation engine invoked over `stdio` JSON-RPC by `src/agent/cua-helper.ts` and installed best-effort via `scripts/windows/ensure-cua-driver.ps1` and `scripts/macos/ensure-cua-driver.sh`. Exposed through Nomsod MCP's unified `desktop_*` tools.
- **Note on optional extensions:** Nomsod MCP does **not** install or bundle Cua's optional `cua-perception` (OmniParser) extension, which is distributed separately under AGPL-3.0-only.
