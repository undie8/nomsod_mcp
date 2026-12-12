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
          id: z.string().min(1).max(48).optional(),
          label: z.string().min(1).max(120),
          host: z.string().min(1).max(253),
          port: z.number().int().min(1).max(65535).optional(),
          username: z.string().min(1).max(64),
          platform: z.enum(["linux", "macos", "windows", "unknown"]).optional(),
          viaNode: z.string().min(1).max(128).optional(),
          identityFile: z.string().min(1).max(300).optional(),
          tags: z.array(z.string().min(1).max(40)).max(12).optional(),
          notes: z.string().max(500).optional()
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
          idOrDeviceId: z.string().min(1).max(64),
          viaNode: z.string().min(1).max(128).optional()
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
          idOrDeviceId: z.string().min(1).max(64)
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
          idOrDeviceId: z.string().min(1).max(64).optional(),
          force: z.boolean().optional()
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
