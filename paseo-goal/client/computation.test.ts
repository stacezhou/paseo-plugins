import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { computationSummary, getTaskAttention, isSessionActive } from "../shared/computation.ts";
import { computationTaskSchema, goalInputSchema, goalPatchSchema, goalSchema, liveSessionSchema, trackerSnapshotSchema } from "../shared/contracts.ts";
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
