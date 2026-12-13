#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

function parseArgs(argv) {
  let sotDir = process.env.AI_CONFIG_DIR || "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--sot-dir" && argv[i + 1]) {
      sotDir = argv[i + 1];
      i++;
    }
  }
  return { sotDir };
}

function normalizeText(buf) {
  const hasBom = buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf;
  const text = buf.toString("utf8").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  return { hasBom, text };
}

function main() {
  const repoRoot = process.cwd();
  const { sotDir } = parseArgs(process.argv.slice(2));
  const localAgentsPath = path.join(repoRoot, "AGENTS.md");

  if (!fs.existsSync(localAgentsPath)) {
    console.error("[check-sot-drift] Missing repo AGENTS.md");
    process.exit(1);
  }

  const localAgents = normalizeText(fs.readFileSync(localAgentsPath));
  if (localAgents.hasBom) {
    console.error("[check-sot-drift] Repo AGENTS.md contains UTF-8 BOM (must be UTF-8 without BOM)");
    process.exit(1);
  }

  if (!sotDir) {
    console.log("[check-sot-drift] AI_CONFIG_DIR / --sot-dir not set; skipping cross-repo comparison.");
    process.exit(0);
  }
  if (!fs.existsSync(sotDir)) {
    console.log(`[check-sot-drift] External SOT directory not found (${sotDir}); skipping cross-repo comparison.`);
    process.exit(0);
  }

  const sotSkillPath = path.join(sotDir, "skills", "nomsod-tool-approval", "SKILL.md");
  const repoSkillPath = path.join(repoRoot, ".agents", "skills", "nomsod-tool-approval", "SKILL.md");

  if (fs.existsSync(sotSkillPath) && fs.existsSync(repoSkillPath)) {
    const sotSkill = normalizeText(fs.readFileSync(sotSkillPath));
    const repoSkill = normalizeText(fs.readFileSync(repoSkillPath));
    if (sotSkill.hasBom || repoSkill.hasBom) {
      console.error("[check-sot-drift] UTF-8 BOM detected in nomsod-tool-approval SKILL.md");
      process.exit(1);
    }
    if (sotSkill.text !== repoSkill.text) {
      console.warn(`[check-sot-drift] Notice: nomsod-tool-approval/SKILL.md differs between ${repoSkillPath} and ${sotSkillPath}`);
    } else {
      console.log("[check-sot-drift] nomsod-tool-approval/SKILL.md matches SOT.");
    }
  } else {
    console.log("[check-sot-drift] SOT skill mirror check skipped (file not present in both locations).");
  }
}

main();
