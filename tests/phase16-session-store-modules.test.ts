import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import type { SessionRecord } from "../src/shared/session-types.js";
import {
  isValidSessionRecord,
  mergeConcurrentSessionRecord,
  normalizeStringList,
  parseSessionGetQuery,
  scoreSessionQuery,
  validateSessionId
} from "../src/supervisor/session-store-helpers.js";
import { serveSessionPeerHttp, type SessionPeerSyncContext } from "../src/supervisor/session-store-peer-sync.js";

function makeSession(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    version: 1,
    sessionId: "20261212-demo-abcd1234",
    title: "Nomsod Overhaul Roadmap",
    status: "active",
    summary: "Decompose large supervisor and agent modules safely.",
    currentState: "Working on session-store decomposition",
    originNode: "undie",
    tags: ["architecture", "refactor"],
    relatedRepos: ["D:\\Projects\\nomsod mcp"],
    devices: ["undie", "mac"],
    decisions: ["Keep backward-compatible exports"],
    nextSteps: ["Run full test suite"],
    checkpoints: [
      { id: "cp-1", atMs: 1000, note: "Initial setup", nodeName: "undie" }
    ],
    totalCheckpointsRecorded: 1,
    createdAtMs: 1000,
    updatedAtMs: 1000,
    closedAtMs: null,
    ...overrides
  };
}

describe("phase16 session-store extracted helpers & peer-sync", () => {
  it("validates session IDs, parses GET query params, and normalizes string lists", () => {
    expect(validateSessionId(" My_Session-01 ")).toBe("my_session-01");
    expect(() => validateSessionId("con")).toThrow(/Invalid sessionId/);
    expect(() => validateSessionId("../escape")).toThrow(/Invalid sessionId/);

    const parsed = parseSessionGetQuery(
      new URL("http://127.0.0.1:34100/sessions/get?sessionId=abc&mode=full&checkpointLimit=10&checkpointOffset=2")
    );
    expect(parsed).toEqual({
      sessionId: "abc",
      mode: "full",
      checkpointLimit: 10,
      checkpointOffset: 2
    });

    const truncated: string[] = [];
    const list = normalizeStringList(["Alpha", "alpha", "Beta", "Gamma"], 2, 10, "tags", truncated, true);
    expect(list).toEqual(["Alpha", "Beta"]);
    expect(truncated).toContain("tags");
  });

  it("scores multi-token session queries and validates session schema", () => {
    const rec = makeSession();
    expect(isValidSessionRecord(rec, rec.sessionId)).toBe(true);
    expect(isValidSessionRecord(rec, "wrong-id")).toBe(false);

    const hit = scoreSessionQuery(rec, "overhaul refactor");
    expect(hit).not.toBeNull();
    expect(hit!.matchedFields).toContain("title");
    expect(hit!.matchedFields).toContain("tags");
    expect(hit!.score).toBeGreaterThan(15);

    expect(scoreSessionQuery(rec, "overhaul nonexistenttoken")).toBeNull();
  });

  it("mergeConcurrentSessionRecord union-merges diverged checkpoints and preserves non-diverged tag deletion", () => {
    const local = makeSession({
      tags: ["architecture", "old-tag"],
      checkpoints: [
        { id: "cp-1", atMs: 1000, note: "Initial", nodeName: "undie" },
        { id: "cp-local", atMs: 1500, note: "Local work", nodeName: "undie" }
      ],
      totalCheckpointsRecorded: 2,
      updatedAtMs: 1500
    });
    const remote = makeSession({
      tags: ["architecture"],
      checkpoints: [
        { id: "cp-1", atMs: 1000, note: "Initial", nodeName: "undie" },
        { id: "cp-remote", atMs: 2000, note: "Remote work", nodeName: "mac" }
      ],
      totalCheckpointsRecorded: 2,
      updatedAtMs: 2000,
      originNode: "mac"
    });

    const merged = mergeConcurrentSessionRecord(local, remote, 50, 2500, "undie");
    expect(merged).not.toBeNull();
    expect(merged!.checkpoints.map(c => c.id)).toEqual(["cp-1", "cp-local", "cp-remote"]);
    expect(merged!.tags).toEqual(["architecture", "old-tag"]);
    expect(merged!.updatedAtMs).toBe(2500);

    // Non-diverged remote tag deletion should NOT resurrect deleted tag
    const localNonDiverged = makeSession({ tags: ["architecture", "removed-tag"] });
    const remoteNonDiverged = makeSession({ tags: ["architecture"], updatedAtMs: 2000 });
    expect(mergeConcurrentSessionRecord(localNonDiverged, remoteNonDiverged, 50, 2500, "undie")).toBeNull();
  });

  it("serveSessionPeerHttp ignores unrelated routes and rejects unauthenticated peer requests with 401", async () => {
    let statusCode = 0;
    let body = "";
    const fakeReq = { method: "GET", headers: {} } as IncomingMessage;
    const fakeRes = {
      writeHead: (code: number) => {
        statusCode = code;
      },
      end: (chunk?: string) => {
        body = String(chunk || "");
      }
    } as unknown as ServerResponse;

    const minimalCtx = {
      clusterId: "cluster-1",
      clusterKey: "secret-key"
    } as unknown as SessionPeerSyncContext;

    const ignored = await serveSessionPeerHttp(
      fakeReq,
      fakeRes,
      new URL("http://127.0.0.1:34100/internal/other"),
      minimalCtx
    );
    expect(ignored).toBe(false);

    const handled = await serveSessionPeerHttp(
      fakeReq,
      fakeRes,
      new URL("http://127.0.0.1:34100/internal/sessions/manifest"),
      minimalCtx
    );
    expect(handled).toBe(true);
    expect(statusCode).toBe(401);
    expect(JSON.parse(body)).toEqual({ error: "unauthorized_peer" });
  });
});
