import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isSessionActive } from "../shared/computation.ts";
import { goalSchema, liveSessionSchema } from "../shared/contracts.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import { classifyAgentNode, evaluateGoalInterruption } from "../shared/interruption.ts";
import { getGoalOpenAttentions, pickPrimarySessions } from "./linear-view-model.ts";

const now = new Date().toISOString();
const nowMs = Date.parse(now);
const heartbeat = {
  id: "heartbeat:check-build", name: "检查构建", startedAt: now,
  lastWakeAt: now, lastRunId: "run-1", lastTurnId: "turn-1", lastOutcome: "completed",
};
const session = (patch: Record<string, unknown> = {}) => liveSessionSchema.parse({
  key: "local:agent", serverId: "local", agentId: "agent", status: "idle",
  nativeHeartbeats: [heartbeat], nativeHeartbeatsObservedAt: now, ...patch,
});
const goal = () => goalSchema.parse({
  id: "goal", title: "Build", status: "in_progress", progress: 20, activeMs: 100,
  createdAt: now, updatedAt: now,
  sessions: [{ serverId: "local", agentId: "agent", boundAt: now }],
});

describe("native heartbeat session activity", () => {
  it("counts a live successful heartbeat as momentum across radar, execution trees and session views", () => {
    const live = session();
    const g = goal();
    const sessions = { [live.key]: live };
    assert.equal(isSessionActive(live), true);
    assert.equal(classifyAgentNode(g, g.sessions[0], live, nowMs).status, "active");
    assert.equal(evaluateGoalInterruption(g, sessions, nowMs).hasActiveTree, true);
    assert.equal(pickPrimarySessions(g, sessions)[0].status, "running");
    assert.deepEqual(getGoalOpenAttentions(g, sessions, evaluateGoalRadar([g], sessions, nowMs)), []);
    const health = evaluateGoalRadar([g], sessions, nowMs).get(g.id)!;
    assert.equal(health.ownRunning, 1);
    assert.equal(health.progress, 20);
    assert.equal(health.ownActiveMs, 100);
    assert.equal(health.liveTurnMs, null);
    assert.equal(live.status, "idle");
  });

  it("requires current inventory and successful wake evidence, and never masks blocked sessions", () => {
    for (const patch of [
      { nativeHeartbeats: [] },
      { nativeHeartbeats: [{ ...heartbeat, lastWakeAt: null }] },
      ...["unknown", "running", "failed", "canceled"].map((lastOutcome) => ({ nativeHeartbeats: [{ ...heartbeat, lastOutcome }] })),
      { nativeHeartbeatsObservedAt: null },
      { nativeHeartbeatsObservedAt: new Date(nowMs - 60_001).toISOString() },
      { hostOnline: false }, { status: "closed" }, { status: "error" },
      { attentionReason: "permission" }, { pendingPermissionId: "permission" },
      { attentionReason: "error" },
    ]) assert.equal(isSessionActive(session(patch)), false, JSON.stringify(patch));
  });

  it("does not hide a failed computation behind scheduled heartbeat activity", () => {
    const live = session();
    const g = goal();
    g.tasks.push({
      id: "compute", title: "Build", serverId: "local", agentId: "agent", progressPath: "/tmp/build.json",
      pid: null, staleAfterMs: 600_000, progressStaleAfterMs: null, status: "failed", stalledReason: null,
      progress: 20, message: "build failed", createdAt: now, updatedAt: now, startedAt: null,
      estimatedCompletionAt: null, lastHeartbeatAt: now, lastProgressAt: now, attentionAt: now,
      handledAt: null, acknowledgedAt: null, lastAgentTurnAt: null, observedByRemote: false,
    });
    const evaluation = evaluateGoalInterruption(g, { [live.key]: live }, nowMs);
    assert.equal(evaluation.partialFindings[0]?.kind, "computation_fault");
  });

  it("counts active non-heartbeat background work as momentum and enforces TTL and blocking guards", () => {
    const bgSession = (patch: Record<string, unknown> = {}) => liveSessionSchema.parse({
      key: "local:agent", serverId: "local", agentId: "agent", status: "idle",
      backgroundWork: [{ id: "proc-1", kind: "shell", description: "npm test", startedAt: now }],
      backgroundWorkObservedAt: now,
      ...patch,
    });
    const live = bgSession();
    const g = goal();
    const sessions = { [live.key]: live };
    assert.equal(isSessionActive(live, nowMs), true);
    assert.equal(classifyAgentNode(g, g.sessions[0], live, nowMs).status, "active");
    assert.equal(evaluateGoalInterruption(g, sessions, nowMs).hasActiveTree, true);
    assert.equal(pickPrimarySessions(g, sessions)[0].status, "running");

    for (const patch of [
      { backgroundWork: [] },
      { backgroundWork: [{ id: "heartbeat:hb", kind: "heartbeat", description: "hb", startedAt: now }] },
      { backgroundWorkObservedAt: null },
      { backgroundWorkObservedAt: new Date(nowMs - 60_001).toISOString() },
      { hostOnline: false },
      { status: "closed" },
      { status: "error" },
      { attentionReason: "permission" },
      { pendingPermissionId: "perm-1" },
      { attentionReason: "error" },
    ]) {
      assert.equal(isSessionActive(bgSession(patch), nowMs), false, JSON.stringify(patch));
    }
  });
});
