import { z } from "zod";
import { getMcpRequestContext } from "../request-context.js";
import { textResult, type ToolRegistrationContext } from "../tool-security.js";

export function registerClusterContextTools(ctx: ToolRegistrationContext): void {
  const {
    server,
    hub,
    securedToolConfig,
    readOnlyAnnotations,
    writeAnnotations,
    destructiveAnnotations,
    productName
  } = ctx;
  const brand = productName ?? "Nomsod MCP";

  server.registerTool(
    "get_global_context",
    securedToolConfig(
      {
        title: "Read Nomsod global AGENTS.md and skills index",
        description:
          `Read ${brand}'s own cluster-synced global AGENTS.md policy and index of global skills (progressive disclosure). Works on any online node without needing a project path or source-code repo.`,
        inputSchema: z.object({
          maxPolicyBytes: z.number().int().min(1024).max(524288).optional().describe("Maximum UTF-8 bytes of global AGENTS.md policy to return."),
          maxSkills: z.number().int().min(1).max(200).optional().describe("Maximum number of global skill index entries to return.")
        })
      },
      readOnlyAnnotations
    ),
    async ({ maxPolicyBytes, maxSkills }) => {
      if (!hub.getGlobalContext) {
        throw new Error("Global profile service is not available on this gateway.");
      }
      return textResult(await hub.getGlobalContext({ maxPolicyBytes, maxSkills }));
    }
  );

  server.registerTool(
    "read_global_skill",
    securedToolConfig(
      {
        title: "Read a Nomsod global skill",
        description:
          "Read the full SKILL.md (or a supporting file) of a cluster-synced Nomsod global skill by name.",
        inputSchema: z.object({
          name: z.string().min(1).describe("Global skill name to read."),
          file: z.string().min(1).optional().describe("Optional relative supporting file path inside the skill (defaults to SKILL.md).")
        })
      },
      readOnlyAnnotations
    ),
    async ({ name, file }) => {
      if (!hub.readGlobalSkill) {
        throw new Error("Global profile service is not available on this gateway.");
      }
      return textResult(await hub.readGlobalSkill({ name, file }));
    }
  );

  server.registerTool(
    "save_global_policy",
    securedToolConfig(
      {
        title: "Save Nomsod global AGENTS.md",
        description:
          `Create or update ${brand}'s cluster-synced global AGENTS.md policy from any connected machine (no source-code access required) and immediately notify peer nodes to sync. expectedSha256 is required when overwriting an existing policy.`,
        inputSchema: z.object({
          content: z.string().describe("Full UTF-8 Markdown content of global AGENTS.md policy."),
          expectedSha256: z.string().length(64).optional().describe("Required SHA-256 hex of current policy when overwriting an existing AGENTS.md.")
        })
      },
      destructiveAnnotations
    ),
    async ({ content, expectedSha256 }) => {
      if (!hub.saveGlobalPolicy) {
        throw new Error("Global profile service is not available on this gateway.");
      }
      return textResult(await hub.saveGlobalPolicy({ content, expectedSha256 }));
    }
  );

  server.registerTool(
    "save_global_skill",
    securedToolConfig(
      {
        title: "Save a Nomsod global skill",
        description:
          "Create or update a cluster-synced Nomsod global skill (defaults to SKILL.md, or a supporting file inside the skill) from any connected machine and immediately notify peer nodes to sync. expectedSha256 is required when overwriting an existing file.",
        inputSchema: z.object({
          name: z.string().min(1).describe("Global skill name to create or update."),
          content: z.string().describe("Full UTF-8 content for the skill file."),
          file: z.string().min(1).optional().describe("Optional relative supporting file path inside the skill (defaults to SKILL.md)."),
          expectedSha256: z.string().length(64).optional().describe("Required SHA-256 hex of current file when overwriting an existing skill file.")
        })
      },
      destructiveAnnotations
    ),
    async ({ name, content, file, expectedSha256 }) => {
      if (!hub.saveGlobalSkill) {
        throw new Error("Global profile service is not available on this gateway.");
      }
      return textResult(await hub.saveGlobalSkill({ name, content, file, expectedSha256 }));
    }
  );

  server.registerTool(
    "delete_global_skill",
    securedToolConfig(
      {
        title: "Delete a Nomsod global skill",
        description:
          "Delete a cluster-synced Nomsod global skill (or a specific supporting file inside it) and propagate the deletion to peer nodes.",
        inputSchema: z.object({
          name: z.string().min(1).describe("Global skill name to delete."),
          file: z.string().min(1).optional().describe("Optional relative supporting file path inside the skill to delete instead of the entire skill.")
        })
      },
      destructiveAnnotations
    ),
    async ({ name, file }) => {
      if (!hub.deleteGlobalSkill) {
        throw new Error("Global profile service is not available on this gateway.");
      }
      return textResult(await hub.deleteGlobalSkill({ name, file }));
    }
  );

  server.registerTool(
    "list_sessions",
    securedToolConfig(
      {
        title: "List or search cluster-synced work sessions",
        description:
          "List or keyword-search compact summaries of active or completed cross-account work sessions synced across Nomsod nodes so you can pick up prior work without pasting chat links. Also flags stale active sessions (>7 days).",
        inputSchema: z.object({
          status: z.enum(["active", "done", "all"]).optional().describe("Filter sessions by lifecycle status (defaults to 'active', or 'all' when query is provided)."),
          tag: z.string().min(1).optional().describe("Filter sessions matching a specific tag."),
          accountEmail: z.string().min(1).max(254).optional().describe("Filter sessions associated with a specific account email."),
          chatPlatform: z.string().min(1).max(64).optional().describe("Filter sessions by chat platform (e.g. gemini, chatgpt, claude)."),
          repo: z.string().min(1).max(260).optional().describe("Filter sessions by related repo substring."),
          device: z.string().min(1).max(64).optional().describe("Filter sessions by device name/ID."),
          query: z
            .string()
            .min(1)
            .max(200)
            .optional()
            .describe(
              "Optional keyword/phrase search across title, summary, currentState, decisions, nextSteps, tags, accountEmails, chatTitle, and checkpoints (defaults status to 'all' when provided)."
            ),
          sinceMs: z.number().int().positive().optional().describe("Optional lower-bound Unix epoch ms (updatedAtMs >= sinceMs) for timeline filtering."),
          untilMs: z.number().int().positive().optional().describe("Optional upper-bound Unix epoch ms (updatedAtMs <= untilMs) for timeline filtering."),
          limit: z.number().int().min(1).max(50).optional().describe("Maximum number of sessions to return (1-50).")
        })
      },
      readOnlyAnnotations
    ),
    async ({ status, tag, accountEmail, chatPlatform, repo, device, query, sinceMs, untilMs, limit }) => {
      if (!hub.listSessions) {
        throw new Error("Session tracker service is not available on this gateway.");
      }
      return textResult(
        await hub.listSessions({ status, tag, accountEmail, chatPlatform, repo, device, query, sinceMs, untilMs, limit })
      );
    }
  );

  server.registerTool(
    "get_session",
    securedToolConfig(
      {
        title: "Read a cluster-synced work session",
        description:
          "Read a saved session's rolling summary, current state, decisions, next steps, and recent checkpoints. Omit sessionId to load the most recent active session. Defaults to compact mode (5 recent checkpoints) to keep context lean; pass mode='full' or checkpointLimit/checkpointOffset for large tasks.",
        inputSchema: z.object({
          sessionId: z.string().min(1).optional().describe("Session ID to load (omit to load the most recent active session)."),
          mode: z.enum(["compact", "full"]).optional().describe("Response verbosity: 'compact' (default, 5 recent checkpoints) or 'full'."),
          checkpointLimit: z.number().int().min(0).max(500).optional().describe("Maximum number of checkpoints to return."),
          checkpointOffset: z.number().int().min(0).max(500).optional().describe("Zero-based offset into checkpoint history for pagination.")
        })
      },
      readOnlyAnnotations
    ),
    async ({ sessionId, mode, checkpointLimit, checkpointOffset }) => {
      if (!hub.getSession) {
        throw new Error("Session tracker service is not available on this gateway.");
      }
      return textResult(
        await hub.getSession({ sessionId, mode, checkpointLimit, checkpointOffset })
      );
    }
  );

  server.registerTool(
    "save_session_checkpoint",
    securedToolConfig(
      {
        title: "Save or update a work session checkpoint",
        description:
          "Create a new session or update an existing session's rolling summary/state/decisions/nextSteps and append a milestone checkpoint note, syncing immediately across Nomsod nodes. Never include passwords, tokens, or secrets.",
        inputSchema: z.object({
          sessionId: z.string().min(1).optional().describe("Existing session ID to update, or custom slug for a new session (auto-generated when omitted)."),
          title: z.string().min(1).optional().describe("Human-readable session title."),
          tags: z.array(z.string()).optional().describe("Replaces existing tags when provided."),
          addTags: z.array(z.string()).optional().describe("Appends/merges tags into existing tags without overwriting."),
          relatedRepos: z.array(z.string()).optional().describe("Replaces existing relatedRepos when provided."),
          devices: z.array(z.string()).optional().describe("Replaces existing devices when provided."),
          summary: z.string().optional().describe("Rolling session summary (default limit: 8000 chars)."),
          currentState: z.string().optional().describe("Current work state snapshot (default limit: 8000 chars)."),
          decisions: z.array(z.string()).optional().describe("Replaces existing decisions list when provided (default limit: 50 items, 600 chars/item)."),
          appendDecisions: z.array(z.string()).optional().describe("Appends new items to existing decisions without overwriting (default limit: 50 items, 600 chars/item)."),
          nextSteps: z.array(z.string()).optional().describe("Replaces existing nextSteps list when provided (default limit: 50 items, 600 chars/item)."),
          appendNextSteps: z.array(z.string()).optional().describe("Appends new items to existing nextSteps without overwriting (default limit: 50 items, 600 chars/item)."),
          checkpointNote: z.string().optional().describe("Appended as a new timestamped checkpoint (default limit: 1200 chars; configurable via NOMSOD_SESSION_MAX_NOTE_CHARS)."),
          reopen: z.boolean().optional().describe("Must be true to update a session already marked done."),
          accountEmail: z.string().min(1).max(254).optional().describe("Active account email for multi-account chat discovery (auto-filled from OAuth identity when available)."),
          chatPlatform: z.string().min(1).max(64).optional().describe("Chat platform where this checkpoint was recorded (e.g. gemini, chatgpt, claude)."),
          chatTitle: z.string().min(1).max(200).optional().describe("Chat/thread title to help locate the original conversation."),
          conversationUrl: z.string().min(1).max(512).optional().describe("Optional https:// link to the original chat conversation."),
          relatedMemoryIds: z.array(z.string().min(1).max(96)).optional().describe("Optional related memoryId links."),
          expectedSha256: z.string().length(64).optional().describe("Optional optimistic concurrency guard matching the last read sha256.")
        })
      },
      writeAnnotations
    ),
    async params => {
      if (!hub.saveSessionCheckpoint) {
        throw new Error("Session tracker service is not available on this gateway.");
      }
      const reqCtx = getMcpRequestContext();
      return textResult(
        await hub.saveSessionCheckpoint({
          ...params,
          accountEmail: params.accountEmail ?? reqCtx?.accountEmail
        })
      );
    }
  );

  server.registerTool(
    "close_session",
    securedToolConfig(
      {
        title: "Close a completed work session",
        description:
          "Mark a cluster-synced work session as done with an optional final summary/note and sync across nodes.",
        inputSchema: z.object({
          sessionId: z.string().min(1).describe("Session ID to mark as done."),
          summary: z.string().optional().describe("Optional final session summary (default limit: 8000 chars)."),
          finalNote: z.string().optional().describe("Optional closing checkpoint note (default limit: 1200 chars; configurable via NOMSOD_SESSION_MAX_NOTE_CHARS).")
        })
      },
      writeAnnotations
    ),
    async ({ sessionId, summary, finalNote }) => {
      if (!hub.closeSession) {
        throw new Error("Session tracker service is not available on this gateway.");
      }
      return textResult(await hub.closeSession({ sessionId, summary, finalNote }));
    }
  );

  server.registerTool(
    "search_memories",
    securedToolConfig(
      {
        title: "Search or list cluster-synced long-term memories",
        description:
          "Search or list enduring cross-project long-term memories (environment facts, lessons learned, preferences, architecture notes) synced across Nomsod nodes.",
        inputSchema: z.object({
          query: z.string().min(1).max(200).optional().describe("Optional keyword/phrase search across memory titles, tags, and content."),
          category: z.string().min(1).max(48).optional().describe("Filter memories by category."),
          tag: z.string().min(1).max(48).optional().describe("Filter memories matching a specific tag."),
          accountEmail: z.string().min(1).max(254).optional().describe("Filter memories recorded under a specific account email."),
          observationType: z.enum(["fact", "decision", "bugfix", "gotcha", "rule_candidate"]).optional().describe("Filter by structured observation type."),
          needsReview: z.boolean().optional().describe("Filter Review Stack items awaiting human approval (true) or already approved (false)."),
          sinceMs: z.number().int().positive().optional().describe("Optional lower-bound Unix epoch ms (updatedAtMs >= sinceMs) for timeline filtering."),
          untilMs: z.number().int().positive().optional().describe("Optional upper-bound Unix epoch ms (updatedAtMs <= untilMs) for timeline filtering."),
          limit: z.number().int().min(1).max(50).optional().describe("Maximum number of memories to return (1-50)."),
          includeContent: z
            .boolean()
            .optional()
            .describe(
              "Include full memory content and sha256 inline (bounded to 32k total chars) to avoid a follow-up get_memory call."
            )
        })
      },
      readOnlyAnnotations
    ),
    async ({ query, category, tag, accountEmail, observationType, needsReview, sinceMs, untilMs, limit, includeContent }) => {
      if (!hub.searchMemories) {
        throw new Error("Long-term memory service is not available on this gateway.");
      }
      return textResult(
        await hub.searchMemories({ query, category, tag, accountEmail, observationType, needsReview, sinceMs, untilMs, limit, includeContent })
      );
    }
  );

  server.registerTool(
    "get_memory",
    securedToolConfig(
      {
        title: "Read a cluster-synced long-term memory",
        description:
          "Read the full content, revision, and SHA-256 of a specific cluster-synced long-term memory by memoryId. Previous revision history is omitted by default to keep context lean; pass includeHistory=true or revision='1.0' to inspect older snapshots.",
        inputSchema: z.object({
          memoryId: z.string().min(1).max(96).describe("Unique identifier of the long-term memory to read."),
          includeHistory: z
            .boolean()
            .optional()
            .describe("Set true to include saved previous revisions (up to 10) for reference or rollback."),
          revision: z
            .string()
            .regex(/^\d{1,6}\.\d{1,6}$/)
            .optional()
            .describe("Optional specific revision string (e.g. '1.0', '1.1') to retrieve as requestedRevision without loading full history.")
        })
      },
      readOnlyAnnotations
    ),
    async ({ memoryId, includeHistory, revision }) => {
      if (!hub.getMemory) {
        throw new Error("Long-term memory service is not available on this gateway.");
      }
      return textResult(await hub.getMemory({ memoryId, includeHistory, revision }));
    }
  );

  server.registerTool(
    "save_memory",
    securedToolConfig(
      {
        title: "Save or update a cluster-synced long-term memory",
        description:
          "Create or update an enduring long-term memory (facts, environment notes, lessons learned, preferences) and sync immediately across Nomsod nodes. Updates automatically snapshot the previous revision (bounded to 10) and bump the major.minor revision. Never store passwords, tokens, API keys, or secrets.",
        inputSchema: z.object({
          memoryId: z.string().min(1).max(96).optional().describe("Optional memory ID to update or create with a deterministic slug."),
          title: z.string().min(1).max(160).describe("Short descriptive title for the memory."),
          category: z.string().min(1).max(48).optional().describe("Optional category grouping (e.g. 'architecture', 'workflow', 'preference')."),
          tags: z.array(z.string()).optional().describe("Optional tags for discovery and filtering."),
          content: z.string().min(1).max(16000).describe("Full UTF-8 Markdown content of the memory (no secrets or credentials)."),
          expectedSha256: z.string().length(64).optional().describe("Optional optimistic concurrency SHA-256 hex guard when updating an existing memory."),
          accountEmail: z.string().min(1).max(254).optional().describe("Active account email for provenance (auto-filled from OAuth identity when available)."),
          chatPlatform: z.string().min(1).max(64).optional().describe("Chat platform where this memory was recorded."),
          sourceSessionId: z.string().min(1).max(96).optional().describe("Optional originating sessionId."),
          lastVerifiedAtMs: z.number().int().positive().optional().describe("Optional timestamp (epoch ms) when this fact was last verified."),
          expiresAtMs: z.number().int().positive().optional().describe("Optional expiry timestamp (epoch ms) for time-bound facts."),
          observationType: z.enum(["fact", "decision", "bugfix", "gotcha", "rule_candidate"]).optional().describe("Structured observation category (e.g. 'decision', 'bugfix', 'gotcha', 'rule_candidate')."),
          needsReview: z.boolean().optional().describe("Flag true to place this memory/rule candidate into the Review Stack awaiting user confirmation."),
          bump: z.enum(["minor", "major"]).optional().describe("Optional version bump on update ('minor': 1.0 -> 1.1, 'major': 1.x -> 2.0). Auto-detected from change ratio when omitted."),
          changeNote: z.string().min(1).max(240).optional().describe("Optional brief note describing what changed in this revision.")
        })
      },
      writeAnnotations
    ),
    async params => {
      if (!hub.saveMemory) {
        throw new Error("Long-term memory service is not available on this gateway.");
      }
      const reqCtx = getMcpRequestContext();
      return textResult(
        await hub.saveMemory({
          ...params,
          accountEmail: params.accountEmail ?? reqCtx?.accountEmail
        })
      );
    }
  );

  server.registerTool(
    "delete_memory",
    securedToolConfig(
      {
        title: "Delete a cluster-synced long-term memory",
        description:
          "Delete an obsolete long-term memory by memoryId and propagate the deletion across Nomsod nodes.",
        inputSchema: z.object({
          memoryId: z.string().min(1).max(96).describe("Unique identifier of the long-term memory to delete.")
        })
      },
      destructiveAnnotations
    ),
    async ({ memoryId }) => {
      if (!hub.deleteMemory) {
        throw new Error("Long-term memory service is not available on this gateway.");
      }
      return textResult(await hub.deleteMemory({ memoryId }));
    }
  );

  server.registerTool(
    "coordinate_file_locks",
    securedToolConfig(
      {
        title: "Acquire, release, or list multi-agent file soft-locks",
        description:
          "Prevent parallel agents (Claude, Codex, Gemini, or Workers) from editing the same file simultaneously. Acquire a TTL soft-lock before modifying shared files, release when done, or list active locks.",
        inputSchema: z.object({
          action: z.enum(["list", "acquire", "release"]).describe("File lock action: 'list' active locks, 'acquire' a soft-lock, or 'release' a lock."),
          path: z.string().min(1).max(512).optional().describe("File path to lock/release (required for acquire/release)."),
          owner: z.string().min(1).max(96).optional().describe("Agent/worker identifier (required for acquire, optional filter for list/release)."),
          ttlSeconds: z.number().int().min(30).max(3600).optional().describe("Lock TTL in seconds (default 900, max 3600)."),
          sessionId: z.string().min(1).max(96).optional().describe("Optional session ID associated with the lock or filter."),
          taskId: z.string().min(1).max(96).optional().describe("Optional coordination task ID associated with the lock."),
          reason: z.string().min(1).max(240).optional().describe("Optional brief reason describing why the file is locked."),
          pathPrefix: z.string().min(1).max(512).optional().describe("Optional path prefix filter when action='list'."),
          force: z.boolean().optional().describe("Override another owner's lock (use only for stale/abandoned locks).")
        })
      },
      writeAnnotations
    ),
    async params => {
      if (params.action === "list") {
        if (!hub.listFileLocks) throw new Error("Coordination service is not available on this gateway.");
        return textResult(await hub.listFileLocks({ owner: params.owner, sessionId: params.sessionId, pathPrefix: params.pathPrefix }));
      }
      if (params.action === "acquire") {
        if (!hub.acquireFileLock) throw new Error("Coordination service is not available on this gateway.");
        if (!params.path || !params.owner) throw new Error("path and owner are required for action='acquire'.");
        return textResult(
          await hub.acquireFileLock({
            path: params.path,
            owner: params.owner,
            ttlSeconds: params.ttlSeconds,
            sessionId: params.sessionId,
            taskId: params.taskId,
            reason: params.reason,
            force: params.force
          })
        );
      }
      if (!hub.releaseFileLock) throw new Error("Coordination service is not available on this gateway.");
      if (!params.path) throw new Error("path is required for action='release'.");
      return textResult(await hub.releaseFileLock({ path: params.path, owner: params.owner, force: params.force }));
    }
  );

  server.registerTool(
    "coordinate_tasks",
    securedToolConfig(
      {
        title: "Manage multi-agent task dependency graph and convoys",
        description:
          "Track parallel or multi-step work as tasks grouped by convoyId with dependsOn dependency checks (cycle-protected). Computes ready vs blockedBy tasks automatically and flags needs_review items.",
        inputSchema: z.object({
          action: z.enum(["list", "upsert", "delete"]).describe("Task coordination action: 'list', 'upsert' (create/update), or 'delete'."),
          taskId: z.string().min(1).max(96).optional().describe("Task identifier (required for delete, optional for upsert)."),
          convoyId: z.string().min(1).max(96).optional().describe("Optional group/convoy identifier bundling related tasks."),
          title: z.string().min(1).max(200).optional().describe("Short task title when creating or updating a task."),
          status: z.enum(["all", "pending", "in_progress", "blocked", "needs_review", "done", "failed"]).optional().describe("Task status value for upsert, or status filter ('all' included) for list."),
          dependsOn: z.array(z.string().min(1).max(96)).max(32).optional().describe("Task IDs that must be 'done' before this task becomes ready."),
          assignee: z.string().min(1).max(96).optional().describe("Optional agent/worker assignee identifier."),
          sessionId: z.string().min(1).max(96).optional().describe("Optional session ID linked to the task or used as a list filter."),
          notes: z.string().max(2000).optional().describe("Optional implementation notes or status details for the task."),
          readyOnly: z.boolean().optional().describe("When action='list', return only pending tasks with all dependencies satisfied."),
          limit: z.number().int().min(1).max(200).optional().describe("Maximum number of tasks to return when action='list' (1-200).")
        })
      },
      writeAnnotations
    ),
    async params => {
      if (params.action === "list") {
        if (!hub.listCoordinationTasks) throw new Error("Coordination service is not available on this gateway.");
        return textResult(
          await hub.listCoordinationTasks({
            convoyId: params.convoyId,
            status: params.status,
            assignee: params.assignee,
            sessionId: params.sessionId,
            readyOnly: params.readyOnly,
            limit: params.limit
          })
        );
      }
      if (params.action === "delete") {
        if (!hub.deleteCoordinationTask) throw new Error("Coordination service is not available on this gateway.");
        if (!params.taskId) throw new Error("taskId is required for action='delete'.");
        return textResult(await hub.deleteCoordinationTask({ taskId: params.taskId }));
      }
      if (!hub.upsertCoordinationTask) throw new Error("Coordination service is not available on this gateway.");
      return textResult(
        await hub.upsertCoordinationTask({
          taskId: params.taskId,
          convoyId: params.convoyId,
          title: params.title,
          status: params.status && params.status !== "all" ? params.status : undefined,
          dependsOn: params.dependsOn,
          assignee: params.assignee,
          sessionId: params.sessionId,
          notes: params.notes
        })
      );
    }
  );
}
