import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { computationTaskSchema } from "../shared/contracts.ts";
import { createPollingTask, observeComputation } from "./computation-monitor.ts";

const base = Math.floor(Date.now() / 1000) * 1000;
const iso = (ms: number) => new Date(ms).toISOString();

function task(progressPath: string) {
  return computationTaskSchema.parse({
    id: "batch", title: "Batch", serverId: "local", agentId: "agent", progressPath,
    pid: null, staleAfterMs: 30_000, status: "running", progress: 10, message: "previous",
    createdAt: iso(base), updatedAt: iso(base), lastHeartbeatAt: null,
    attentionAt: null, handledAt: null, acknowledgedAt: null,
  });
}

describe("computation file observations", () => {
  it("keeps local polling independent when fleet IO remains pending, and prevents overlapping rounds", async () => {
    let finishSync: (() => void) | undefined;
    let syncs = 0;
    let polls = 0;
    const errors: unknown[] = [];
    const sync = createPollingTask(async () => {
      syncs++;
      await new Promise<void>((resolve) => { finishSync = resolve; });
    }, (error) => errors.push(error));
    const poll = createPollingTask(async () => { polls++; }, (error) => errors.push(error));
    sync(); poll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    sync(); poll();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(syncs, 1);
    assert.equal(polls, 2);
    assert.deepEqual(errors, []);
    finishSync?.();
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  it("reads percentages and heartbeat mtimes and gives explicit completion precedence over PID exit", async () => {
    const dir = await mkdtemp(join(tmpdir(), "goal-report-"));
    try {
      const path = join(dir, "progress.json");
      await writeFile(path, JSON.stringify({ status: "running", progress: 42, message: "42/100" }));
      await utimes(path, base / 1000, base / 1000);
      const initial = task(path);
      const observation = await observeComputation(initial, base + 1000);
      assert.deepEqual(observation, {
        status: "running",
        stalledReason: null,
        progress: 42,
        message: "42/100",
        lastHeartbeatAt: iso(base),
        lastProgressAt: iso(base),
        startedAt: null,
        estimatedCompletionAt: null,
      });
      await writeFile(path, JSON.stringify({ status: "completed", progress: 100, message: "ready" }));
      await utimes(path, base / 1000, base / 1000);
      const completed = await observeComputation({ ...initial, pid: 999999 }, base + 1000, () => false);
      assert.equal(completed.status, "completed");
      assert.equal(completed.progress, 100);
      await writeFile(path, JSON.stringify({ status: "running", progress: 0 }));
      assert.equal((await observeComputation({ ...initial, ...completed }, base + 5000)).status, "completed");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("retains progress across missing/malformed files, reports stale heartbeats, and detects optional PID disappearance", async () => {
    const dir = await mkdtemp(join(tmpdir(), "goal-report-"));
    try {
      const path = join(dir, "progress.json");
      const initial = task(path);
      assert.equal((await observeComputation(initial, base + 1000)).status, "running");
      const missing = await observeComputation(initial, base + 30_000);
      assert.equal(missing.status, "stalled");
      assert.equal(missing.progress, 10);
      await writeFile(path, "{half-written");
      const malformed = await observeComputation({ ...initial, lastHeartbeatAt: iso(base) }, base + 31_000);
      assert.equal(malformed.status, "stalled");
      assert.equal(malformed.lastHeartbeatAt, iso(base));
      assert.equal(malformed.progress, 10);
      await writeFile(path, JSON.stringify({ status: "running", progress: 40 }));
      await utimes(path, base / 1000, base / 1000);
      assert.equal((await observeComputation(initial, base + 31_000)).status, "stalled");
      const exited = await observeComputation({ ...initial, pid: 999999 }, base + 1000, () => false);
      assert.equal(exited.status, "stalled");
      assert.match(exited.message, /未报告完成/);
      await writeFile(path, JSON.stringify({ status: "completed", progress: 100 }));
      await utimes(path, base / 1000, base / 1000);
      assert.equal((await observeComputation({ ...initial, ...exited, pid: 999999 }, base + 2000, () => false)).status, "completed");
      await writeFile(path, JSON.stringify({ status: "running", progress: 40 }));
      await utimes(path, (base + 32_000) / 1000, (base + 32_000) / 1000);
      assert.equal((await observeComputation({ ...initial, ...missing }, base + 32_000)).status, "running");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("rejects symlinks, non-files, oversized reports, invalid percentages and future heartbeats without accepting their mtimes", async () => {
    const dir = await mkdtemp(join(tmpdir(), "goal-report-"));
    try {
      const report = join(dir, "report.json");
      const link = join(dir, "link.json");
      await writeFile(report, JSON.stringify({ status: "running", progress: 42 }));
      await symlink(report, link);
      await mkdir(join(dir, "directory"));
      for (const path of [link, join(dir, "directory")]) {
        const observation = await observeComputation(task(path), base + 31_000);
        assert.equal(observation.status, "stalled");
        assert.equal(observation.lastHeartbeatAt, null);
      }
      for (const content of [" ".repeat(65 * 1024), JSON.stringify({ status: "running", progress: 101 })]) {
        await writeFile(report, content);
        assert.equal((await observeComputation(task(report), base + 31_000)).lastHeartbeatAt, null);
      }
      await writeFile(report, JSON.stringify({ status: "running", progress: 42 }));
      await utimes(report, (base + 60_000) / 1000, (base + 60_000) / 1000);
      assert.equal((await observeComputation(task(report), base + 31_000)).status, "stalled");
    } finally { await rm(dir, { recursive: true, force: true }); }
  });

  it("rejects stale terminal files and wrong run ids while allowing identified terminal reports written before registration", async () => {
    const dir = await mkdtemp(join(tmpdir(), "goal-report-"));
    try {
      const path = join(dir, "report.json");
      const initial = task(path);
      await writeFile(path, JSON.stringify({ status: "completed", progress: 100 }));
      await utimes(path, (base - 1000) / 1000, (base - 1000) / 1000);
      const old = await observeComputation(initial, base + 1000);
      assert.equal(old.status, "running"); assert.equal(old.progress, 10);
      for (const status of ["running", "completed"]) {
        await writeFile(path, JSON.stringify({ taskId: "another-run", status, progress: 99 }));
        await utimes(path, base / 1000, base / 1000);
        const mismatched = await observeComputation(initial, base + 1000);
        assert.equal(mismatched.progress, 10);
        assert.equal(mismatched.lastHeartbeatAt, null);
      }
      await writeFile(path, JSON.stringify({ taskId: "batch", status: "completed", progress: 100 }));
      await utimes(path, (base - 1000) / 1000, (base - 1000) / 1000);
      assert.equal((await observeComputation(initial, base + 1000)).status, "completed");
      await writeFile(path, JSON.stringify({ taskId: "batch", status: "running", progress: 25 }));
      await utimes(path, base / 1000, base / 1000);
      assert.equal((await observeComputation({ ...initial, ...old }, base + 2000)).progress, 25);
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
});
