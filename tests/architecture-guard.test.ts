import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SRC_ROOT = path.join(REPO_ROOT, "src");
const MAX_SOURCE_LINES = 1_000;
const MAX_EXPLICIT_ANY_COUNT = 0;

function collectTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...collectTsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith(".ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function toRel(absPath: string): string {
  return path.relative(SRC_ROOT, absPath).replace(/\\/g, "/");
}

function extractRelativeImports(source: string): string[] {
  const specs: string[] = [];
  // Match static ESM import/export-from and dynamic import() for relative paths
  const patterns = [
    /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["'](\.[^"']+)["']/g,
    /\bimport\(\s*["'](\.[^"']+)["']\s*\)/g
  ];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(source)) !== null) {
      specs.push(m[1]);
    }
  }
  return specs;
}

function resolveImportTarget(fromFile: string, spec: string): string | null {
  const base = path.resolve(path.dirname(fromFile), spec);
  const candidates = [
    base.replace(/\.js$/, ".ts"),
    base + ".ts",
    path.join(base, "index.ts")
  ];
  for (const cand of candidates) {
    if (existsSync(cand)) return cand;
  }
  return null;
}

describe("Architecture guardrails (AGENTS.md)", () => {
  const allFiles = collectTsFiles(SRC_ROOT);

  it("keeps every TypeScript source file in src/ at or below 1,000 lines", () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      const lines = readFileSync(file, "utf8").split(/\r?\n/).length;
      if (lines > MAX_SOURCE_LINES) {
        violations.push(`${toRel(file)}: ${lines} lines (max ${MAX_SOURCE_LINES})`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("contains zero circular imports across src/", () => {
    const graph = new Map<string, string[]>();
    for (const file of allFiles) {
      const src = readFileSync(file, "utf8");
      const targets: string[] = [];
      for (const spec of extractRelativeImports(src)) {
        const resolved = resolveImportTarget(file, spec);
        if (resolved && resolved.startsWith(SRC_ROOT)) {
          targets.push(toRel(resolved));
        }
      }
      graph.set(toRel(file), targets);
    }

    const visited = new Set<string>();
    const onStack = new Set<string>();
    const stack: string[] = [];
    const cycles: string[] = [];

    function dfs(node: string) {
      visited.add(node);
      onStack.add(node);
      stack.push(node);
      for (const next of graph.get(node) || []) {
        if (!visited.has(next)) {
          dfs(next);
        } else if (onStack.has(next)) {
          const idx = stack.indexOf(next);
          cycles.push([...stack.slice(idx), next].join(" -> "));
        }
      }
      stack.pop();
      onStack.delete(node);
    }

    for (const node of graph.keys()) {
      if (!visited.has(node)) dfs(node);
    }
    expect(cycles).toEqual([]);
  });

  it("enforces strict layer boundaries (shared leaf, agent isolated, bootstrap top-level)", () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      const rel = toRel(file);
      const layer = rel.split("/")[0];
      const src = readFileSync(file, "utf8");
      for (const spec of extractRelativeImports(src)) {
        const resolved = resolveImportTarget(file, spec);
        if (!resolved || !resolved.startsWith(SRC_ROOT)) continue;
        const targetRel = toRel(resolved);
        const targetLayer = targetRel.split("/")[0];

        if (layer === "shared" && targetLayer !== "shared") {
          violations.push(`${rel} -> ${targetRel} (shared/ must be a leaf layer)`);
        }
        if (layer === "agent" && (targetLayer === "supervisor" || targetLayer === "gateway" || targetLayer === "bootstrap")) {
          violations.push(`${rel} -> ${targetRel} (agent/ must not import ${targetLayer}/)`);
        }
        if ((layer === "supervisor" || layer === "gateway") && targetLayer === "bootstrap") {
          violations.push(`${rel} -> ${targetRel} (${layer}/ must not import bootstrap/)`);
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("forbids @ts-ignore, @ts-expect-error, and @ts-nocheck directives in src/", () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      const src = readFileSync(file, "utf8");
      if (/@ts-(?:ignore|expect-error|nocheck)\b/.test(src)) {
        violations.push(toRel(file));
      }
    }
    expect(violations).toEqual([]);
  });

  it(`keeps explicit 'any' AST nodes across src/ at or below ${MAX_EXPLICIT_ANY_COUNT} (ratchet)`, () => {
    let total = 0;
    const visit = (node: ts.Node) => {
      if (node.kind === ts.SyntaxKind.AnyKeyword) total += 1;
      ts.forEachChild(node, visit);
    };
    for (const file of allFiles) {
      const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      visit(sf);
    }
    expect(total).toBeLessThanOrEqual(MAX_EXPLICIT_ANY_COUNT);
  });

  it("forbids mid-file static import declarations across src/", () => {
    const violations: string[] = [];
    for (const file of allFiles) {
      const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      let seenNonImport = false;
      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt)) {
          if (seenNonImport) {
            violations.push(toRel(file));
            break;
          }
        } else {
          seenNonImport = true;
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("maintains strict version parity across VERSION, package.json, package-lock.json, and Cargo.toml", () => {
    const version = readFileSync(path.join(REPO_ROOT, "VERSION"), "utf8").trim();
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"));
    const cargo = readFileSync(path.join(REPO_ROOT, "native", "nomsod-native", "Cargo.toml"), "utf8");
    const cargoMatch = cargo.match(/^\s*version\s*=\s*"([^"]+)"/m);

    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.version).toBe(version);
    expect(lock.version).toBe(version);
    expect(lock.packages?.[""]?.version).toBe(version);
    expect(cargoMatch?.[1]).toBe(version);
  });
});
