import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { computationRegistrationSchema, liveSessionSchema, type ComputationTask } from "../shared/contracts.ts";
import type { FleetBridge } from "./fleet.ts";
import { MemoryGoalStore } from "./store.ts";
import { GoalTrackerEngine, type GoalNotifier } from "./tracker.ts";
import { createGoalNotifier } from "./notifications.ts";

async function fixture(options: { autoNudge?: boolean; notifierFails?: boolean; inboxOnly?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "goal-computation-"));
  let clock = Math.floor(Date.now() / 1000) * 1000;
  let notificationFailure = options.notifierFails ?? false;
  let notificationRateLimited = false;
  let promptFailure = false;
  const prompts: string[] = [];
  const notifications: Parameters<GoalNotifier["send"]>[0][] = [];
  const store = new MemoryGoalStore();
  let syncLive = liveSessionSchema.parse({ key: "self:agent", serverId: "self", agentId: "agent", status: "idle" });
  const fleet = {
    getSelfHost: () => ({ serverId: "self", label: "Self" }),
    getHostLabel: () => "Self",
    sendPrompt: async (_serverId: string, _agentId: string, text: string) => {
      if (promptFailure) throw new Error("prompt transport failed");
      prompts.push(text);
    },
    setAgentGoalMetadata: async () => {},
    syncAllHosts: async () => ({
      selfHost: { serverId: "self", label: "Self" },
      hosts: [{ serverId: "self", label: "Self", self: true, status: "online" }],
      discovered: [], liveSessions: { [syncLive.key]: syncLive },
    }),
    dispose: () => {},
  } as unknown as FleetBridge;
  const notifier: GoalNotifier = { send: async (input) => {
    if (notificationFailure) throw new Error("notification transport failed");
    if (notificationRateLimited) return { status: "rate_limited" };
    notifications.push(input);
    return { status: "sent", notificationId: "test" };
  } };
  const effectiveNotifier = options.inboxOnly
    ? createGoalNotifier(notifier, { read: async () => ({ status: "ready", revision: "r1", values: { systemNotifications: false } }) })
    : notifier;
  const tracker = new GoalTrackerEngine({ store, fleet, notifier: effectiveNotifier, now: () => new Date(clock), computationGraceMs: 60_000 });
  await tracker.initialize();
  await tracker.saveGoal({ id: "goal", title: "Process records", description: "", status: "in_progress", recoveryMode: "auto_continue" });
  await tracker.bindSession({ goalId: "goal", serverId: "self", agentId: "agent" });
  await tracker.onTurnBefore({ serverId: "self", id: "agent" });
  if (options.autoNudge) await tracker.patchGoal({ id: "goal", taskAutoNudge: true });
  const path = (id = "batch") => join(dir, `${id}.json`);
  const report = async (status: "running" | "stalled" | "completed" | "failed" | "canceled", progress: number | null, id = "batch") => {
    await writeFile(path(id), JSON.stringify({ status, progress, message: `${id} ${status}` }));
    await utimes(path(id), clock / 1000, clock / 1000);
  };
  const register = async (id = "batch", extra: Record<string, unknown> = {}) => tracker.registerComputation(computationRegistrationSchema.parse({ goalId: "goal", id, title: id, progressPath: path(id), staleAfterMs: 120_000, ...extra }), "agent");
  const task = (id = "batch"): ComputationTask => tracker.snapshot().goals[0].tasks.find((item) => item.id === id)!;
  return {
    tracker, store, fleet, notifier, prompts, notifications, path, report, register, task,
    advance: (ms: number) => { clock += ms; },
    failNotifier: (value: boolean) => { notificationFailure = value; },
    rateLimitNotifier: (value: boolean) => { notificationRateLimited = value; },
    failPrompt: (value: boolean) => { promptFailure = value; },
    setLive: (patch: Partial<typeof syncLive>) => { syncLive = { ...syncLive, ...patch }; },
    now: () => new Date(clock),
    idle: () => tracker.onTurnAfter({ serverId: "self", id: "agent" }, "completed"),
    close: async () => { await tracker.dispose(); await rm(dir, { recursive: true, force: true }); },
  };
}

describe("background computation tracker", () => {
  for (const autoNudge of [false, true]) {
    it(`keeps computation attention with Inbox-only reminders (auto-nudge: ${autoNudge})`, async () => {
      const f = await fixture({ inboxOnly: true, autoNudge });
      try {
        await f.report("running", 10);
        await f.register();
        await f.idle();
        f.advance(1000);
        await f.report("failed", 20);
        await f.tracker.pollComputations();
        f.advance(61_000);
        await f.tracker.pollComputations();
        assert.equal(f.notifications.length, 0);
        assert.ok(f.task().attentionAt);
        assert.ok(f.task().handledAt, "intentionally muted reminders must not retry every poll");
        assert.equal(f.task().acknowledgedAt, null, "Inbox attention remains unacknowledged");
        assert.equal(f.prompts.length, autoNudge ? 1 : 0);
        assert.equal(f.tracker.snapshot().error, null);
      } finally {
        await f.close();
      }
    });
  }

  it("persists observer timing, preserves omitted values, and allows explicit estimate clearing", async () => {
    const f = await fixture();
    try {
      const startedAt = new Date(f.now().getTime() - 600_000).toISOString();
      const estimatedCompletionAt = new Date(f.now().getTime() + 600_000).toISOString();
      const reportTiming = async (timing: Record<string, unknown>) => {
        await writeFile(f.path(), JSON.stringify({ taskId: "batch", status: "running", progress: 50, ...timing }));
        await utimes(f.path(), f.now().getTime() / 1000, f.now().getTime() / 1000);
      };
      await reportTiming({ startedAt, estimatedCompletionAt });
      await f.register();
      assert.equal(f.task().startedAt, startedAt);
      assert.equal(f.task().estimatedCompletionAt, estimatedCompletionAt);
      assert.notEqual(f.task().createdAt, startedAt, "registration time remains separate from actual job start");
      f.advance(1000); await f.report("running", 60); await f.tracker.pollComputations();
      assert.equal(f.task().startedAt, startedAt);
      assert.equal(f.task().estimatedCompletionAt, estimatedCompletionAt);
      await reportTiming({ estimatedCompletionAt: null }); await f.tracker.pollComputations();
      assert.equal(f.task().estimatedCompletionAt, null);
      const reopened = new GoalTrackerEngine({ store: f.store, fleet: f.fleet, now: f.now });
      await reopened.initialize();
      assert.equal(reopened.snapshot().goals[0].tasks[0].startedAt, startedAt);
      assert.equal(reopened.snapshot().goals[0].tasks[0].estimatedCompletionAt, null);
      await reopened.dispose();
      const lastHeartbeatAt = f.task().lastHeartbeatAt;
      f.advance(1000);
      await reportTiming({ startedAt: "invalid" }); await f.tracker.pollComputations();
      assert.equal(f.task().startedAt, startedAt);
      assert.equal(f.task().lastHeartbeatAt, lastHeartbeatAt);
      f.advance(1000);
      await reportTiming({ startedAt: new Date(f.now().getTime() + 60_000).toISOString() });
      await f.tracker.pollComputations();
      assert.equal(f.task().startedAt, startedAt);
      assert.equal(f.task().lastHeartbeatAt, lastHeartbeatAt);
    } finally { await f.close(); }
  });

  it("preserves computation state and user consent independently of key results and precise deadlines", async () => {
    const f = await fixture();
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      const originalTask = f.task();
      const deadline = "2026-12-09T18:30:00+08:00";
      await f.tracker.patchGoal({ id: "goal", dueAt: deadline, keyResults: [
        { id: "quality", title: "Verified quality", kind: "metric", currentValue: 1, targetValue: 2 },
      ] });
      assert.deepEqual(f.task(), originalTask);
      await f.tracker.patchGoal({ id: "goal", taskAutoNudge: true });
      f.advance(1000); await f.report("completed", 100); await f.tracker.pollComputations();
      const goal = f.tracker.snapshot().goals[0];
      assert.equal(goal.status, "in_progress");
      assert.equal(goal.progress, null);
      assert.equal(goal.keyResults[0].completed, false);
      assert.equal(goal.dueAt, deadline);
      assert.equal(goal.taskAutoNudge, true);
      assert.match(f.tracker.formatGoalsReport(), /KR Verified quality/);
      assert.match(f.tracker.formatGoalsReport(), /computation batch.*completed/);
      await f.tracker.patchGoal({ id: "goal", keyResults: [{ ...goal.keyResults[0], currentValue: 2 }] });
      assert.equal(f.tracker.snapshot().goals[0].keyResults[0].completed, true);
      assert.equal(f.task().status, "completed");
      assert.equal(f.tracker.snapshot().goals[0].taskAutoNudge, true);
      const reopened = new GoalTrackerEngine({ store: f.store, fleet: f.fleet, now: f.now });
      await reopened.initialize();
      assert.deepEqual(reopened.snapshot().goals, f.tracker.snapshot().goals);
      await reopened.dispose();
    } finally { await f.close(); }
  });

  it("accepts explicit external progress anomalies, deduplicates repeated reports, and clears them on recovery", async () => {
    const f = await fixture();
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(1000); await f.report("stalled", 10); await f.tracker.pollComputations();
      const attentionAt = f.task().attentionAt;
      assert.equal(attentionAt, f.now().toISOString());
      assert.equal(f.tracker.snapshot().liveSessions["self:agent"].computationActive, false);
      f.advance(1000); await f.report("stalled", 10); await f.tracker.pollComputations();
      assert.equal(f.task().attentionAt, attentionAt);
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.notifications.length, 1);
      f.advance(1000); await f.report("running", 30); await f.tracker.pollComputations();
      assert.equal(f.task().attentionAt, null);
      assert.equal(f.tracker.snapshot().liveSessions["self:agent"].computationActive, true);
    } finally { await f.close(); }
  });

  it("recognizes Agent reactivation after an explicit progress anomaly before the next observation", async () => {
    const f = await fixture({ autoNudge: true });
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(1000); await f.report("stalled", 10);
      await writeFile(f.path(), JSON.stringify({ status: "stalled", progress: 10, message: "进程 123 的进度停止变化" }));
      await utimes(f.path(), f.now().getTime() / 1000, f.now().getTime() / 1000);
      f.advance(1000); await f.tracker.onTurnBefore({ serverId: "self", id: "agent" });
      f.advance(1000); await f.idle(); await f.tracker.pollComputations();
      assert.ok(f.task().acknowledgedAt);
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.prompts.length, 0);
      assert.equal(f.notifications.length, 0);
    } finally { await f.close(); }
  });
  it("shows computation momentum while preserving raw idle state, goal progress and unfinished recovery budget", async () => {
    const f = await fixture();
    try {
      await f.report("running", 24);
      await f.register();
      await f.idle();
      const snapshot = f.tracker.snapshot();
      assert.equal(snapshot.liveSessions["self:agent"].status, "idle");
      assert.equal(snapshot.liveSessions["self:agent"].computationActive, true);
      assert.equal(snapshot.goals[0].progress, null);
      assert.equal(snapshot.goals[0].recovery.pendingCheck, null);
      assert.equal(snapshot.goals[0].recovery.attempts, 0);
      assert.equal(f.task().progress, 24);
      assert.equal(f.prompts.length, 0);
      assert.equal(f.notifications.length, 0);
      f.advance(10_000);
      await f.report("running", 70);
      await f.tracker.pollComputations();
      assert.equal(f.task().progress, 70);
      assert.match(f.tracker.formatGoalsReport(), /computation batch.*70%/);
    } finally { await f.close(); }
  });

  it("waits through grace, notifies once without consent, persists dedup, and keeps the goal unfinished", async () => {
    const f = await fixture();
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(1000); await f.report("completed", 100); await f.tracker.pollComputations();
      assert.ok(f.task().attentionAt);
      assert.equal(f.task().acknowledgedAt, null);
      f.advance(59_999); await f.tracker.pollComputations();
      assert.equal(f.notifications.length, 0);
      f.advance(1); await Promise.all([f.tracker.pollComputations(), f.tracker.pollComputations()]);
      assert.equal(f.notifications.length, 1);
      assert.ok(f.task().handledAt);
      assert.equal(f.task().acknowledgedAt, null);
      assert.equal(f.prompts.length, 0);
      assert.equal(f.tracker.snapshot().goals[0].status, "in_progress");
      const reopened = new GoalTrackerEngine({ store: f.store, fleet: f.fleet, notifier: f.notifier, now: f.now });
      await reopened.initialize();
      await reopened.pollComputations();
      assert.equal(f.notifications.length, 1);
      await reopened.dispose();
      await f.register();
      assert.ok(f.task().handledAt, "idempotent registration must not rearm delivery");
    } finally { await f.close(); }
  });

  it("groups events for a session and sends one authorized nudge per incident, acknowledging them on reactivation", async () => {
    const f = await fixture({ autoNudge: true });
    try {
      for (const id of ["batch", "second"]) { await f.report("running", 10, id); await f.register(id); }
      await f.idle(); f.advance(1000);
      await f.report("failed", 20); await f.report("canceled", null, "second");
      await f.tracker.pollComputations(); f.advance(60_000);
      await f.tracker.pollComputations(); await f.tracker.pollComputations();
      assert.equal(f.prompts.length, 1);
      assert.match(f.prompts[0], /batch/); assert.match(f.prompts[0], /second/);
      assert.equal(f.notifications.length, 1);
      await f.tracker.onTurnBefore({ serverId: "self", id: "agent" });
      assert.ok(f.task().acknowledgedAt); assert.ok(f.task("second").acknowledgedAt);
      assert.equal(f.tracker.snapshot().goals[0].taskAutoNudge, true);
    } finally { await f.close(); }
  });

  it("does not nudge after Agent reactivation, permission blocking, closed/offline sessions, or consent revocation", async () => {
    for (const state of ["reactivated", "permission", "closed", "offline", "error", "revoked"] as const) {
      const f = await fixture({ autoNudge: true });
      try {
        await f.report("running", 10); await f.register(); await f.idle();
        f.advance(1000); await f.report("completed", 100); await f.tracker.pollComputations();
        if (state === "reactivated") await f.tracker.onTurnBefore({ serverId: "self", id: "agent" });
        if (state === "permission") await f.tracker.onPermissionBefore("self", "agent", "req", "Run something");
        if (state === "closed") await f.tracker.onSessionClosed("self", "agent", false);
        if (state === "offline") { f.setLive({ hostOnline: false }); await f.tracker.syncFleet(); }
        if (state === "error") { f.setLive({ attentionReason: "error", requiresAttention: true }); await f.tracker.syncFleet(); }
        if (state === "revoked") await f.tracker.patchGoal({ id: "goal", taskAutoNudge: false });
        f.notifications.length = 0;
        f.advance(60_000); await f.tracker.pollComputations();
        assert.equal(f.prompts.length, 0, state);
        assert.equal(f.notifications.length, state === "reactivated" ? 0 : 1, state);
      } finally { await f.close(); }
    }
  });

  it("rearms only after recovery from a stalled heartbeat and retries failed notification delivery", async () => {
    const f = await fixture({ notifierFails: true });
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(120_000); await f.tracker.pollComputations();
      assert.equal(f.task().status, "stalled");
      assert.equal(f.tracker.snapshot().liveSessions["self:agent"].computationActive, false);
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.task().handledAt, null);
      assert.match(f.tracker.snapshot().error ?? "", /提醒发送失败/);
      f.failNotifier(false); await f.tracker.pollComputations();
      assert.equal(f.notifications.length, 1);
      assert.equal(f.tracker.snapshot().error, null);
      f.advance(1000); await f.report("running", 50); await f.tracker.pollComputations();
      assert.equal(f.task().status, "running"); assert.equal(f.task().attentionAt, null);
      assert.equal(f.task().handledAt, null);
      f.advance(120_000); await f.tracker.pollComputations();
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.notifications.length, 2);
    } finally { await f.close(); }
  });

  it("does not repeat an authorized nudge when notification delivery fails, and exposes nudge failure to the user", async () => {
    const f = await fixture({ autoNudge: true, notifierFails: true });
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(1000); await f.report("failed", 20); await f.tracker.pollComputations();
      f.advance(60_000); await f.tracker.pollComputations(); await f.tracker.pollComputations();
      assert.equal(f.prompts.length, 1); assert.ok(f.task().handledAt);
      await f.report("running", 10, "second"); await f.register("second");
      f.failPrompt(true); f.failNotifier(false);
      f.advance(1000); await f.report("failed", 30, "second"); await f.tracker.pollComputations();
      f.advance(60_000); await f.tracker.pollComputations();
      assert.match(f.notifications[0].body, /自动催促失败/);
      assert.ok(f.task("second").handledAt);
    } finally { await f.close(); }
  });

  it("stops monitoring when removed, archived, unbound, done, or in review", async () => {
    for (const state of ["removed", "archived", "unbound", "done", "in_review"] as const) {
      const f = await fixture({ autoNudge: true });
      try {
        await f.report("running", 10); await f.register(); await f.idle();
        f.advance(1000); await f.report("failed", 20); await f.tracker.pollComputations();
        if (state === "removed") await f.tracker.patchGoal({ id: "goal", removeTaskId: "batch" });
        if (state === "archived") await f.tracker.archiveGoal("goal", true);
        if (state === "unbound") await f.tracker.unbindSession("goal", "agent", "self");
        if (state === "done" || state === "in_review") await f.tracker.patchGoal({ id: "goal", status: state });
        f.notifications.length = 0; f.advance(60_000); await f.tracker.pollComputations();
        assert.equal(f.prompts.length, 0, state); assert.equal(f.notifications.length, 0, state);
        assert.equal(f.tracker.snapshot().liveSessions["self:agent"].computationActive, false);
      } finally { await f.close(); }
    }
  });

  it("enforces current local session ownership and immutable registration configuration", async () => {
    const f = await fixture();
    try {
      await f.report("running", 10);
      await assert.rejects(() => f.register("batch", { progressPath: "relative.json" }), /绝对路径/);
      const input = computationRegistrationSchema.parse({ goalId: "goal", id: "batch", title: "Batch", progressPath: f.path() });
      await assert.rejects(() => f.tracker.registerComputation(input, "someone-else"), /先将当前本机会话绑定/);
      await f.register();
      await assert.rejects(() => f.register("batch", { progressPath: f.path("elsewhere") }), /配置已存在/);
      await f.tracker.bindSession({ goalId: "goal", agentId: "other", serverId: "self" });
      await assert.rejects(() => f.tracker.registerComputation(input, "other"), /其他会话/);
      await f.tracker.bindSession({ goalId: "goal", agentId: "remote", serverId: "remote-server" });
      await assert.rejects(() => f.tracker.registerComputation(input, "remote"), /本机会话/);
    } finally { await f.close(); }
  });

  it("persists dismissal for only the chosen task and keeps other task reminders eligible", async () => {
    const f = await fixture({ autoNudge: true });
    try {
      for (const id of ["batch", "second"]) { await f.report("running", 10, id); await f.register(id); }
      await f.idle(); f.advance(1000);
      await f.report("failed", 20); await f.report("failed", 30, "second");
      await f.tracker.pollComputations();
      await f.tracker.patchGoal({ id: "goal", dismissTaskId: "batch" });
      assert.ok(f.task().acknowledgedAt);
      assert.ok((await f.store.read())[0].tasks[0].acknowledgedAt);
      assert.equal(f.task("second").acknowledgedAt, null);
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.prompts.length, 1);
      assert.doesNotMatch(f.prompts[0], /id: batch\)/);
      assert.match(f.prompts[0], /id: second\)/);
      assert.equal(f.notifications.length, 1);
    } finally { await f.close(); }
  });

  it("recognizes an Agent turn that began after completion but ended before the next poll", async () => {
    const f = await fixture({ autoNudge: true });
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(1000); await f.report("completed", 100);
      f.advance(1000); await f.tracker.onTurnBefore({ serverId: "self", id: "agent" });
      f.advance(1000); await f.idle();
      await f.tracker.pollComputations();
      assert.equal(f.task().status, "completed");
      assert.ok(f.task().acknowledgedAt);
      assert.ok((await f.store.read())[0].tasks[0].lastAgentTurnAt);
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.prompts.length, 0); assert.equal(f.notifications.length, 0);
    } finally { await f.close(); }
  });

  it("does not confuse a turn ending after completion with a turn beginning after completion", async () => {
    const f = await fixture({ autoNudge: true });
    try {
      await f.report("running", 10); await f.register();
      f.advance(1000); await f.report("completed", 100);
      f.advance(1000); await f.idle();
      // A healthy cached report suppresses normal unfinished-session recovery.
      await f.tracker.pollComputations();
      assert.equal(f.task().acknowledgedAt, null);
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.prompts.length, 1);
    } finally { await f.close(); }
  });

  it("acknowledges heartbeat timeout recovery work that finished before the timeout was polled", async () => {
    const f = await fixture({ autoNudge: true });
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(121_000); await f.tracker.onTurnBefore({ serverId: "self", id: "agent" });
      await f.tracker.patchGoal({ id: "goal", recoveryMode: "notify_only" });
      f.advance(1000); await f.idle();
      f.notifications.length = 0;
      await f.tracker.pollComputations();
      assert.equal(f.task().status, "stalled"); assert.ok(f.task().acknowledgedAt);
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.prompts.length, 0); assert.equal(f.notifications.length, 0);
    } finally { await f.close(); }
  });

  it("retries rate-limited notifications without marking them delivered", async () => {
    const f = await fixture();
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(1000); await f.report("failed", 20); await f.tracker.pollComputations();
      f.advance(60_000); f.rateLimitNotifier(true); await f.tracker.pollComputations();
      assert.equal(f.task().handledAt, null); assert.match(f.tracker.snapshot().error ?? "", /限流/);
      f.rateLimitNotifier(false); await f.tracker.pollComputations();
      assert.ok(f.task().handledAt); assert.equal(f.notifications.length, 1);
      assert.equal(f.tracker.snapshot().error, null);
    } finally { await f.close(); }
  });

  it("does not read remote-owner progress and exposes missing notification service without losing the pending event", async () => {
    const f = await fixture();
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(1000); await f.report("completed", 100); await f.tracker.pollComputations();
      f.advance(60_000);
      const noNotifier = new GoalTrackerEngine({ store: f.store, fleet: f.fleet, now: f.now });
      await noNotifier.initialize(); await noNotifier.pollComputations();
      assert.match(noNotifier.snapshot().error ?? "", /通知服务不可用/);
      assert.equal(noNotifier.snapshot().goals[0].tasks[0].handledAt, null);
      await noNotifier.dispose();

      const persisted = await f.store.read();
      const task = persisted[0].tasks[0];
      Object.assign(task, { serverId: "remote-server", status: "running", attentionAt: null, handledAt: null, acknowledgedAt: null, progress: 5 });
      persisted[0].sessions = [{ ...persisted[0].sessions[0], serverId: "remote-server" }];
      await f.store.write(persisted);
      const remote = new GoalTrackerEngine({ store: f.store, fleet: f.fleet, notifier: f.notifier, now: f.now });
      await remote.initialize(); await remote.pollComputations();
      assert.equal(remote.snapshot().goals[0].tasks[0].progress, 5);
      assert.equal(remote.snapshot().goals[0].tasks[0].status, "running");
      assert.equal(f.notifications.length, 0);
      await remote.dispose();
    } finally { await f.close(); }
  });

  it("ignores a fleet response that arrives after disposal", async () => {
    let finish: ((value: unknown) => void) | undefined;
    let writes = 0;
    const backing = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({
      store: { read: () => backing.read(), write: async (goals) => { writes++; await backing.write(goals); }, close: async () => {} },
      fleet: {
        getSelfHost: () => ({ serverId: "self", label: "Self" }),
        syncAllHosts: () => new Promise((resolve) => { finish = resolve; }),
        dispose: () => {},
      } as unknown as FleetBridge,
    });
    await tracker.initialize();
    const pending = tracker.syncFleet();
    await tracker.dispose();
    finish?.({ selfHost: { serverId: "late", label: "Late" }, hosts: [], discovered: [], liveSessions: {} });
    await pending;
    assert.equal(writes, 0);
    assert.deepEqual(tracker.snapshot().hosts, [{ serverId: "local", label: "本机", self: true, status: "online" }]);
  });

  it("preserves a newer local turn hook when an older idle fleet snapshot arrives late", async () => {
    const f = await fixture({ autoNudge: true });
    try {
      await f.report("running", 10); await f.register(); await f.idle();
      f.advance(1000); await f.report("completed", 100); await f.tracker.pollComputations();
      let finish: ((value: Awaited<ReturnType<FleetBridge["syncAllHosts"]>>) => void) | undefined;
      f.fleet.syncAllHosts = () => new Promise((resolve) => { finish = resolve; });
      const pending = f.tracker.syncFleet();
      f.advance(1000); await f.tracker.onTurnBefore({ serverId: "self", id: "agent" });
      finish?.({
        selfHost: { serverId: "self", label: "Self" },
        hosts: [{ serverId: "self", label: "Self", self: true, status: "online" }], discovered: [],
        liveSessions: { "self:agent": liveSessionSchema.parse({ key: "self:agent", serverId: "self", agentId: "agent", status: "idle" }) },
      });
      await pending;
      assert.equal(f.tracker.snapshot().liveSessions["self:agent"].status, "running");
      f.advance(60_000); await f.tracker.pollComputations();
      assert.equal(f.prompts.length, 0); assert.equal(f.notifications.length, 0);
    } finally { await f.close(); }
  });
});
