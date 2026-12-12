import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../src/shared/session-types.js";
import {
  STALE_ACTIVE_SESSION_MS,
  buildClosedSessionRecord,
  buildSavedSessionRecord,
  buildSessionGetView,
  filterAndScoreSessions
} from "../src/supervisor/session-store-query.js";

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    version: 1,
    sessionId: "20261212-demo-12345678",
    title: "Demo Session",
    status: "active",
    tags: ["overhaul"],
    relatedRepos: ["D:/Projects/nomsod mcp"],
    devices: ["Undie"],
    summary: "Short summary",
    currentState: "Working on tests",
    decisions: ["Keep backward compatibility"],
    nextSteps: ["Run vitest"],
    checkpoints: [
      { id: "cp_1", atMs: 1_000, note: "First checkpoint", nodeName: "Undie" },
      { id: "cp_2", atMs: 2_000, note: "Second checkpoint", nodeName: "Undie" }
    ],
    totalCheckpointsRecorded: 2,
    createdAtMs: 1_000,
    updatedAtMs: 2_000,
    closedAtMs: null,
    originNode: "Undie",
    ...overrides
  };
}

describe("Phase 22: session-store-query module", () => {
  it("filters, scores, and flags stale active sessions", () => {
    const now = 100 * 24 * 60 * 60 * 1000;
    const fresh = makeRecord({
      sessionId: "20261212-fresh-11111111",
      title: "OAuth Decomposition",
      updatedAtMs: now - 1_000,
      accountEmail: "gunnctm@gmail.com"
    });
    const stale = makeRecord({
      sessionId: "20261201-stale-22222222",
      title: "Old Task",
      updatedAtMs: now - STALE_ACTIVE_SESSION_MS - 86_400_000
    });

    const listed = filterAndScoreSessions([stale, fresh], { query: "OAuth" }, "Undie", now);
    expect(listed.total).toBe(1);
    expect(listed.activeCount).toBe(2);
    expect(listed.staleActiveCount).toBe(1);
    expect(listed.staleActiveSessionIds).toEqual(["20261201-stale-22222222"]);
    expect(listed.sessions[0].sessionId).toBe("20261212-fresh-11111111");
    expect(listed.sessions[0].matchedFields).toContain("title");
  });

  it("projects compact vs full session views with checkpoint pagination", () => {
    const rec = makeRecord({
      summary: "x".repeat(1_500),
      checkpoints: Array.from({ length: 8 }, (_, idx) => ({
        id: `cp_${idx}`,
        atMs: idx * 1000,
        note: `Note ${idx}`,
        nodeName: "Undie"
      }))
    });

    const compact = buildSessionGetView(rec, { mode: "compact", checkpointLimit: 3 }, 50, "abc");
    expect(compact.found).toBe(true);
    expect(compact.checkpointsReturned).toBe(3);
    expect(compact.hasMoreCheckpoints).toBe(true);
    expect(compact.truncatedFields).toContain("summary");

    const full = buildSessionGetView(rec, { mode: "full" }, 50, "abc");
    expect(full.checkpointsReturned).toBe(8);
    expect(full.hasMoreCheckpoints).toBe(false);
    expect(full.truncatedFields).toEqual([]);
  });

  it("builds saved and closed session records while preserving existing fields", () => {
    const existing = makeRecord({ accountEmail: "a@example.com", accountEmails: ["a@example.com"] });
    const saved = buildSavedSessionRecord({
      sessionId: existing.sessionId,
      existing,
      params: {
        addTags: ["phase22"],
        appendNextSteps: ["Publish"],
        accountEmail: "b@example.com",
        checkpointNote: "Added query module"
      },
      updatedAtMs: 5_000,
      nodeName: "Undie",
      maxFieldChars: 8_000,
      maxListItems: 50,
      maxItemChars: 600,
      maxCheckpoints: 50
    });
    expect(saved.record.tags).toEqual(["overhaul", "phase22"]);
    expect(saved.record.nextSteps).toEqual(["Run vitest", "Publish"]);
    expect(saved.record.accountEmails).toEqual(["a@example.com", "b@example.com"]);
    expect(saved.record.checkpoints.length).toBe(3);

    const closed = buildClosedSessionRecord({
      existing: saved.record,
      params: { sessionId: existing.sessionId, finalNote: "All done" },
      updatedAtMs: 6_000,
      nodeName: "Undie",
      maxFieldChars: 8_000,
      maxItemChars: 600,
      maxCheckpoints: 50
    });
    expect(closed.record.status).toBe("done");
    expect(closed.record.closedAtMs).toBe(6_000);
    expect(closed.record.checkpoints.length).toBe(4);
  });
});
