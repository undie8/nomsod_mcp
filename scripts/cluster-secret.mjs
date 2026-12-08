#!/usr/bin/env node
/**
 * Manage Nomsod Encrypted Cluster Secrets locally without exposing plaintext to chat logs.
 *
 * Usage:
 *   node scripts/cluster-secret.mjs list
 *   node scripts/cluster-secret.mjs import [KEY1 KEY2 ...]   # imports non-NOMSOD_* keys from local .env
 *   node scripts/cluster-secret.mjs set KEY                 # reads value from stdin (trimmed)
 *   node scripts/cluster-secret.mjs delete KEY
 *
 * Optional env:
 *   NOMSOD_DEPLOY_DIR  (defaults to cwd)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const deployDir = path.resolve(process.env.NOMSOD_DEPLOY_DIR || process.cwd());
const dotEnvPath = path.join(deployDir, ".env");

function parseDotEnv(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const rawLine of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    let v = line.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    out[k] = v;
  }
  return out;
}

const dotEnv = parseDotEnv(dotEnvPath);
for (const [k, v] of Object.entries(dotEnv)) {
  if (!process.env[k]) process.env[k] = v;
}

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const distStorePath = path.resolve(scriptDir, "..", "dist", "supervisor", "cluster-secrets-store.js");
const distTokenPath = path.resolve(scriptDir, "..", "dist", "shared", "cluster-token.js");

if (!fs.existsSync(distStorePath)) {
  console.error(`Build output missing (${distStorePath}). Run "npm run build" first.`);
  process.exit(1);
}

const { ClusterSecretsStore } = await import(pathToFileURL(distStorePath).href);
const { resolveClusterKey } = await import(pathToFileURL(distTokenPath).href);

const clusterKey = resolveClusterKey();
const nodeName = (process.env.NOMSOD_NODE_NAME || "LOCAL").trim();
const store = new ClusterSecretsStore({
  rootDir: deployDir,
  nodeName,
  clusterId: process.env.NOMSOD_CLUSTER_ID,
  clusterKey
});
await store.initialize();

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === "list" || !cmd) {
  console.log(JSON.stringify({ status: store.status(), secrets: await store.list() }, null, 2));
} else if (cmd === "import") {
  const keys = rest.length > 0 ? rest : undefined;
  const res = await store.importFromDotEnv(keys, dotEnvPath);
  console.log(JSON.stringify(res, null, 2));
} else if (cmd === "set") {
  const key = rest[0];
  if (!key) {
    console.error("Usage: node scripts/cluster-secret.mjs set <KEY>   (reads value from stdin)");
    process.exit(1);
  }
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const value = Buffer.concat(chunks).toString("utf8").trim();
  const res = await store.set(key, value);
  console.log(JSON.stringify(res, null, 2));
} else if (cmd === "delete") {
  const key = rest[0];
  if (!key) {
    console.error("Usage: node scripts/cluster-secret.mjs delete <KEY>");
    process.exit(1);
  }
  const res = await store.delete(key);
  console.log(JSON.stringify(res, null, 2));
} else {
  console.error(`Unknown command: ${cmd}. Expected list | import | set | delete.`);
  process.exit(1);
}
