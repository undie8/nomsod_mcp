import { promises as fs } from "node:fs";
import path from "node:path";
import type {
  ProjectContextParams,
  ProjectContextResult,
  ProjectPolicyFile,
  ProjectPolicyKind,
  ProjectSkillSummary
} from "../shared/project-context-types.js";
import { readUtf8TextFile } from "../shared/text-codec.js";

const DEFAULT_MAX_POLICY_BYTES = 32_768;
const MIN_POLICY_BYTES = 1024;
const MAX_POLICY_BYTES = 131_072;
const DEFAULT_MAX_SKILLS = 100;
const MAX_SKILLS_CAP = 200;
const MAX_WALK_UP_LEVELS = 64;
const MAX_ACTIVE_TASKS = 50;

const TIER_1_MARKERS = [".git"] as const;
const TIER_2_MARKERS = [
  "settings.gradle.kts",
  "settings.gradle",
  "pnpm-workspace.yaml",
  "nx.json",
  "turbo.json",
  "lerna.json"
] as const;
const TIER_3_MARKERS = ["AGENTS.md", ".agents"] as const;
const TIER_4_MARKERS = [
  "package.json",
  "pyproject.toml",
  "Cargo.toml",
  "go.mod",
  "pubspec.yaml",
  "build.gradle.kts",
  "build.gradle",
  "pom.xml",
  "composer.json",
  "Gemfile",
  "CMakeLists.txt"
] as const;

const SKILL_DIR_CANDIDATES = [
  ".agents/skills",
  ".codex/skills",
  ".claude/skills",
  "skills"
] as const;

const SECONDARY_POLICY_FILES: Array<{ rel: string; kind: ProjectPolicyKind }> = [
  { rel: "CLAUDE.md", kind: "claude" },
  { rel: ".cursorrules", kind: "cursor" },
  { rel: ".github/copilot-instructions.md", kind: "copilot" }
];

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

function toPosixRelative(fromDir: string, targetPath: string): string {
  const rel = path.relative(fromDir, targetPath);
  return rel ? rel.split(path.sep).join("/") : ".";
}

function truncateUtf8(content: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) {
    return { text: content, truncated: false };
  }

  let low = 0;
  let high = content.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(content.slice(0, mid), "utf8") <= maxBytes) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }

  // Avoid splitting a UTF-16 surrogate pair
  if (low > 0) {
    const lastCode = content.charCodeAt(low - 1);
    if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
      low -= 1;
    }
  }

  return { text: content.slice(0, low), truncated: true };
}

async function safeStat(targetPath: string) {
  try {
    return await fs.stat(targetPath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "EPERM") {
      return null;
    }
    throw error;
  }
}

async function resolveTargetDirectory(rawInput: string): Promise<string> {
  const resolvedInput = path.resolve(rawInput);
  const directStat = await safeStat(resolvedInput);
  if (directStat) {
    return directStat.isDirectory() ? resolvedInput : path.dirname(resolvedInput);
  }

  let current = path.dirname(resolvedInput);
  for (let i = 0; i < MAX_WALK_UP_LEVELS; i++) {
    const stat = await safeStat(current);
    if (stat?.isDirectory()) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  throw new Error(`Target path and its ancestor directories do not exist: ${resolvedInput}`);
}

async function inspectDirMarkers(dir: string): Promise<{
  entries: Set<string>;
  slnFiles: string[];
}> {
  try {
    const names = await fs.readdir(dir);
    const entries = new Set(names);
    const slnFiles = names.filter(name => name.toLowerCase().endsWith(".sln")).sort();
    return { entries, slnFiles };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "ENOENT" || code === "ENOTDIR") {
      return { entries: new Set(), slnFiles: [] };
    }
    throw error;
  }
}

interface AncestorMarkers {
  dir: string;
  entries: Set<string>;
  slnFiles: string[];
  markersFound: string[];
  tier1: string | null;
  tier2: string | null;
  tier3: string | null;
  tier4: string | null;
}

function collectMarkersForDir(
  dir: string,
  entries: Set<string>,
  slnFiles: string[]
): AncestorMarkers {
  const markersFound: string[] = [];

  const firstMatch = (candidates: readonly string[]): string | null => {
    let first: string | null = null;
    for (const marker of candidates) {
      if (entries.has(marker)) {
        markersFound.push(marker);
        if (!first) first = marker;
      }
    }
    return first;
  };

  const tier1 = firstMatch(TIER_1_MARKERS);
  const tier2 = firstMatch(TIER_2_MARKERS);
  const tier3 = firstMatch(TIER_3_MARKERS);
  let tier4 = firstMatch(TIER_4_MARKERS);

  for (const sln of slnFiles) {
    markersFound.push(sln);
    if (!tier4) tier4 = sln;
  }

  return { dir, entries, slnFiles, markersFound, tier1, tier2, tier3, tier4 };
}

async function detectProjectRoot(resolvedDir: string): Promise<{
  projectRoot: string;
  matchedBy: string;
  markersFound: string[];
  rootEntries: Set<string>;
}> {
  const chain: AncestorMarkers[] = [];
  let current = resolvedDir;

  for (let level = 0; level < MAX_WALK_UP_LEVELS; level++) {
    const { entries, slnFiles } = await inspectDirMarkers(current);
    chain.push(collectMarkersForDir(current, entries, slnFiles));
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }

  const pickNearest = (
    selector: (item: AncestorMarkers) => string | null
  ): { item: AncestorMarkers; marker: string } | null => {
    for (const item of chain) {
      const marker = selector(item);
      if (marker) return { item, marker };
    }
    return null;
  };

  const winner =
    pickNearest(item => item.tier1) ??
    pickNearest(item => item.tier2) ??
    pickNearest(item => item.tier3) ??
    pickNearest(item => item.tier4);

  if (winner) {
    return {
      projectRoot: winner.item.dir,
      matchedBy: winner.marker,
      markersFound: winner.item.markersFound,
      rootEntries: winner.item.entries
    };
  }

  return {
    projectRoot: resolvedDir,
    matchedBy: "target_directory",
    markersFound: chain[0]?.markersFound ?? [],
    rootEntries: chain[0]?.entries ?? new Set()
  };
}

async function detectProjectTypes(
  projectRoot: string,
  resolvedDir: string,
  rootEntries: Set<string>
): Promise<string[]> {
  const types = new Set<string>();

  const checkEntries = new Set(rootEntries);
  if (resolvedDir !== projectRoot) {
    const { entries } = await inspectDirMarkers(resolvedDir);
    for (const entry of entries) checkEntries.add(entry);
  }

  const hasGradle =
    checkEntries.has("settings.gradle.kts") ||
    checkEntries.has("settings.gradle") ||
    checkEntries.has("build.gradle.kts") ||
    checkEntries.has("build.gradle");

  if (hasGradle) {
    types.add("gradle");
    const androidSignals = await Promise.all([
      safeStat(path.join(projectRoot, "app", "build.gradle.kts")),
      safeStat(path.join(projectRoot, "app", "build.gradle")),
      safeStat(path.join(projectRoot, "app", "src", "main", "AndroidManifest.xml")),
      safeStat(path.join(projectRoot, "src", "main", "AndroidManifest.xml")),
      safeStat(path.join(resolvedDir, "AndroidManifest.xml")),
      safeStat(path.join(resolvedDir, "src", "main", "AndroidManifest.xml"))
    ]);
    if (
      checkEntries.has("AndroidManifest.xml") ||
      checkEntries.has("local.properties") ||
      androidSignals.some(Boolean)
    ) {
      types.add("android-gradle");
    }
  }

  if (checkEntries.has("package.json")) types.add("node");
  if (checkEntries.has("pyproject.toml")) types.add("python");
  if (checkEntries.has("Cargo.toml")) types.add("rust");
  if (checkEntries.has("go.mod")) types.add("go");
  if (checkEntries.has("pubspec.yaml")) types.add("flutter");
  if (checkEntries.has("pom.xml")) types.add("maven");
  if (checkEntries.has("CMakeLists.txt")) types.add("cmake");
  if ([...checkEntries].some(name => name.toLowerCase().endsWith(".sln"))) {
    types.add("dotnet");
  }

  return [...types].sort();
}

async function readBoundedPolicyFile(
  filePath: string,
  projectRoot: string,
  kind: ProjectPolicyKind,
  scope: "root" | "nested",
  maxPolicyBytes: number,
  includeContent: boolean
): Promise<ProjectPolicyFile | null> {
  const stat = await safeStat(filePath);
  if (!stat || !stat.isFile()) return null;

  const relativePath = toPosixRelative(projectRoot, filePath);
  if (!includeContent) {
    return {
      path: filePath,
      relativePath,
      kind,
      scope,
      bytes: stat.size,
      truncated: false
    };
  }

  try {
    const decoded = await readUtf8TextFile(filePath, { maxBytes: 2 * 1024 * 1024 });
    const bounded = truncateUtf8(decoded.content, maxPolicyBytes);
    return {
      path: filePath,
      relativePath,
      kind,
      scope,
      content: bounded.text,
      sha256: decoded.sha256,
      bytes: decoded.bytes,
      truncated: bounded.truncated
    };
  } catch (error) {
    return {
      path: filePath,
      relativePath,
      kind,
      scope,
      bytes: stat.size,
      truncated: false,
      readError: error instanceof Error ? error.message : String(error)
    };
  }
}

async function discoverPolicies(
  projectRoot: string,
  resolvedDir: string,
  maxPolicyBytes: number,
  includeNestedPolicies: boolean
): Promise<ProjectPolicyFile[]> {
  const policies: ProjectPolicyFile[] = [];
  const dirChain: string[] = [projectRoot];

  if (includeNestedPolicies && resolvedDir !== projectRoot) {
    const rel = path.relative(projectRoot, resolvedDir);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      let cursor = projectRoot;
      for (const segment of rel.split(path.sep).filter(Boolean)) {
        cursor = path.join(cursor, segment);
        dirChain.push(cursor);
      }
    }
  }

  let hasAgentsPolicy = false;
  for (let i = 0; i < dirChain.length; i++) {
    const dir = dirChain[i];
    const scope = i === 0 ? "root" : "nested";
    const entry = await readBoundedPolicyFile(
      path.join(dir, "AGENTS.md"),
      projectRoot,
      "agents",
      scope,
      maxPolicyBytes,
      true
    );
    if (entry) {
      hasAgentsPolicy = true;
      policies.push(entry);
    }
  }

  let includedFallbackContent = false;
  for (const secondary of SECONDARY_POLICY_FILES) {
    const targetPath = path.join(projectRoot, secondary.rel);
    const shouldReadContent = !hasAgentsPolicy && !includedFallbackContent;
    const entry = await readBoundedPolicyFile(
      targetPath,
      projectRoot,
      secondary.kind,
      "root",
      maxPolicyBytes,
      shouldReadContent
    );
    if (entry) {
      if (shouldReadContent && entry.content !== undefined) {
        includedFallbackContent = true;
      }
      policies.push(entry);
    }
  }

  return policies;
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    if (trimmed.startsWith("\"") && trimmed.endsWith("\"")) {
      return trimmed
        .slice(1, -1)
        .replace(/\\n/g, "\n")
        .replace(/\\"/g, "\"")
        .replace(/\\\\/g, "\\");
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function extractFrontmatterAndBody(content: string): {
  fields: Record<string, string>;
  body: string;
} {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) {
    return { fields: {}, body: content };
  }

  const yamlBlock = match[1];
  const body = content.slice(match[0].length);
  const lines = yamlBlock.split(/\r?\n/);
  const fields: Record<string, string> = {};

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (!keyMatch) continue;

    const key = keyMatch[1];
    const rest = keyMatch[2].trim();

    if (/^[|>][+-]?$/.test(rest)) {
      const folded = rest.startsWith(">");
      const blockLines: string[] = [];
      let baseIndent: number | null = null;
      while (i + 1 < lines.length) {
        const nextLine = lines[i + 1];
        if (nextLine.trim() === "") {
          blockLines.push("");
          i++;
          continue;
        }
        const indentMatch = nextLine.match(/^(\s+)/);
        if (!indentMatch) break;
        if (baseIndent === null) baseIndent = indentMatch[1].length;
        if (indentMatch[1].length < baseIndent) break;
        blockLines.push(nextLine.slice(baseIndent));
        i++;
      }
      const joined = folded
        ? blockLines.map(l => l.trim()).filter(Boolean).join(" ")
        : blockLines.join("\n").trim();
      fields[key] = joined;
    } else {
      fields[key] = unquoteYamlScalar(rest);
    }
  }

  return { fields, body };
}

function fallbackDescriptionFromBody(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed === "---") continue;
    return trimmed.length > 200 ? `${trimmed.slice(0, 197)}...` : trimmed;
  }
  return "";
}

async function discoverSkills(
  projectRoot: string,
  maxSkills: number
): Promise<{ skills: ProjectSkillSummary[]; truncated: boolean }> {
  const seenFiles = new Set<string>();
  const collected: ProjectSkillSummary[] = [];

  const tryReadSkill = async (skillDir: string, sourceDir: string): Promise<boolean> => {
    const skillFile = path.resolve(skillDir, "SKILL.md");
    if (seenFiles.has(skillFile)) return true;

    const stat = await safeStat(skillFile);
    if (!stat || !stat.isFile()) return false;

    seenFiles.add(skillFile);
    let name = path.basename(skillDir);
    let description = "";

    try {
      const decoded = await readUtf8TextFile(skillFile, { maxBytes: 512 * 1024 });
      const { fields, body } = extractFrontmatterAndBody(decoded.content);
      if (fields.name) name = fields.name;
      description = fields.description || fallbackDescriptionFromBody(body);
    } catch {
      description = "";
    }

    collected.push({
      name,
      description,
      path: skillFile,
      relativePath: toPosixRelative(projectRoot, skillFile),
      sourceDir
    });
    return true;
  };

  for (const relCandidate of SKILL_DIR_CANDIDATES) {
    const candidateDir = path.join(projectRoot, relCandidate);
    const stat = await safeStat(candidateDir);
    if (!stat || !stat.isDirectory()) continue;

    let entries;
    try {
      entries = await fs.readdir(candidateDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const firstLevelDir = path.join(candidateDir, entry.name);
      const foundDirect = await tryReadSkill(firstLevelDir, relCandidate);
      if (!foundDirect) {
        let nestedEntries;
        try {
          nestedEntries = await fs.readdir(firstLevelDir, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const nested of nestedEntries) {
          if (!nested.isDirectory()) continue;
          await tryReadSkill(path.join(firstLevelDir, nested.name), relCandidate);
        }
      }
    }
  }

  collected.sort((a, b) => {
    if (a.name !== b.name) return a.name < b.name ? -1 : 1;
    return a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0;
  });

  if (collected.length > maxSkills) {
    return {
      skills: collected.slice(0, maxSkills),
      truncated: true
    };
  }

  return { skills: collected, truncated: false };
}

async function discoverSotAndTasks(projectRoot: string): Promise<{
  sotIndexPath: string | null;
  activeTasks: string[];
}> {
  const sotCandidate = path.join(projectRoot, ".agents", "sot", "sot-index.md");
  const sotStat = await safeStat(sotCandidate);
  const sotIndexPath = sotStat?.isFile() ? sotCandidate : null;

  const taskDirs = [
    path.join(projectRoot, ".agents", "tasks", "in-progress"),
    path.join(projectRoot, ".codex", "tasks", "in-progress")
  ];

  const activeTasks: string[] = [];
  for (const dir of taskDirs) {
    const stat = await safeStat(dir);
    if (!stat || !stat.isDirectory()) continue;
    try {
      const files = await fs.readdir(dir, { withFileTypes: true });
      for (const file of files) {
        if (file.isFile() && file.name.toLowerCase().endsWith(".md")) {
          activeTasks.push(toPosixRelative(projectRoot, path.join(dir, file.name)));
        }
      }
    } catch {
      // Ignore unreadable task dir
    }
  }

  activeTasks.sort();
  return {
    sotIndexPath,
    activeTasks: activeTasks.slice(0, MAX_ACTIVE_TASKS)
  };
}

export async function getProjectContext(
  params: ProjectContextParams
): Promise<ProjectContextResult> {
  const maxPolicyBytes = clampInt(
    params.maxPolicyBytes,
    DEFAULT_MAX_POLICY_BYTES,
    MIN_POLICY_BYTES,
    MAX_POLICY_BYTES
  );
  const includeNestedPolicies = params.includeNestedPolicies !== false;
  const maxSkills = clampInt(params.maxSkills, DEFAULT_MAX_SKILLS, 1, MAX_SKILLS_CAP);

  const resolvedDir = await resolveTargetDirectory(params.path);
  const { projectRoot, matchedBy, markersFound, rootEntries } = await detectProjectRoot(resolvedDir);
  const projectTypes = await detectProjectTypes(projectRoot, resolvedDir, rootEntries);
  const policies = await discoverPolicies(
    projectRoot,
    resolvedDir,
    maxPolicyBytes,
    includeNestedPolicies
  );
  const { skills, truncated: skillsTruncated } = await discoverSkills(projectRoot, maxSkills);
  const { sotIndexPath, activeTasks } = await discoverSotAndTasks(projectRoot);

  return {
    inputPath: params.path,
    resolvedDir,
    projectRoot,
    rootDetection: {
      matchedBy,
      markersFound
    },
    projectTypes,
    policies,
    skills,
    skillsTruncated,
    sotIndexPath,
    activeTasks,
    guidance:
      "Follow discovered AGENTS.md policies first. Skills above are index-only; read only relevant SKILL.md files with read_text_file before acting."
  };
}
