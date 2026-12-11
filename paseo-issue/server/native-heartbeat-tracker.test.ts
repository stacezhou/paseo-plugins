import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { liveSessionSchema, type NativeHeartbeat } from "../shared/contracts.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import type { FleetBridge } from "./fleet.ts";
import { MemoryGoalStore } from "./store.ts";
import { GoalTrackerEngine } from "./tracker.ts";

describe("native heartbeat waiting and issue recovery", () => {
  it("keeps a successful heartbeat wait active without auto-continuing or charging idle time", async () => {
    let clock = Date.now();
    const now = () => new Date(clock);
    const heartbeat: NativeHeartbeat = {
      id: "heartbeat:build", name: "Check build", startedAt: now().toISOString(),
      lastRunId: "run", lastTurnId: "turn", lastWakeAt: now().toISOString(), lastOutcome: "completed",
    };
    const prompts: string[] = [];
    const fleet = {
      getSelfHost: () => ({ serverId: "self", label: "Self" }),
      getHostLabel: () => "Self",
      setAgentGoalMetadata: async () => {},
      sendPrompt: async (_server: string, _agent: string, prompt: string) => { prompts.push(prompt); },
      dispose: () => {},
    } as unknown as FleetBridge;
    const tracker = new GoalTrackerEngine({ store: new MemoryGoalStore(), fleet, now });
    await tracker.initialize();
    try {
      await tracker.saveGoal({ id: "goal", title: "Build", description: "", status: "in_progress", recoveryMode: "auto_continue" });
      await tracker.bindSession({ goalId: "goal", serverId: "self", agentId: "agent" });
      await tracker.onTurnBefore({ serverId: "self", id: "agent" });
      clock += 1000;
      await tracker.onTurnAfter({
        serverId: "self", id: "agent", nativeHeartbeats: [heartbeat], nativeHeartbeatsObservedAt: now().toISOString(),
      }, "completed");
      let snapshot = tracker.snapshot();
      assert.equal(snapshot.liveSessions["self:agent"].status, "idle");
      assert.equal(snapshot.goals[0].recovery.pendingCheck, null);
      assert.equal(snapshot.goals[0].recovery.attempts, 0);
      assert.equal(prompts.length, 0);
      assert.equal(evaluateGoalRadar(snapshot.goals, snapshot.liveSessions, clock).get("goal")?.ownRunning, 1);
      assert.match(tracker.formatGoalsReport(), /heartbeat:build/);
      clock += 20_000;
      snapshot = tracker.snapshot();
      assert.equal(snapshot.goals[0].activeMs, 1000);
      assert.equal(evaluateGoalRadar(snapshot.goals, snapshot.liveSessions, clock).get("goal")?.liveTurnMs, null);
      // A genuine failure still follows the existing retry policy.
      await tracker.onTurnBefore({ serverId: "self", id: "agent" });
      await tracker.onTurnAfter({ serverId: "self", id: "agent" }, "failed", "API failed");
      assert.equal(prompts.length, 1);
      assert.equal(tracker.snapshot().goals[0].recovery.attempts, 1);
    } finally { await tracker.dispose(); }
  });

  it("updates heartbeats during fleet sync even when a concurrent local hook wins the session status race", async () => {
    const clock = Date.now();
    let release!: (value: unknown) => void;
    let delayed = false;
    const live = liveSessionSchema.parse({ key: "self:agent", serverId: "self", agentId: "agent", status: "idle" });
    const snapshot = () => ({
      selfHost: { serverId: "self", label: "Self" },
      hosts: [{ serverId: "self", label: "Self", self: true, status: "online" }],
      discovered: [], liveSessions: { [live.key]: live },
    });
    const fleet = {
      getSelfHost: () => snapshot().selfHost, getHostLabel: () => "Self",
      setAgentGoalMetadata: async () => {}, dispose: () => {},
      syncAllHosts: async () => delayed ? new Promise((resolve) => { release = resolve; }) : snapshot(),
    } as unknown as FleetBridge;
    const tracker = new GoalTrackerEngine({ store: new MemoryGoalStore(), fleet, now: () => new Date(clock) });
    await tracker.initialize();
    try {
      await tracker.saveGoal({ id: "goal", title: "Build", description: "", status: "in_progress" });
      await tracker.bindSession({ goalId: "goal", serverId: "self", agentId: "agent" });
      await tracker.syncFleet();
      delayed = true;
      const sync = tracker.syncFleet();
      await Promise.resolve();
      await tracker.onTurnBefore({ serverId: "self", id: "agent" });
      live.nativeHeartbeats = [{ id: "heartbeat:build", name: null, startedAt: new Date(clock).toISOString(), lastWakeAt: null, lastRunId: null, lastTurnId: null, lastOutcome: "unknown" }];
      live.nativeHeartbeatsObservedAt = new Date(clock).toISOString();
      release(snapshot());
      await sync;
      const current = tracker.snapshot().liveSessions[live.key];
      assert.equal(current.status, "running");
      assert.equal(current.nativeHeartbeats?.[0].id, "heartbeat:build");
      // The reverse race must retain a hook's newer successful outcome.
      const olderScan = tracker.syncFleet();
      await Promise.resolve();
      const successful: NativeHeartbeat = { ...live.nativeHeartbeats[0], lastWakeAt: new Date(clock).toISOString(),
        lastRunId: "run", lastTurnId: "turn", lastOutcome: "completed" };
      await tracker.onTurnAfter({ serverId: "self", id: "agent", nativeHeartbeats: [successful],
        nativeHeartbeatsObservedAt: new Date(clock + 1).toISOString() }, "completed");
      release(snapshot());
      await olderScan;
      assert.equal(tracker.snapshot().liveSessions[live.key].status, "idle");
      assert.equal(tracker.snapshot().liveSessions[live.key].nativeHeartbeats?.[0].lastOutcome, "completed");
    } finally { await tracker.dispose(); }
  });

  it("keeps non-heartbeat background work (shell/monitor/custom) active without auto-continuing or charging idle time", async () => {
    let clock = Date.now();
    const now = () => new Date(clock);
    const prompts: string[] = [];
    const fleet = {
      getSelfHost: () => ({ serverId: "self", label: "Self" }),
      getHostLabel: () => "Self",
      setAgentGoalMetadata: async () => {},
      sendPrompt: async (_server: string, _agent: string, prompt: string) => { prompts.push(prompt); },
      dispose: () => {},
    } as unknown as FleetBridge;
    const tracker = new GoalTrackerEngine({ store: new MemoryGoalStore(), fleet, now });
    await tracker.initialize();
    try {
      await tracker.saveGoal({ id: "goal", title: "Train", description: "", status: "in_progress", recoveryMode: "auto_continue" });
      await tracker.bindSession({ goalId: "goal", serverId: "self", agentId: "agent" });
      await tracker.onTurnBefore({ serverId: "self", id: "agent" });
      clock += 1000;
      await tracker.onTurnAfter({
        serverId: "self",
        id: "agent",
        backgroundWork: [{ id: "proc-1", kind: "shell", description: "pytest", command: "pytest -q", startedAt: now().toISOString() }],
        backgroundWorkObservedAt: now().toISOString(),
      }, "completed");
      const snapshot = tracker.snapshot();
      assert.equal(snapshot.liveSessions["self:agent"].status, "idle");
      assert.equal(snapshot.goals[0].recovery.pendingCheck, null);
      assert.equal(snapshot.goals[0].recovery.attempts, 0);
      assert.equal(prompts.length, 0);
      assert.equal(evaluateGoalRadar(snapshot.goals, snapshot.liveSessions, clock).get("goal")?.ownRunning, 1);
      assert.match(tracker.formatGoalsReport(), /background proc-1 \(shell\)/);
      clock += 20_000;
      assert.equal(tracker.snapshot().goals[0].activeMs, 1000);
      assert.equal(evaluateGoalRadar(tracker.snapshot().goals, tracker.snapshot().liveSessions, clock).get("goal")?.liveTurnMs, null);
    } finally { await tracker.dispose(); }
  });
});
