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

function extractRelativeImportsFromAst(sf: ts.SourceFile): string[] {
  const specs: string[] = [];
  const recordSpec = (node: ts.Expression | undefined) => {
    if (
      node &&
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      node.text.startsWith(".")
    ) {
      specs.push(node.text);
    }
  };
  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      recordSpec(node.moduleSpecifier);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1
    ) {
      recordSpec(node.arguments[0]);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      recordSpec(node.argument.literal);
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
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
  const parsedFiles = collectTsFiles(SRC_ROOT).map(file => {
    const src = readFileSync(file, "utf8");
    return {
      file,
      rel: toRel(file),
      src,
      sf: ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true)
    };
  });

  it("keeps every TypeScript source file in src/ at or below 1,000 lines", () => {
    const violations: string[] = [];
    for (const { rel, src } of parsedFiles) {
      const lines = src.split(/\r?\n/).length;
      if (lines > MAX_SOURCE_LINES) {
        violations.push(`${rel}: ${lines} lines (max ${MAX_SOURCE_LINES})`);
      }
    }
    expect(violations).toEqual([]);
  });

  it("contains zero circular imports across src/", () => {
    const graph = new Map<string, string[]>();
    for (const { file, rel, sf } of parsedFiles) {
      const targets: string[] = [];
      for (const spec of extractRelativeImportsFromAst(sf)) {
        const resolved = resolveImportTarget(file, spec);
        if (resolved && resolved.startsWith(SRC_ROOT)) {
          targets.push(toRel(resolved));
        }
      }
      graph.set(rel, targets);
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
    for (const { file, rel, sf } of parsedFiles) {
      const layer = rel.split("/")[0];
      for (const spec of extractRelativeImportsFromAst(sf)) {
        const resolved = resolveImportTarget(file, spec);
        if (!resolved || !resolved.startsWith(SRC_ROOT)) continue;
        const targetRel = toRel(resolved);
        const targetLayer = targetRel.split("/")[0];

        if (layer === "shared" && targetLayer !== "shared") {
          violations.push(`${rel} -> ${targetRel} (shared/ must be a leaf layer)`);
        }
        if (layer === "dashboard-ui" && targetLayer !== "dashboard-ui" && targetLayer !== "shared") {
          violations.push(`${rel} -> ${targetRel} (dashboard-ui/ may only import shared/)`);
        }
        if (
          layer === "agent" &&
          (targetLayer === "mini" ||
            targetLayer === "dashboard-ui" ||
            targetLayer === "supervisor" ||
            targetLayer === "gateway" ||
            targetLayer === "bootstrap")
        ) {
          violations.push(`${rel} -> ${targetRel} (agent/ must not import ${targetLayer}/)`);
        }
        if (layer === "mini") {
          if (targetLayer === "bootstrap") {
            violations.push(`${rel} -> ${targetRel} (mini/ must not import bootstrap/)`);
          }
          if (
            targetRel.startsWith("supervisor/dashboard") ||
            targetRel.startsWith("supervisor/control-http-server") ||
            targetRel.startsWith("supervisor/public-http-server") ||
            targetRel.includes("workers")
          ) {
            violations.push(`${rel} -> ${targetRel} (mini/ must not import Main dashboard/HTTP/workers modules)`);
          }
        }
        if (layer === "supervisor" && targetLayer === "mini") {
          violations.push(`${rel} -> ${targetRel} (supervisor/ must not import mini/ runtime internals)`);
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
    for (const { rel, src } of parsedFiles) {
      if (/@ts-(?:ignore|expect-error|nocheck)\b/.test(src)) {
        violations.push(rel);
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
    for (const { sf } of parsedFiles) {
      visit(sf);
    }
    expect(total).toBeLessThanOrEqual(MAX_EXPLICIT_ANY_COUNT);
  });

  it("forbids mid-file static import declarations across src/", () => {
    const violations: string[] = [];
    for (const { rel, sf } of parsedFiles) {
      let seenNonImport = false;
      for (const stmt of sf.statements) {
        if (ts.isImportDeclaration(stmt)) {
          if (seenNonImport) {
            violations.push(rel);
            break;
          }
        } else {
          seenNonImport = true;
        }
      }
    }
    expect(violations).toEqual([]);
  });

  it("maintains strict version parity across VERSION, package.json, package-lock.json, Cargo.toml, and Cargo.lock", () => {
    const version = readFileSync(path.join(REPO_ROOT, "VERSION"), "utf8").trim();
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    const lock = JSON.parse(readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf8"));
    const cargo = readFileSync(path.join(REPO_ROOT, "native", "nomsod-native", "Cargo.toml"), "utf8");
    const cargoLock = readFileSync(path.join(REPO_ROOT, "native", "nomsod-native", "Cargo.lock"), "utf8");
    const cargoMatch = cargo.match(/^\s*version\s*=\s*"([^"]+)"/m);
    const cargoLockMatch = cargoLock.match(/name\s*=\s*"nomsod-native"\r?\nversion\s*=\s*"([^"]+)"/);
    const captureCargo = readFileSync(path.join(REPO_ROOT, "native", "nomsod-capture", "Cargo.toml"), "utf8");
    const captureCargoLock = readFileSync(path.join(REPO_ROOT, "native", "nomsod-capture", "Cargo.lock"), "utf8");
    const captureCargoMatch = captureCargo.match(/^\s*version\s*=\s*"([^"]+)"/m);
    const captureCargoLockMatch = captureCargoLock.match(/name\s*=\s*"nomsod-capture"\r?\nversion\s*=\s*"([^"]+)"/);

    expect(version).toMatch(/^\d+\.\d+\.\d+$/);
    expect(pkg.version).toBe(version);
    expect(lock.version).toBe(version);
    expect(lock.packages?.[""]?.version).toBe(version);
    expect(cargoMatch?.[1]).toBe(version);
    expect(cargoLockMatch?.[1]).toBe(version);
    expect(captureCargoMatch?.[1]).toBe(version);
    expect(captureCargoLockMatch?.[1]).toBe(version);
  });
});
