import { describe, expect, it } from "vitest";
import { executeAction, parseNvidiaSmiOutput, parsePosixPsOutput } from "../src/agent/actions.js";
import { parseQuerySessionOutput } from "../src/agent/windows-autologon.js";

interface ProcessListResult {
  platform: string;
  sortBy: "memory" | "cpu";
  limit: number;
  filter?: string;
  memoryMetric: string;
  cpuMetric: string;
  totalProcesses: number;
  totalMatched: number;
  processes: Array<Record<string, unknown>>;
}

describe("system.processes action", () => {
  it("lists processes sorted by memory without exposing raw command lines", async () => {
    const res = (await executeAction("system.processes", {
      sortBy: "memory",
      limit: 10
    })) as ProcessListResult;

    expect(res.platform).toBe(process.platform);
    expect(res.sortBy).toBe("memory");
    expect(res.limit).toBe(10);
    expect(res.memoryMetric).toBe(process.platform === "win32" ? "WorkingSet" : "RSS");
    expect(res.cpuMetric).toBe(process.platform === "win32" ? "cpuSeconds" : "cpuPercent");
    expect(res.totalProcesses).toBeGreaterThan(0);
    expect(res.processes.length).toBeGreaterThan(0);
    expect(res.processes.length).toBeLessThanOrEqual(10);

    for (let i = 0; i < res.processes.length; i++) {
      const p = res.processes[i];
      expect(typeof p.pid).toBe("number");
      expect(typeof p.name).toBe("string");
      expect(typeof p.memoryMB).toBe("number");
      expect(typeof p.cpu).toBe("number");
      // Security invariant: never leak raw command-line arguments/secrets
      expect(p).not.toHaveProperty("cmdline");
      expect(p).not.toHaveProperty("commandLine");
      expect(p).not.toHaveProperty("args");
      if (i > 0) {
        expect(Number(res.processes[i - 1].memoryMB)).toBeGreaterThanOrEqual(Number(p.memoryMB));
      }
    }
  });

  it("supports case-insensitive name filtering and cpu sorting", async () => {
    const res = (await executeAction("system.processes", {
      sortBy: "cpu",
      limit: 20,
      filter: "NODE"
    })) as ProcessListResult;

    expect(res.sortBy).toBe("cpu");
    expect(res.filter).toBe("NODE");
    expect(res.processes.length).toBeGreaterThan(0);
    for (let i = 0; i < res.processes.length; i++) {
      const p = res.processes[i];
      expect(String(p.name).toLowerCase()).toContain("node");
      if (i > 0) {
        expect(Number(res.processes[i - 1].cpu)).toBeGreaterThanOrEqual(Number(p.cpu));
      }
    }
  });

  it("handles non-matching filter and non-finite limit safely", async () => {
    const res = (await executeAction("system.processes", {
      limit: Number.NaN,
      filter: "definitely_no_such_process_xyz_999"
    })) as ProcessListResult;

    expect(res.limit).toBe(25);
    expect(res.totalMatched).toBe(0);
    expect(res.processes).toEqual([]);
  });

  it("parses POSIX ps output with comma decimals, spaces in comm, and Linux kernel threads", () => {
    const sample = [
      "  101  51200  12,5 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome Helper",
      "    2      0   0.0 [kworker/0:1-events]",
      "  333 102400   3.75 /usr/local/bin/node"
    ].join("\n");

    const parsed = parsePosixPsOutput(sample);
    expect(parsed).toEqual([
      { pid: 101, name: "Google Chrome Helper", memoryMB: 50, cpu: 12.5 },
      { pid: 2, name: "[kworker/0:1-events]", memoryMB: 0, cpu: 0 },
      { pid: 333, name: "node", memoryMB: 100, cpu: 3.75 }
    ]);
  });

  it("parses nvidia-smi GPU stats CSV output cleanly", () => {
    const sample = [
      "0, NVIDIA GeForce RTX 4090, 4096, 24576, 35, 58",
      "1, NVIDIA T4, 512, 15360, 0, [N/A]"
    ].join("\n");
    expect(parseNvidiaSmiOutput(sample)).toEqual([
      {
        index: 0,
        name: "NVIDIA GeForce RTX 4090",
        memoryUsedMB: 4096,
        memoryTotalMB: 24576,
        utilizationPercent: 35,
        temperatureC: 58
      },
      {
        index: 1,
        name: "NVIDIA T4",
        memoryUsedMB: 512,
        memoryTotalMB: 15360,
        utilizationPercent: 0
      }
    ]);
  });

  it("parses Windows query session output for reconnect_console", () => {
    const sample = [
      " SESSIONNAME       USERNAME                 ID  STATE   TYPE        DEVICE",
      " services                                    0  Disc",
      ">rdp-tcp#0         gunnc                     2  Active  rdpwd",
      "                   gunnc                     3  Disc"
    ].join("\r\n");
    const rows = parseQuerySessionOutput(sample, "gunnc");
    expect(rows).toEqual([
      { sessionId: 2, sessionName: "rdp-tcp#0", username: "gunnc", state: "Active", isCurrent: true },
      { sessionId: 3, sessionName: "", username: "gunnc", state: "Disc", isCurrent: false }
    ]);
  });
});
