import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateAdminRpcKeyPair } from "../shared/mini-admin-crypto.js";
import {
  MINI_ACCESS_MODES,
  type MiniAccessMode,
  type MiniActorId
} from "../shared/mini-types.js";
import { AUDIT_GENESIS_HASH, HashChainedAuditLog, MiniAuditHub } from "./audit-log.js";
import { TenantRegistry } from "./tenant-registry.js";
import {
  REGISTRY_LOCK_FILENAME,
  getErrCode,
  loadRegistryFromDisk
} from "./tenant-registry-store.js";

const MIN_REASON_LEN = 5;
const MAX_REASON_LEN = 240;
const MAX_TTL_HOURS = 24;
const MS_PER_HOUR = 60 * 60 * 1_000;
const STATUS_VALUES = new Set(["active", "suspended", "revoked"]);
const ACCESS_MODE_SET = new Set<string>(MINI_ACCESS_MODES);
const VALUE_FLAGS = new Set([
  "data-dir",
  "user",
  "cluster",
  "mode",
  "status",
  "ttl-hours",
  "operator",
  "reason",
  "key-id"
]);
const BOOL_FLAGS = new Set(["json", "help"]);

export interface Kksm2CliIo {
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  env?: Readonly<Record<string, string | undefined>>;
  now?: () => number;
}

interface ParsedArgs {
  command: string;
  flags: Map<string, string>;
  booleans: Set<string>;
}

interface AuditCheckRow {
  label: string;
  path: string;
  present: boolean;
  ok: boolean;
  count: number;
  headHash: string;
  errorLine?: number;
  reason?: string;
}

function defaultIo(): Kksm2CliIo {
  return {
    stdout: line => process.stdout.write(`${line}\n`),
    stderr: line => process.stderr.write(`${line}\n`),
    env: process.env,
    now: () => Date.now()
  };
}

function formatUsage(): string {
  return [
    "Usage: kksm2-cli <command> [options]",
    "",
    "Commands:",
    "  status                                    Show registry counters and lock state (read-only)",
    "  list-users                                List users and owned clusters (read-only)",
    "  override-access-mode                      Local emergency accessMode override (audit-mirrored)",
    "    --user <usr_...> --cluster <mini_...> --mode <managed|on-demand|disabled>",
    "    [--ttl-hours <1..24>] [--operator <id>] --reason <text >= 5 chars>",
    "  set-user-status                           Update user status (active|suspended|revoked)",
    "    --user <usr_...> --status <status> [--operator <id>] --reason <text >= 5 chars>",
    "  set-cluster-status                        Update cluster status (active|suspended|revoked)",
    "    --user <usr_...> --cluster <mini_...> --status <status> [--operator <id>] --reason <text >= 5 chars>",
    "  verify-audit                              Verify hash chains for global and tenant audit logs",
    "  keygen [--key-id <kid>]                   Generate an Ed25519 Admin RPC key pair (base64url)",
    "",
    "Global options:",
    "  --data-dir <path>                         Registry data dir (default: NOMSOD_MINI_DATA_DIR or /data)",
    "  --json                                    Emit machine-readable JSON output",
    "  -h, --help                                Print this help text"
  ].join("\n");
}

function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags = new Map<string, string>();
  const booleans = new Set<string>();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "-h") {
      booleans.add("help");
      continue;
    }
    if (token.startsWith("--")) {
      const body = token.slice(2);
      const eq = body.indexOf("=");
      const name = eq >= 0 ? body.slice(0, eq) : body;
      if (BOOL_FLAGS.has(name)) {
        if (eq >= 0) {
          throw new Error(`Flag --${name} does not accept a value`);
        }
        booleans.add(name);
        continue;
      }
      if (!VALUE_FLAGS.has(name)) {
        throw new Error(`Unknown flag: --${name}`);
      }
      let value: string;
      if (eq >= 0) {
        value = body.slice(eq + 1);
      } else {
        if (i + 1 >= argv.length) {
          throw new Error(`Flag --${name} requires a value`);
        }
        value = argv[i + 1]!;
        i += 1;
      }
      flags.set(name, value);
      continue;
    }
    positionals.push(token);
  }

  if (positionals.length > 1) {
    throw new Error(`Unexpected positional argument: ${positionals[1]}`);
  }
  return {
    command: positionals[0] ?? (booleans.has("help") ? "help" : ""),
    flags,
    booleans
  };
}

function requireFlag(flags: ReadonlyMap<string, string>, name: string): string {
  const value = flags.get(name)?.trim() ?? "";
  if (!value) {
    throw new Error(`Missing required flag: --${name}`);
  }
  return value;
}

function requireReason(flags: ReadonlyMap<string, string>): string {
  const reason = requireFlag(flags, "reason").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  if (reason.length < MIN_REASON_LEN) {
    throw new Error(`--reason must be at least ${MIN_REASON_LEN} characters`);
  }
  if (reason.length > MAX_REASON_LEN) {
    throw new Error(`--reason must be at most ${MAX_REASON_LEN} characters`);
  }
  return reason;
}

function resolveOperatorActor(
  flags: ReadonlyMap<string, string>,
  env: Readonly<Record<string, string | undefined>>
): MiniActorId {
  const raw = flags.get("operator") ?? env.USER ?? env.USERNAME ?? "local-operator";
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._@+-]/g, "-")
    .slice(0, 64);
  return `admin:${clean || "local-operator"}`;
}

function resolveDataDir(
  flags: ReadonlyMap<string, string>,
  env: Readonly<Record<string, string | undefined>>
): string {
  const raw = flags.get("data-dir")?.trim() || env.NOMSOD_MINI_DATA_DIR?.trim() || "/data";
  return path.resolve(raw);
}

function parseStatusFlag(flags: ReadonlyMap<string, string>): "active" | "suspended" | "revoked" {
  const status = requireFlag(flags, "status").toLowerCase();
  if (!STATUS_VALUES.has(status)) {
    throw new Error(`Invalid --status "${status}"; expected active, suspended, or revoked`);
  }
  return status as "active" | "suspended" | "revoked";
}

async function readLockSummary(dataDir: string): Promise<{ locked: boolean; holder?: string }> {
  const lockPath = path.join(dataDir, REGISTRY_LOCK_FILENAME);
  try {
    const raw = (await fs.readFile(lockPath, "utf8")).trim();
    return { locked: true, holder: raw.slice(0, 128) };
  } catch (err) {
    if (getErrCode(err) === "ENOENT") {
      return { locked: false };
    }
    throw err;
  }
}

async function handleStatus(dataDir: string, asJson: boolean, io: Kksm2CliIo): Promise<number> {
  const [{ snapshot }, lock] = await Promise.all([
    loadRegistryFromDisk(dataDir),
    readLockSummary(dataDir)
  ]);
  const summary = {
    dataDir,
    revision: snapshot.revision,
    revocationSeq: snapshot.revocationSeq,
    users: snapshot.users.length,
    clusters: snapshot.clusters.length,
    devices: snapshot.devices.length,
    activeDevices: snapshot.devices.filter(d => d.status === "active").length,
    lockPresent: lock.locked,
    ...(lock.holder ? { lockHolder: lock.holder } : {})
  };
  if (asJson) {
    io.stdout(JSON.stringify(summary));
  } else {
    io.stdout(`dataDir=${summary.dataDir}`);
    io.stdout(`revision=${summary.revision} revocationSeq=${summary.revocationSeq}`);
    io.stdout(
      `users=${summary.users} clusters=${summary.clusters} devices=${summary.devices} (active=${summary.activeDevices})`
    );
    io.stdout(`lockPresent=${summary.lockPresent}${summary.lockHolder ? ` (${summary.lockHolder})` : ""}`);
  }
  return 0;
}

async function handleListUsers(dataDir: string, asJson: boolean, io: Kksm2CliIo): Promise<number> {
  const { snapshot } = await loadRegistryFromDisk(dataDir);
  const rows = snapshot.users.map(user => ({
    userId: user.userId,
    email: user.email,
    displayName: user.displayName,
    status: user.status,
    defaultClusterId: user.defaultClusterId,
    clusters: snapshot.clusters
      .filter(c => c.ownerUserId === user.userId)
      .map(c => ({
        clusterId: c.clusterId,
        slug: c.slug,
        status: c.status,
        accessMode: c.accessMode,
        onDemandGrantExpiresAtMs: c.onDemandGrantExpiresAtMs ?? null
      }))
  }));
  if (asJson) {
    io.stdout(JSON.stringify({ users: rows }));
    return 0;
  }
  if (rows.length === 0) {
    io.stdout("(no users)");
    return 0;
  }
  for (const row of rows) {
    const clusterSummary = row.clusters
      .map(c => `${c.clusterId}:${c.slug}[${c.status}/${c.accessMode}]`)
      .join(", ");
    io.stdout(`${row.userId}  ${row.status}  ${row.email}  clusters=${clusterSummary || "none"}`);
  }
  return 0;
}

async function handleOverrideAccessMode(
  dataDir: string,
  flags: ReadonlyMap<string, string>,
  actorId: MiniActorId,
  now: () => number,
  asJson: boolean,
  io: Kksm2CliIo
): Promise<number> {
  const userId = requireFlag(flags, "user");
  const clusterId = requireFlag(flags, "cluster");
  const rawMode = requireFlag(flags, "mode").toLowerCase();
  if (!ACCESS_MODE_SET.has(rawMode)) {
    throw new Error(`Invalid --mode "${rawMode}"; expected managed, on-demand, or disabled`);
  }
  const accessMode = rawMode as MiniAccessMode;
  const reason = requireReason(flags);
  const rawTtl = flags.get("ttl-hours")?.trim();
  const nowMs = now();
  let onDemandGrantExpiresAtMs: number | undefined;
  if (accessMode === "on-demand") {
    const hours = rawTtl ? Number(rawTtl) : 4;
    if (!Number.isFinite(hours) || hours <= 0 || hours > MAX_TTL_HOURS) {
      throw new Error(`--ttl-hours must be between 0 (exclusive) and ${MAX_TTL_HOURS}`);
    }
    onDemandGrantExpiresAtMs = Math.trunc(nowMs + hours * MS_PER_HOUR);
  } else if (rawTtl !== undefined && rawTtl.length > 0) {
    throw new Error("--ttl-hours is only allowed when --mode is on-demand");
  }

  const registry = await TenantRegistry.open({ dataDir, now });
  try {
    const existing = registry.findClusterById(clusterId);
    const previousMode = existing?.accessMode ?? null;
    const previousExpiresAtMs = existing?.onDemandGrantExpiresAtMs ?? null;
    const updated = await registry.setClusterAccessMode({
      userId,
      clusterId,
      callerKind: "kksm2-cli",
      accessMode,
      onDemandGrantExpiresAtMs,
      nowMs
    });
    const audit = new MiniAuditHub(dataDir, now);
    const auditEntry = {
      event: "override_access_mode",
      outcome: "ok" as const,
      tsMs: nowMs,
      authChannel: "kksm2-cli" as const,
      actorId,
      targetUserId: userId,
      targetOwnerId: userId,
      clusterId,
      reason,
      detail: {
        previousMode,
        nextMode: updated.accessMode,
        previousExpiresAtMs,
        nextExpiresAtMs: updated.onDemandGrantExpiresAtMs ?? null
      }
    };
    const [adminRecord, ownerRecord] = await Promise.all([
      audit.adminActions.append(auditEntry),
      audit.appendTenantOwnerVisibleEvent(clusterId, auditEntry)
    ]);
    const result = {
      ok: true,
      userId,
      clusterId,
      previousMode,
      accessMode: updated.accessMode,
      onDemandGrantExpiresAtMs: updated.onDemandGrantExpiresAtMs ?? null,
      actorId,
      authChannel: "kksm2-cli",
      adminAuditSeq: adminRecord.seq,
      ownerAuditSeq: ownerRecord.seq
    };
    if (asJson) {
      io.stdout(JSON.stringify(result));
    } else {
      io.stdout(
        `Updated cluster ${clusterId} accessMode: ${previousMode ?? "unknown"} -> ${updated.accessMode}`
      );
      io.stdout(
        `Audit recorded (authChannel=kksm2-cli): admin-actions#${adminRecord.seq}, owner-visible#${ownerRecord.seq}`
      );
      io.stdout("Note: restart nomsod-mini if it was stopped for offline lock access.");
    }
    return 0;
  } finally {
    await registry.close();
  }
}

async function handleSetUserStatus(
  dataDir: string,
  flags: ReadonlyMap<string, string>,
  actorId: MiniActorId,
  now: () => number,
  asJson: boolean,
  io: Kksm2CliIo
): Promise<number> {
  const userId = requireFlag(flags, "user");
  const status = parseStatusFlag(flags);
  const reason = requireReason(flags);
  const nowMs = now();

  const registry = await TenantRegistry.open({ dataDir, now });
  try {
    const previousStatus = registry.findUserById(userId)?.status ?? null;
    const updated = await registry.setUserStatus({ userId, status, reason, actorId, nowMs });
    const ownedClusters = registry.listClustersForUser(userId);
    const audit = new MiniAuditHub(dataDir, now);
    const baseEntry = {
      event: "set_user_status",
      outcome: "ok" as const,
      tsMs: nowMs,
      authChannel: "kksm2-cli" as const,
      actorId,
      targetUserId: userId,
      targetOwnerId: userId,
      reason,
      detail: { previousStatus, nextStatus: updated.status }
    };
    const adminRecord = await audit.adminActions.append(baseEntry);
    for (const cluster of ownedClusters) {
      await audit.appendTenantOwnerVisibleEvent(cluster.clusterId, {
        ...baseEntry,
        clusterId: cluster.clusterId
      });
    }
    const result = {
      ok: true,
      userId,
      previousStatus,
      status: updated.status,
      actorId,
      authChannel: "kksm2-cli",
      adminAuditSeq: adminRecord.seq,
      mirroredClusters: ownedClusters.map(c => c.clusterId)
    };
    if (asJson) {
      io.stdout(JSON.stringify(result));
    } else {
      io.stdout(`Updated user ${userId} status: ${previousStatus ?? "unknown"} -> ${updated.status}`);
      io.stdout(`Audit recorded (authChannel=kksm2-cli): admin-actions#${adminRecord.seq}`);
    }
    return 0;
  } finally {
    await registry.close();
  }
}

async function handleSetClusterStatus(
  dataDir: string,
  flags: ReadonlyMap<string, string>,
  actorId: MiniActorId,
  now: () => number,
  asJson: boolean,
  io: Kksm2CliIo
): Promise<number> {
  const userId = requireFlag(flags, "user");
  const clusterId = requireFlag(flags, "cluster");
  const status = parseStatusFlag(flags);
  const reason = requireReason(flags);
  const nowMs = now();

  const registry = await TenantRegistry.open({ dataDir, now });
  try {
    const previousStatus = registry.findClusterById(clusterId)?.status ?? null;
    const updated = await registry.setClusterStatus({
      userId,
      clusterId,
      status,
      reason,
      actorId,
      nowMs
    });
    const audit = new MiniAuditHub(dataDir, now);
    const entry = {
      event: "set_cluster_status",
      outcome: "ok" as const,
      tsMs: nowMs,
      authChannel: "kksm2-cli" as const,
      actorId,
      targetUserId: userId,
      targetOwnerId: userId,
      clusterId,
      reason,
      detail: { previousStatus, nextStatus: updated.status }
    };
    const [adminRecord, ownerRecord] = await Promise.all([
      audit.adminActions.append(entry),
      audit.appendTenantOwnerVisibleEvent(clusterId, entry)
    ]);
    const result = {
      ok: true,
      userId,
      clusterId,
      previousStatus,
      status: updated.status,
      actorId,
      authChannel: "kksm2-cli",
      adminAuditSeq: adminRecord.seq,
      ownerAuditSeq: ownerRecord.seq
    };
    if (asJson) {
      io.stdout(JSON.stringify(result));
    } else {
      io.stdout(
        `Updated cluster ${clusterId} status: ${previousStatus ?? "unknown"} -> ${updated.status}`
      );
      io.stdout(
        `Audit recorded (authChannel=kksm2-cli): admin-actions#${adminRecord.seq}, owner-visible#${ownerRecord.seq}`
      );
    }
    return 0;
  } finally {
    await registry.close();
  }
}

async function checkAuditFile(label: string, filePath: string): Promise<AuditCheckRow> {
  try {
    await fs.access(filePath);
  } catch (err) {
    if (getErrCode(err) === "ENOENT") {
      return {
        label,
        path: filePath,
        present: false,
        ok: true,
        count: 0,
        headHash: AUDIT_GENESIS_HASH
      };
    }
    throw err;
  }
  const verified = await HashChainedAuditLog.verifyFile(filePath);
  return {
    label,
    path: filePath,
    present: true,
    ok: verified.ok,
    count: verified.count,
    headHash: verified.headHash,
    ...(verified.errorLine !== undefined ? { errorLine: verified.errorLine } : {}),
    ...(verified.reason !== undefined ? { reason: verified.reason } : {})
  };
}

async function handleVerifyAudit(dataDir: string, asJson: boolean, io: Kksm2CliIo): Promise<number> {
  const targets: Array<{ label: string; filePath: string }> = [
    { label: "global/admin-actions", filePath: path.join(dataDir, "audit", "admin-actions.jsonl") },
    { label: "global/admin-rpc", filePath: path.join(dataDir, "audit", "admin-rpc.jsonl") },
    { label: "global/auth-events", filePath: path.join(dataDir, "audit", "auth-events.jsonl") }
  ];
  const tenantsDir = path.join(dataDir, "tenants");
  try {
    const entries = await fs.readdir(tenantsDir, { withFileTypes: true });
    const clusterDirs = entries
      .filter(entry => entry.isDirectory())
      .map(entry => entry.name)
      .sort();
    for (const clusterId of clusterDirs) {
      const ownerLog = path.join(tenantsDir, clusterId, "audit", "owner-visible.jsonl");
      try {
        await fs.access(ownerLog);
        targets.push({ label: `tenant/${clusterId}/owner-visible`, filePath: ownerLog });
      } catch (err) {
        if (getErrCode(err) !== "ENOENT") throw err;
      }
    }
  } catch (err) {
    if (getErrCode(err) !== "ENOENT") throw err;
  }

  const results = await Promise.all(targets.map(t => checkAuditFile(t.label, t.filePath)));
  const allOk = results.every(r => r.ok);
  if (asJson) {
    io.stdout(JSON.stringify({ ok: allOk, logs: results }));
  } else {
    for (const row of results) {
      const status = row.ok ? "OK" : `FAIL(${row.reason ?? "invalid"}@line:${row.errorLine ?? "?"})`;
      io.stdout(`${status}  ${row.label}  count=${row.count}  headHash=${row.headHash}`);
    }
  }
  return allOk ? 0 : 1;
}

function handleKeygen(
  flags: ReadonlyMap<string, string>,
  now: () => number,
  asJson: boolean,
  io: Kksm2CliIo
): number {
  const stamp = new Date(now()).toISOString().slice(0, 10).replace(/-/g, "");
  const keyId = flags.get("key-id")?.trim() || `k-${stamp}`;
  const pair = generateAdminRpcKeyPair();
  const payload = {
    keyId,
    algorithm: "Ed25519",
    publicKeyRawBase64Url: pair.publicKeyRawBase64Url,
    privateKeyRawBase64Url: pair.privateKeyRawBase64Url,
    keyringEntry: `${keyId}=${pair.publicKeyRawBase64Url}`
  };
  if (asJson) {
    io.stdout(JSON.stringify(payload));
  } else {
    io.stdout(`keyId=${payload.keyId}`);
    io.stdout(`publicKey=${payload.publicKeyRawBase64Url}`);
    io.stdout(`privateKey=${payload.privateKeyRawBase64Url}`);
    io.stdout(`keyringEntry=${payload.keyringEntry}`);
  }
  return 0;
}

/**
 * Local `KKSM2` emergency override and operations CLI entrypoint.
 * Read-only subcommands skip `registry.lock`; mutating subcommands reuse `TenantRegistry.open()`.
 */
export async function runKksm2Cli(
  argv: readonly string[],
  io: Kksm2CliIo = defaultIo()
): Promise<number> {
  const env = io.env ?? process.env;
  const now = io.now ?? (() => Date.now());
  let parsed: ParsedArgs;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    io.stderr(`Error: ${err instanceof Error ? err.message : String(err)}`);
    io.stderr(formatUsage());
    return 2;
  }

  const asJson = parsed.booleans.has("json");
  if (!parsed.command || parsed.command === "help" || parsed.booleans.has("help")) {
    io.stdout(formatUsage());
    return parsed.command || parsed.booleans.has("help") ? 0 : 2;
  }

  try {
    if (parsed.command === "keygen") {
      return handleKeygen(parsed.flags, now, asJson, io);
    }
    const dataDir = resolveDataDir(parsed.flags, env);
    if (parsed.command === "status") {
      return await handleStatus(dataDir, asJson, io);
    }
    if (parsed.command === "list-users") {
      return await handleListUsers(dataDir, asJson, io);
    }
    if (parsed.command === "verify-audit") {
      return await handleVerifyAudit(dataDir, asJson, io);
    }
    const actorId = resolveOperatorActor(parsed.flags, env);
    if (parsed.command === "override-access-mode") {
      return await handleOverrideAccessMode(dataDir, parsed.flags, actorId, now, asJson, io);
    }
    if (parsed.command === "set-user-status") {
      return await handleSetUserStatus(dataDir, parsed.flags, actorId, now, asJson, io);
    }
    if (parsed.command === "set-cluster-status") {
      return await handleSetClusterStatus(dataDir, parsed.flags, actorId, now, asJson, io);
    }
    io.stderr(`Error: unknown command "${parsed.command}"`);
    io.stderr(formatUsage());
    return 2;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (asJson) {
      io.stderr(JSON.stringify({ ok: false, error: message }));
    } else {
      io.stderr(`Error: ${message}`);
    }
    return 1;
  }
}

const currentFile = fileURLToPath(import.meta.url);
const entryArg = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (entryArg === currentFile) {
  runKksm2Cli(process.argv.slice(2)).then(
    code => {
      process.exitCode = code;
    },
    err => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`Fatal: ${msg}\n`);
      process.exitCode = 1;
    }
  );
}
