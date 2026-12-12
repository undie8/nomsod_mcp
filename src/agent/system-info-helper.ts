import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function renameWithRetry(src: string, dest: string, maxAttempts = 6): Promise<void> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await fs.rename(src, dest);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      const retryable = code === "EBUSY" || code === "EPERM" || code === "EACCES";
      if (!retryable || attempt === maxAttempts) {
        throw err;
      }
      await new Promise(resolve => setTimeout(resolve, 25 * attempt));
    }
  }
}

export function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function requiredString(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`${key} is required`);
  return value;
}

export interface GpuInfo {
  index: number;
  name: string;
  memoryUsedMB: number;
  memoryTotalMB: number;
  utilizationPercent: number;
  temperatureC?: number;
}

export function parseNvidiaSmiOutput(stdout: string): GpuInfo[] {
  const parseNum = (s: string | undefined): number => {
    if (!s || !s.trim()) return NaN;
    return Number(s.trim());
  };
  const gpus: GpuInfo[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(",").map(s => s.trim());
    if (parts.length < 6) continue;
    const index = parseNum(parts[0]);
    const tail = parts.slice(-4);
    const name = parts.slice(1, -4).join(", ");
    const memoryUsedMB = parseNum(tail[0]);
    const memoryTotalMB = parseNum(tail[1]);
    const utilizationPercent = parseNum(tail[2]);
    const temp = parseNum(tail[3]);
    if (!Number.isFinite(index) || !name) continue;
    gpus.push({
      index,
      name,
      memoryUsedMB: Number.isFinite(memoryUsedMB) ? memoryUsedMB : 0,
      memoryTotalMB: Number.isFinite(memoryTotalMB) ? memoryTotalMB : 0,
      utilizationPercent: Number.isFinite(utilizationPercent) ? utilizationPercent : 0,
      ...(Number.isFinite(temp) ? { temperatureC: temp } : {})
    });
  }
  return gpus;
}

export async function queryNvidiaGpus(): Promise<GpuInfo[]> {
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      [
        "--query-gpu=index,name,memory.used,memory.total,utilization.gpu,temperature.gpu",
        "--format=csv,noheader,nounits"
      ],
      { windowsHide: true, timeout: 2_500, maxBuffer: 256 * 1024 }
    );
    return parseNvidiaSmiOutput(stdout);
  } catch {
    return [];
  }
}

export interface ProcessEntry {
  pid: number;
  name: string;
  memoryMB: number;
  cpu: number;
}

export function parsePosixPsOutput(stdout: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.trim().match(/^(\d+)\s+(\d+)\s+([\d.,]+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    const rssKb = Number(match[2]);
    const cpu = Number(match[3].replace(",", "."));
    const rawComm = match[4].trim();
    const isKernelThread = rawComm.startsWith("[") && rawComm.endsWith("]");
    const name = isKernelThread ? rawComm : (path.basename(rawComm) || rawComm);
    entries.push({
      pid,
      name,
      memoryMB: Math.round((rssKb / 1024) * 10) / 10,
      cpu: Number.isFinite(cpu) ? Math.round(cpu * 100) / 100 : 0
    });
  }
  return entries;
}
