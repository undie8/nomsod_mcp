import { describe, expect, it } from "vitest";
import {
  extractFrontmatterAndBody,
  fallbackDescriptionFromBody,
  findProfileCaseCollision,
  truncateUtf8
} from "../src/supervisor/profile-store-helpers.js";
import * as profileStore from "../src/supervisor/profile-store.js";
import * as profilePeerSync from "../src/supervisor/profile-store-peer-sync.js";

describe("Phase 20: profile-store modular decomposition", () => {
  it("re-exports skill and path validators from profile-store.ts", () => {
    expect(typeof profileStore.validateSkillName).toBe("function");
    expect(typeof profileStore.validateSkillSubpath).toBe("function");
    expect(typeof profileStore.validateProfileRelativePath).toBe("function");
    expect(typeof profilePeerSync.notifyProfilePeers).toBe("function");
    expect(typeof profilePeerSync.syncProfileWithPeersOnce).toBe("function");
    expect(typeof profilePeerSync.serveProfilePeerHttp).toBe("function");
  });

  it("extracts YAML frontmatter blocks, folded scalars, and fallback body descriptions", () => {
    const raw = [
      "---",
      "name: \"Deploy Flow\"",
      "description: >",
      "  Automates multi-node",
      "  deployments safely.",
      "---",
      "",
      "# Heading",
      "Fallback paragraph."
    ].join("\n");
    const parsed = extractFrontmatterAndBody(raw);
    expect(parsed.fields.name).toBe("Deploy Flow");
    expect(parsed.fields.description).toBe("Automates multi-node deployments safely.");
    expect(fallbackDescriptionFromBody(parsed.body)).toBe("Fallback paragraph.");
  });

  it("truncates UTF-8 without splitting surrogate pairs and detects case-variant collisions", () => {
    const emojiText = "abc😀def";
    const truncated = truncateUtf8(emojiText, 5);
    expect(truncated.truncated).toBe(true);
    expect(truncated.text).toBe("abc");

    const collision = findProfileCaseCollision(
      {
        "skills/deploy/Refs/guide.md": {
          relativePath: "skills/deploy/Refs/guide.md",
          sha256: "a".repeat(64),
          bytes: 10,
          updatedAtMs: 1,
          originNode: "node1"
        }
      },
      "skills/deploy/refs/other.md"
    );
    expect(collision).toBe("skills/deploy/Refs/guide.md");
  });
});
