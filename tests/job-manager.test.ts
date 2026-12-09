import { describe, it, expect } from "vitest";
import { JobManager } from "../src/agent/job-manager.js";

describe("JobManager", () => {
  it("should start, track, and complete a simple command", async () => {
    const manager = new JobManager();
    const isWin = process.platform === "win32";
    const command = isWin ? "echo hello_nomsod" : "echo 'hello_nomsod'";

    const result = await manager.start({ command });
    expect(result.jobId).toBeDefined();
    expect(result.status).toBe("running");

    // Wait for process to finish
    let status = manager.getStatus(result.jobId);
    for (let i = 0; i < 40; i++) {
      if (status?.status === "completed") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = manager.getStatus(result.jobId);
    }

    expect(status).toBeDefined();
    expect(status?.status).toBe("completed");
    expect(status?.stdoutTail).toContain("hello_nomsod");
    expect(status?.totalStdoutLines).toBeGreaterThan(0);
  });

  it("should list jobs", async () => {
    const manager = new JobManager();
    const isWin = process.platform === "win32";
    const command = isWin ? "echo list_test" : "echo 'list_test'";

    await manager.start({ command });
    await new Promise((resolve) => setTimeout(resolve, 500));

    const jobs = manager.listJobs();
    expect(jobs.length).toBe(1);
    expect(jobs[0].command).toBe(command);
  });

  it("should cancel a running job", async () => {
    const manager = new JobManager();
    const isWin = process.platform === "win32";
    const command = isWin ? "Start-Sleep -Seconds 10" : "sleep 10";

    const result = await manager.start({ command });
    expect(result.status).toBe("running");

    const cancelResult = await manager.cancel(result.jobId);
    expect(cancelResult.status).toBe("cancelled");

    const status = manager.getStatus(result.jobId);
    expect(status?.status).toBe("cancelled");
  });

  it("should execute synchronous command and return output", async () => {
    const manager = new JobManager();
    const isWin = process.platform === "win32";
    const command = isWin ? "echo sync_test_output" : "echo 'sync_test_output'";

    const result = await manager.executeSync({ command });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("sync_test_output");
    expect(result.encoding).toBe("utf-8");

    // Should also be in job list as completed
    const jobs = manager.listJobs();
    expect(jobs.length).toBeGreaterThan(0);
    expect(jobs[0].status).toBe("completed");
  });

  it("should record and retrieve lightweight action status", () => {
    const manager = new JobManager();
    expect(manager.getLastAction()).toBeUndefined();

    manager.recordAction("fs.patch", "SubjectCriteriaEntryNotice.tsx", 25, "completed");
    const last = manager.getLastAction();
    expect(last).toBeDefined();
    expect(last?.action).toBe("fs.patch");
    expect(last?.detail).toBe("SubjectCriteriaEntryNotice.tsx");
    expect(last?.durationMs).toBe(25);
    expect(last?.status).toBe("completed");
  });

  it("should send UTF-8 input to stdin of a running async job and close stdin on EOF", async () => {
    const manager = new JobManager();
    const command = `node -e "process.stdin.setEncoding('utf8'); let s=''; process.stdin.on('data', d => { s += d; }); process.stdin.on('end', () => { console.log('GOT:' + s.trim().replace(/\\r?\\n/g, '|')); });"`;

    const started = await manager.start({ command, timeoutMs: 15_000 });
    expect(started.status).toBe("running");

    const r1 = await manager.sendInput(started.jobId, "hello_line_1");
    expect(r1.ok).toBe(true);
    expect(r1.bytesWritten).toBe(Buffer.byteLength("hello_line_1\n", "utf8"));
    expect(r1.stdinClosed).toBe(false);

    const r2 = await manager.sendInput(started.jobId, "สวัสดี_line_2", {
      appendNewline: true,
      closeStdin: true
    });
    expect(r2.ok).toBe(true);
    expect(r2.stdinClosed).toBe(true);

    let status = manager.getStatus(started.jobId);
    for (let i = 0; i < 60; i++) {
      if (status?.status === "completed" || status?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = manager.getStatus(started.jobId);
    }

    expect(status?.status).toBe("completed");
    expect(status?.stdoutTail).toContain("GOT:hello_line_1|สวัสดี_line_2");

    // Sending input to a completed or missing job should fail cleanly
    await expect(manager.sendInput(started.jobId, "late")).rejects.toThrow(/not running/i);
    await expect(manager.sendInput("job_nonexistent", "x")).rejects.toThrow(/not found/i);
  });

  it("should close stdin immediately in executeSync so stdin-reading commands do not hang", async () => {
    const manager = new JobManager();
    const command = `node -e "process.stdin.resume(); process.stdin.on('end', () => console.log('SYNC_EOF_OK'));"`;

    const result = await manager.executeSync({ command, timeoutMs: 10_000 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("SYNC_EOF_OK");
  });

  it("supports appendNewline=false, pure EOF closeStdin, and rejects oversized input", async () => {
    const manager = new JobManager();
    const command = `node -e "process.stdin.setEncoding('utf8'); let s=''; process.stdin.on('data', d => { s += d; }); process.stdin.on('end', () => { console.log('RAW:' + s); });"`;

    const started = await manager.start({ command, timeoutMs: 15_000 });
    await expect(manager.sendInput(started.jobId, "x".repeat(70_000))).rejects.toThrow(/maximum length/i);

    const w1 = await manager.sendInput(started.jobId, "AB", { appendNewline: false });
    expect(w1.bytesWritten).toBe(2);
    const w2 = await manager.sendInput(started.jobId, "CD", { appendNewline: false });
    expect(w2.bytesWritten).toBe(2);
    const eof = await manager.sendInput(started.jobId, "", { appendNewline: false, closeStdin: true });
    expect(eof.bytesWritten).toBe(0);
    expect(eof.stdinClosed).toBe(true);

    let status = manager.getStatus(started.jobId);
    for (let i = 0; i < 60; i++) {
      if (status?.status === "completed" || status?.status === "failed") break;
      await new Promise((resolve) => setTimeout(resolve, 100));
      status = manager.getStatus(started.jobId);
    }

    expect(status?.status).toBe("completed");
    expect(status?.stdoutTail).toContain("RAW:ABCD");
  });

  it("retains up to 1000 lines, decodes split multi-byte UTF-8 chunks cleanly, and wakes waitForStatus early on completion", async () => {
    const manager = new JobManager();
    const linesCmd = `node -e "for (let i = 1; i <= 300; i++) console.log('LINE_' + i);"`;
    const started = await manager.start({ command: linesCmd, timeoutMs: 15_000 });

    const t0 = Date.now();
    const status = await manager.waitForStatus(started.jobId, undefined, 10_000);
    const elapsed = Date.now() - t0;

    expect(status?.status).toBe("completed");
    expect(elapsed).toBeLessThan(8_000);
    expect(status?.totalStdoutLines).toBe(300);
    expect(status?.stdoutTail).toContain("LINE_1");
    expect(status?.stdoutTail).toContain("LINE_300");

    // Split a 3-byte Thai UTF-8 character ("ก" = E0 B8 81) across separate stdout writes
    const splitUtf8Cmd = `node -e "const b = Buffer.from('สวัสดีครับ', 'utf8'); process.stdout.write(b.subarray(0, 4)); setTimeout(() => { process.stdout.write(b.subarray(4)); }, 30);"`;
    const thaiJob = await manager.start({ command: splitUtf8Cmd, timeoutMs: 15_000 });
    const thaiStatus = await manager.waitForStatus(thaiJob.jobId, undefined, 10_000);

    expect(thaiStatus?.status).toBe("completed");
    expect(thaiStatus?.stdoutTail).toContain("สวัสดีครับ");
    expect(thaiStatus?.stdoutTail).not.toContain("\uFFFD");
  });
});
