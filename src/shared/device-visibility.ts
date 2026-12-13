export const DEVICE_CATEGORIES = ["core", "ssh", "support", "mini"] as const;
export type DeviceCategory = (typeof DEVICE_CATEGORIES)[number];

export const DEVICE_INCLUDE_FILTERS = ["core", "ssh", "support", "mini", "all"] as const;
export type DeviceIncludeFilter = (typeof DEVICE_INCLUDE_FILTERS)[number];

export const PING_INCLUDE_FILTERS = ["core", "support", "mini", "all"] as const;
export type PingIncludeFilter = (typeof PING_INCLUDE_FILTERS)[number];

export const DEFAULT_LIST_INCLUDE: readonly DeviceCategory[] = ["core", "ssh"];
export const DEFAULT_FANOUT_INCLUDE: readonly DeviceCategory[] = ["core"];

export const DEFAULT_LIST_LIMIT = 50;
export const MAX_LIST_LIMIT = 200;
export const MAX_LIST_OFFSET = 10_000;
export const DEFAULT_FANOUT_CAP = 50;
export const DEFAULT_FANOUT_CONCURRENCY = 8;

export const MINI_CLUSTER_ID_RE = /^mini_[a-z0-9]{12}$/;
const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/;
const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;
const CATEGORY_SET = new Set<string>(DEVICE_CATEGORIES);
const INCLUDE_SET = new Set<string>(DEVICE_INCLUDE_FILTERS);

export interface ClassifiableDevice {
  deviceId?: string;
  deviceKind?: DeviceCategory;
  clusterId?: string;
  miniClusterId?: string;
  miniClusterSlug?: string;
  displayName?: string;
  hostname?: string;
  online?: boolean;
  isSupportGuest?: boolean;
  isSshTarget?: boolean;
  isMiniNode?: boolean;
}

export interface ParsedMiniDeviceId {
  clusterId: string;
  innerDeviceId: string;
  isNestedExternal: boolean;
}

export interface CategoryCount {
  total: number;
  online: number;
}

export interface MiniCategoryCount extends CategoryCount {
  clusters: number;
  onlineClusters: number;
}

export interface DeviceSummary {
  core: CategoryCount;
  ssh: CategoryCount;
  support: CategoryCount;
  mini: MiniCategoryCount;
}

export interface HiddenRemoteCounts {
  support: number;
  mini: number;
}

export interface FilterDevicesOptions {
  include?: readonly DeviceIncludeFilter[];
  query?: string;
  clusterId?: string;
  limit?: number;
  offset?: number;
}

export interface FilteredDevicesResult<T extends ClassifiableDevice> {
  computers: T[];
  summary: DeviceSummary;
  hidden: HiddenRemoteCounts;
  hiddenMatches?: HiddenRemoteCounts;
  totalMatched: number;
  returned: number;
  truncated: boolean;
  hint?: string;
}

export type ParseIncludeResult =
  | { ok: true; categories: Set<DeviceCategory>; explicit: boolean }
  | { ok: false; invalidTokens: string[] };

export interface FanoutSelectionOptions {
  include?: readonly DeviceIncludeFilter[];
  cap?: number;
}

export interface FanoutSelectionResult<T extends ClassifiableDevice & { deviceId: string }> {
  selected: T[];
  truncated: boolean;
  capSkippedCount: number;
  skippedByCategory: Record<DeviceCategory, number>;
}

export function formatMiniDeviceId(clusterId: string, innerDeviceId: string): string {
  if (!MINI_CLUSTER_ID_RE.test(clusterId)) {
    throw new Error(`Invalid mini clusterId: "${clusterId}"`);
  }
  if (!innerDeviceId || CONTROL_OR_SPACE_RE.test(innerDeviceId)) {
    throw new Error("Invalid inner deviceId for mini composite identifier");
  }
  return `${clusterId}:${innerDeviceId}`;
}

export function parseMiniDeviceId(compositeId: string): ParsedMiniDeviceId | null {
  if (!compositeId || typeof compositeId !== "string") return null;
  const colonIdx = compositeId.indexOf(":");
  if (colonIdx <= 0) return null;
  const clusterId = compositeId.slice(0, colonIdx);
  const innerDeviceId = compositeId.slice(colonIdx + 1);
  if (!MINI_CLUSTER_ID_RE.test(clusterId)) return null;
  if (!innerDeviceId || CONTROL_CHAR_RE.test(innerDeviceId) || innerDeviceId.trim() !== innerDeviceId) {
    return null;
  }
  const isNestedExternal =
    innerDeviceId.startsWith("ssh_") ||
    innerDeviceId.startsWith("support_") ||
    innerDeviceId.startsWith("mini_");
  return { clusterId, innerDeviceId, isNestedExternal };
}

export function isDeviceOnline(device: Pick<ClassifiableDevice, "online">): boolean {
  return device.online !== false;
}

export function classifyDevice(device: ClassifiableDevice): DeviceCategory {
  if (device.deviceKind && CATEGORY_SET.has(device.deviceKind)) {
    return device.deviceKind;
  }
  if (device.isMiniNode === true) return "mini";
  if (device.isSupportGuest === true) return "support";
  if (device.isSshTarget === true) return "ssh";

  const id = typeof device.deviceId === "string" ? device.deviceId : "";
  if (parseMiniDeviceId(id) !== null) return "mini";
  if (id.startsWith("support_")) return "support";
  if (id.startsWith("ssh_")) return "ssh";
  return "core";
}

export function normalizeOptionalFilterText(value: string | undefined): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function expandIncludeCategories(
  include: readonly DeviceIncludeFilter[] | undefined,
  defaults: readonly DeviceCategory[]
): Set<DeviceCategory> {
  if (!include || include.length === 0) {
    return new Set(defaults);
  }
  const result = new Set<DeviceCategory>();
  for (const token of include) {
    if (token === "all") {
      for (const cat of DEVICE_CATEGORIES) result.add(cat);
    } else if (CATEGORY_SET.has(token)) {
      result.add(token);
    }
  }
  return result.size > 0 ? result : new Set(defaults);
}

export function parseIncludeQueryParam(
  searchParams: URLSearchParams,
  defaults: readonly DeviceCategory[]
): ParseIncludeResult {
  const rawValues = searchParams.getAll("include");
  if (rawValues.length === 0) {
    return { ok: true, categories: new Set(defaults), explicit: false };
  }

  const parsedTokens: DeviceIncludeFilter[] = [];
  const invalidTokens: string[] = [];
  const seenInvalid = new Set<string>();

  for (const raw of rawValues) {
    const parts = raw.split(",");
    for (const part of parts) {
      const token = part.trim().toLowerCase();
      if (!token) {
        if (!seenInvalid.has("<empty>")) {
          seenInvalid.add("<empty>");
          invalidTokens.push("<empty>");
        }
        continue;
      }
      if (INCLUDE_SET.has(token)) {
        parsedTokens.push(token as DeviceIncludeFilter);
      } else if (!seenInvalid.has(token)) {
        seenInvalid.add(token);
        invalidTokens.push(token);
      }
    }
  }

  if (invalidTokens.length > 0 || parsedTokens.length === 0) {
    return {
      ok: false,
      invalidTokens: invalidTokens.length > 0 ? invalidTokens : ["<empty>"]
    };
  }

  return {
    ok: true,
    categories: expandIncludeCategories(parsedTokens, defaults),
    explicit: true
  };
}

function resolveDeviceClusterId(device: ClassifiableDevice): string | undefined {
  const miniId = normalizeOptionalFilterText(device.miniClusterId);
  if (miniId) return miniId;
  const parsed = typeof device.deviceId === "string" ? parseMiniDeviceId(device.deviceId) : null;
  if (parsed) return parsed.clusterId;
  return normalizeOptionalFilterText(device.clusterId);
}

function matchesQueryAndCluster(
  device: ClassifiableDevice,
  lowerQuery: string | undefined,
  clusterId: string | undefined
): boolean {
  if (clusterId && resolveDeviceClusterId(device) !== clusterId) {
    return false;
  }
  if (!lowerQuery) return true;
  const fields = [
    device.displayName,
    device.hostname,
    device.deviceId,
    device.miniClusterSlug,
    device.miniClusterId,
    device.clusterId
  ];
  return fields.some(field => typeof field === "string" && field.toLocaleLowerCase().includes(lowerQuery));
}

function formatPassiveHint(
  mode: "default" | "query",
  counts: HiddenRemoteCounts,
  miniClusters: number
): string | undefined {
  const parts: string[] = [];
  if (counts.support > 0) {
    parts.push(`${counts.support} support guest${counts.support === 1 ? "" : "s"}`);
  }
  if (counts.mini > 0) {
    const clusterSuffix =
      mode === "default" && miniClusters > 0
        ? ` across ${miniClusters} cluster${miniClusters === 1 ? "" : "s"}`
        : "";
    parts.push(`${counts.mini} mini node${counts.mini === 1 ? "" : "s"}${clusterSuffix}`);
  }
  if (parts.length === 0) return undefined;
  const prefix =
    mode === "default"
      ? "Omitted by default"
      : "Additional query matches exist in excluded categories";
  return `${prefix}: ${parts.join(", ")}. Report these counts only; do not re-call list_computers with include unless the user explicitly asks to inspect those categories.`;
}

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function filterAndSummarizeDevices<T extends ClassifiableDevice>(
  devices: readonly T[],
  options: FilterDevicesOptions = {}
): FilteredDevicesResult<T> {
  const summary: DeviceSummary = {
    core: { total: 0, online: 0 },
    ssh: { total: 0, online: 0 },
    support: { total: 0, online: 0 },
    mini: { total: 0, online: 0, clusters: 0, onlineClusters: 0 }
  };
  const allMiniClusters = new Set<string>();
  const onlineMiniClusters = new Set<string>();

  const classified: Array<{ device: T; category: DeviceCategory }> = [];
  for (const device of devices) {
    if (!device || typeof device !== "object") continue;
    const category = classifyDevice(device);
    const online = isDeviceOnline(device);
    summary[category].total += 1;
    if (online) summary[category].online += 1;
    if (category === "mini") {
      const clusterKey = resolveDeviceClusterId(device) ?? "unknown";
      allMiniClusters.add(clusterKey);
      if (online) onlineMiniClusters.add(clusterKey);
    }
    classified.push({ device, category });
  }
  summary.mini.clusters = allMiniClusters.size;
  summary.mini.onlineClusters = onlineMiniClusters.size;

  const hasExplicitInclude = Array.isArray(options.include) && options.include.length > 0;
  const normalizedQuery = normalizeOptionalFilterText(options.query);
  const lowerQuery = normalizedQuery?.toLocaleLowerCase();
  const normalizedClusterId = normalizeOptionalFilterText(options.clusterId);

  const effective = hasExplicitInclude
    ? expandIncludeCategories(options.include, DEFAULT_LIST_INCLUDE)
    : normalizedClusterId
      ? new Set<DeviceCategory>(DEVICE_CATEGORIES)
      : new Set<DeviceCategory>(DEFAULT_LIST_INCLUDE);

  const matched: T[] = [];
  const hiddenMatches: HiddenRemoteCounts = { support: 0, mini: 0 };

  for (const { device, category } of classified) {
    if (effective.has(category)) {
      if (matchesQueryAndCluster(device, lowerQuery, normalizedClusterId)) {
        matched.push(device);
      }
    } else if (
      lowerQuery &&
      (category === "support" || category === "mini") &&
      matchesQueryAndCluster(device, lowerQuery, normalizedClusterId)
    ) {
      hiddenMatches[category] += 1;
    }
  }

  const hidden: HiddenRemoteCounts = {
    support: effective.has("support") ? 0 : summary.support.total,
    mini: effective.has("mini") ? 0 : summary.mini.total
  };

  const limit = clampInt(options.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT);
  const offset = clampInt(options.offset, 0, 0, MAX_LIST_OFFSET);
  const computers = matched.slice(offset, offset + limit);
  const totalMatched = matched.length;
  const returned = computers.length;
  const truncated = offset + returned < totalMatched;

  const isDefaultView = !hasExplicitInclude && !normalizedQuery && !normalizedClusterId;
  const hasHiddenMatches = hiddenMatches.support > 0 || hiddenMatches.mini > 0;
  const hint = isDefaultView
    ? formatPassiveHint("default", hidden, summary.mini.clusters)
    : !hasExplicitInclude && lowerQuery && hasHiddenMatches
      ? formatPassiveHint("query", hiddenMatches, 0)
      : undefined;

  return {
    computers,
    summary,
    hidden,
    ...(hasHiddenMatches ? { hiddenMatches } : {}),
    totalMatched,
    returned,
    truncated,
    ...(hint ? { hint } : {})
  };
}

export function selectFanoutDevices<T extends ClassifiableDevice>(
  devices: readonly T[],
  options: FanoutSelectionOptions = {}
): FanoutSelectionResult<T & { deviceId: string }> {
  const effective = expandIncludeCategories(options.include, DEFAULT_FANOUT_INCLUDE);
  const cap = clampInt(options.cap, DEFAULT_FANOUT_CAP, 1, MAX_LIST_LIMIT);
  const skippedByCategory: Record<DeviceCategory, number> = {
    core: 0,
    ssh: 0,
    support: 0,
    mini: 0
  };
  const eligible: Array<T & { deviceId: string }> = [];

  for (const device of devices) {
    if (!device || typeof device.deviceId !== "string" || device.deviceId.length === 0) continue;
    if (!isDeviceOnline(device)) continue;
    const category = classifyDevice(device);
    if (!effective.has(category)) {
      skippedByCategory[category] += 1;
      continue;
    }
    eligible.push(device as T & { deviceId: string });
  }

  eligible.sort((a, b) => (a.deviceId < b.deviceId ? -1 : a.deviceId > b.deviceId ? 1 : 0));
  const selected = eligible.slice(0, cap);
  const capSkippedCount = Math.max(0, eligible.length - selected.length);
  return {
    selected,
    truncated: capSkippedCount > 0,
    capSkippedCount,
    skippedByCategory
  };
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(items.length, Math.trunc(concurrency) || 1));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (true) {
      const idx = nextIndex;
      nextIndex += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx]!, idx);
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
