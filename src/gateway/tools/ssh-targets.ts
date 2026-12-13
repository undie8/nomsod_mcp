import { z } from "zod";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerSshTargetTools(ctx: ToolRegistrationContext): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations
  } = ctx;

  server.registerTool(
    "list_ssh_targets",
    securedToolConfig(
      {
        title: "List agentless SSH targets",
        description:
          "List all cluster-synced agentless SSH target machines (Linux, macOS, NAS, Windows) registered in Nomsod Hub, along with ready-to-copy one-liner SSH key setup commands for POSIX and Windows.",
        inputSchema: z.object({})
      },
      readOnlyAnnotations
    ),
    async () => {
      if (!hub.listSshTargets) {
        throw new Error("SSH targets are not available on this gateway.");
      }
      return textResult(await hub.listSshTargets());
    }
  );

  server.registerTool(
    "save_ssh_target",
    securedToolConfig(
      {
        title: "Register or update an agentless SSH target",
        description:
          "Register or update a remote computer (Linux, macOS, NAS, or Windows with OpenSSH) as an agentless SSH target (deviceId: ssh_<id>) synced across all Nomsod cluster hubs. Returns one-liner key setup commands to authorize cluster SSH Mesh keys on the target.",
        inputSchema: z.object({
          id: z.string().min(1).max(48).optional().describe("Optional short slug ID (1-48 chars); auto-derived from label if omitted."),
          label: z.string().min(1).max(120).describe("Human-readable display label for the SSH target (1-120 chars)."),
          host: z.string().min(1).max(253).describe("Hostname, Tailscale IP, or IP address of the SSH server (max 253 chars)."),
          port: z.number().int().min(1).max(65535).optional().describe("SSH TCP port (1-65535, default 22)."),
          username: z.string().min(1).max(64).describe("SSH login username (1-64 chars)."),
          platform: z.enum(["linux", "macos", "windows", "unknown"]).optional().describe("Target OS hint ('linux', 'macos', 'windows', or 'unknown')."),
          viaNode: z.string().min(1).max(128).optional().describe("Preferred cluster node deviceId/name to initiate SSH connections from."),
          identityFile: z.string().min(1).max(300).optional().describe("Optional custom SSH private key path on the jump node (max 300 chars)."),
          tags: z.array(z.string().min(1).max(40)).max(12).optional().describe("Optional tags for grouping targets (max 12 tags, 40 chars each)."),
          notes: z.string().max(500).optional().describe("Optional operator notes (max 500 chars; never store secrets).")
        })
      },
      writeAnnotations
    ),
    async args => {
      if (!hub.saveSshTarget) {
        throw new Error("SSH targets are not available on this gateway.");
      }
      return textResult(await hub.saveSshTarget(args));
    }
  );

  server.registerTool(
    "test_ssh_target",
    securedToolConfig(
      {
        title: "Test connectivity to an agentless SSH target",
        description:
          "Probe an agentless SSH target (by id or ssh_<id> deviceId) from a cluster node (viaNode or automatic fallback), verifying key authentication, OS/platform detection, and updating its live online status across the cluster.",
        inputSchema: z.object({
          idOrDeviceId: z.string().min(1).max(64).describe("Target slug ID or ssh_<id> deviceId to probe."),
          viaNode: z.string().min(1).max(128).optional().describe("Optional cluster node deviceId/name to run the SSH probe from.")
        })
      },
      readOnlyAnnotations
    ),
    async ({ idOrDeviceId, viaNode }) => {
      if (!hub.testSshTarget) {
        throw new Error("SSH targets are not available on this gateway.");
      }
      return textResult(await hub.testSshTarget({ idOrDeviceId, viaNode }));
    }
  );

  server.registerTool(
    "delete_ssh_target",
    securedToolConfig(
      {
        title: "Delete an agentless SSH target",
        description:
          "Remove an agentless SSH target (by id or ssh_<id> deviceId) from Nomsod Hub and propagate the deletion across cluster peers.",
        inputSchema: z.object({
          idOrDeviceId: z.string().min(1).max(64).describe("Target slug ID or ssh_<id> deviceId to delete.")
        })
      },
      destructiveAnnotations
    ),
    async ({ idOrDeviceId }) => {
      if (!hub.deleteSshTarget) {
        throw new Error("SSH targets are not available on this gateway.");
      }
      return textResult(await hub.deleteSshTarget({ idOrDeviceId }));
    }
  );

  server.registerTool(
    "sync_ssh_target_keys",
    securedToolConfig(
      {
        title: "Sync cluster SSH keys to agentless SSH targets",
        description:
          "Synchronize all active cluster SSH Mesh public keys (and prune revoked keys) to one or all registered agentless SSH targets automatically via any online authorized cluster node.",
        inputSchema: z.object({
          idOrDeviceId: z.string().min(1).max(64).optional().describe("Target slug ID or ssh_<id> deviceId; omit to sync keys to all targets."),
          force: z.boolean().optional().describe("If true, force rewriting authorized_keys even when already up to date.")
        })
      },
      writeAnnotations
    ),
    async ({ idOrDeviceId, force }) => {
      if (!hub.syncSshTargetKeys) {
        throw new Error("SSH target key sync is not available on this gateway.");
      }
      return textResult(await hub.syncSshTargetKeys({ idOrDeviceId, force }));
    }
  );
}
