import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computationSummary, getComputationTiming, getTaskAttention, isSessionActive } from "../shared/computation.ts";
import { computationReportSchema, computationTaskSchema, goalInputSchema, goalPatchSchema, goalSchema, liveSessionSchema, trackerSnapshotSchema } from "../shared/contracts.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import { goalKey, scopeSnapshot } from "./fleet-store.ts";

const now = "2026-12-07T08:00:00.000Z";
const task = (patch: Record<string, unknown> = {}) => computationTaskSchema.parse({
  id: "compute", serverId: "local", agentId: "agent", title: "Import data",
  progressPath: "/tmp/progress.json", pid: null, staleAfterMs: 600_000,
  status: "running", progress: 42, message: "420/1000 rows",
  createdAt: now, updatedAt: now, lastHeartbeatAt: now,
  attentionAt: null, handledAt: null, acknowledgedAt: null, ...patch,
});
const goal = () => goalSchema.parse({
  id: "goal", title: "Import", status: "in_progress", progress: 10,
  createdAt: now, updatedAt: now, activeMs: 100,
  sessions: [{ serverId: "local", agentId: "agent", boundAt: now }], tasks: [task()],
});
const session = () => liveSessionSchema.parse({ key: "local:agent", serverId: "local", agentId: "agent", status: "idle", computationActive: true });

describe("computation progress in goal views", () => {
  it("uses reported start time, falls back to registration, and accepts only zoned report timestamps", () => {
    const nowMs = Date.parse(now) + 60_000;
    assert.deepEqual(getComputationTiming(task(), nowMs), {
      startedAtMs: Date.parse(now), startIsRegistration: true, elapsedMs: 60_000, estimatedCompletionAtMs: Date.parse(now) + 60_000 / 0.42, estimateIsExtrapolated: true,
    });
    const startedAt = "2026-12-07T15:50:00+08:00";
    const estimatedCompletionAt = "2026-12-07T08:10:00Z";
    assert.deepEqual(getComputationTiming(task({ startedAt, estimatedCompletionAt }), nowMs), {
      startedAtMs: Date.parse(startedAt), startIsRegistration: false,
      elapsedMs: 11 * 60_000, estimatedCompletionAtMs: Date.parse(estimatedCompletionAt), estimateIsExtrapolated: false,
    });
    assert.equal(computationReportSchema.parse({ status: "running", startedAt, estimatedCompletionAt }).startedAt, startedAt);
    for (const value of ["tomorrow", "2026-12-07", "2026-12-07T08:00:00", "2026-02-30T08:00:00Z"]) {
      for (const field of ["startedAt", "estimatedCompletionAt"]) {
        assert.equal(computationReportSchema.safeParse({ status: "running", [field]: value }).success, false);
      }
    }
  });

  it("estimates completion from elapsed time and progress with safe boundary handling", () => {
    const startMs = Date.parse(now);
    const nowMs = startMs + 600_000;
    const timing = getComputationTiming(task({ progress: 25 }), nowMs);
    assert.equal(timing.estimatedCompletionAtMs, startMs + 2_400_000);
    assert.equal(timing.estimateIsExtrapolated, true);
    assert.equal(getComputationTiming(task({ progress: 50 }), nowMs).estimatedCompletionAtMs, startMs + 1_200_000);
    assert.equal(getComputationTiming(task({ progress: 100 }), nowMs).estimatedCompletionAtMs, nowMs);
    for (const progress of [0, null, Number.MIN_VALUE]) {
      assert.equal(getComputationTiming(task({ progress }), nowMs).estimatedCompletionAtMs, null);
    }
    assert.equal(getComputationTiming(task(), startMs).estimatedCompletionAtMs, null);
    assert.equal(getComputationTiming(task(), startMs - 1).estimatedCompletionAtMs, null);
    assert.equal(getComputationTiming(task({ createdAt: "bad" }), nowMs).estimatedCompletionAtMs, null);
    assert.equal(getComputationTiming(task({ status: "stalled" }), nowMs).estimateIsExtrapolated, false);
    const reportedStart = new Date(startMs - 600_000).toISOString();
    assert.equal(getComputationTiming(task({ startedAt: reportedStart, progress: 50 }), nowMs).estimatedCompletionAtMs, startMs + 1_800_000);
  });

  it("keeps wall time advancing through stalls and freezes it at terminal events despite later edits", () => {
    const end = "2026-12-07T08:02:00Z";
    const nowMs = Date.parse(now) + 600_000;
    const stalled = task({ status: "stalled", attentionAt: end, estimatedCompletionAt: end });
    assert.equal(getComputationTiming(stalled, nowMs).elapsedMs, 600_000);
    assert.equal(getComputationTiming(stalled, nowMs).estimatedCompletionAtMs, null);
    for (const status of ["completed", "failed", "canceled"]) {
      const ended = task({ status, attentionAt: end, updatedAt: new Date(nowMs).toISOString(), estimatedCompletionAt: end });
      assert.equal(getComputationTiming(ended, nowMs).elapsedMs, 120_000);
      assert.equal(getComputationTiming(ended, nowMs + 600_000).elapsedMs, 120_000);
      assert.equal(getComputationTiming(ended, nowMs).estimatedCompletionAtMs, null);
    }
  });

  it("handles old terminal tasks and invalid persisted dates without invalid durations", () => {
    const nowMs = Date.parse(now) + 60_000;
    assert.equal(getComputationTiming(task({ status: "completed", lastHeartbeatAt: null }), nowMs).elapsedMs, 0);
    assert.equal(getComputationTiming(task({ startedAt: "bad", estimatedCompletionAt: "bad" }), nowMs).startedAtMs, Date.parse(now));
    assert.equal(getComputationTiming(task({ createdAt: "bad" }), nowMs).elapsedMs, null);
    assert.equal(getComputationTiming(task(), Date.parse(now) - 60_000).elapsedMs, 0);
  });

  it("defaults old goals safely and keeps user nudge consent outside Agent goal_save", () => {
    const old = goalSchema.parse({ id: "old", title: "Old", createdAt: now, updatedAt: now });
    assert.deepEqual(old.tasks, []);
    assert.equal(old.taskAutoNudge, false);
    assert.equal("taskAutoNudge" in goalInputSchema.parse({ title: "Agent", taskAutoNudge: true }), false);
    assert.equal(goalPatchSchema.parse({ id: "goal", taskAutoNudge: true }).taskAutoNudge, true);
    assert.equal(goalPatchSchema.parse({ id: "goal", removeTaskId: "compute" }).removeTaskId, "compute");
    assert.equal(goalPatchSchema.parse({ id: "goal", dismissTaskId: "compute" }).dismissTaskId, "compute");
  });

  it("counts background computation as momentum without changing goal progress or Agent turn duration", () => {
    const child = goal();
    child.parentId = "parent";
    const parent = goalSchema.parse({ id: "parent", title: "Parent", createdAt: now, updatedAt: now });
    const live = session();
    const radar = evaluateGoalRadar([parent, child], { [live.key]: live }, Date.parse(now));
    assert.equal(live.status, "idle");
    assert.equal(isSessionActive(live), true);
    assert.equal(radar.get("goal")?.ownRunning, 1);
    assert.equal(radar.get("parent")?.subtreeRunning, 1);
    assert.equal(radar.get("goal")?.progress, 10);
    assert.equal(radar.get("goal")?.ownActiveMs, 100);
    assert.equal(radar.get("goal")?.liveTurnMs, null);
    assert.equal(isSessionActive({ ...live, hostOnline: false }), false);
  });

  it("retains task attention after delivery until Agent acknowledges it", () => {
    const g = goal();
    g.tasks = [task({ status: "completed", progress: 100, attentionAt: now, handledAt: now })];
    const live = { ...session(), computationActive: false };
    const health = () => evaluateGoalRadar([g], { [live.key]: live }, Date.parse(now)).get(g.id)!;
    assert.equal(health().decision?.kind, "session_stopped");
    assert.equal(health().decision?.tag, "计算完成");
    assert.equal(health().progress, 10);
    g.tasks[0].acknowledgedAt = now;
    assert.equal(health().decision, null);
    g.tasks[0].acknowledgedAt = null;
    g.sessions = [];
    assert.equal(health().decision, null, "unbound task must not invite session actions");
    assert.equal(getTaskAttention(g), undefined, "sidebar and radar agree about unbound tasks");
  });

  it("prioritizes computation failures over earlier completions", () => {
    const g = goal();
    g.tasks = [task({ status: "completed", attentionAt: now }), task({ id: "failure", status: "failed", attentionAt: now })];
    const radar = evaluateGoalRadar([g], {}, Date.parse(now));
    assert.equal(getTaskAttention(g)?.id, "failure");
    assert.equal(radar.get(g.id)?.decision?.severity, "high");
    assert.equal(radar.get(g.id)?.decision?.taskId, "failure");
    assert.equal(g.tasks[0].id, "compute", "selection does not reorder stored tasks");
  });

  it("normalizes computation owners with local session keys on another host", () => {
    const g = goal();
    g.tasks[0] = task({ status: "failed", attentionAt: now });
    const raw = trackerSnapshotSchema.parse({ goals: [g], liveSessions: { "local:agent": session() } });
    const scoped = scopeSnapshot("gpu-host", raw);
    assert.equal(scoped.goals[0].tasks[0].serverId, "gpu-host");
    assert.equal(scoped.liveSessions["gpu-host:agent"].computationActive, true);
    const health = evaluateGoalRadar(scoped.goals, scoped.liveSessions, Date.parse(now));
    assert.equal(health.get(goalKey("gpu-host", "goal"))?.decision?.serverId, "gpu-host");
    assert.equal(raw.goals[0].tasks[0].serverId, "local");
  });

  it("keeps percentages scoped to each task and supports unknown progress", () => {
    assert.equal(computationSummary([]), "");
    assert.equal(computationSummary([task()]), "计算中 42%");
    assert.equal(computationSummary([task({ progress: null })]), "计算中");
    assert.equal(computationSummary([task(), task({ id: "other", progress: 80 })]), "计算中 42% · 2项");
    assert.equal(computationSummary([task({ status: "failed", progress: null, attentionAt: now })]), "计算失败");
  });
});
