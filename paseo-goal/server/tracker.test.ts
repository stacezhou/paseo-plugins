import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalInputSchema, goalPatchSchema, goalSchema } from "../shared/contracts.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import { extractParentSessionKey, type FleetBridge } from "./fleet.ts";
import { MemoryGoalStore } from "./store.ts";
import { GoalTrackerEngine, type GoalNotifier } from "./tracker.ts";

function createFakeFleet() {
  const sentPrompts: Array<{ serverId: string; agentId: string; text: string }> = [];
  const metadataWrites: Array<{ serverId: string; agentId: string; goalId: string | null }> = [];
  const fleet = {
    getSelfHost: () => ({ serverId: "srv-mac", label: "MacBook" }),
    getHostLabel: (sid: string) => (sid === "srv-gpu" ? "Linux-GPU" : "MacBook"),
    sendPrompt: async (serverId: string, agentId: string, text: string) => {
      sentPrompts.push({ serverId, agentId, text });
    },
    setAgentGoalMetadata: async (serverId: string, agentId: string, goalId: string | null) => {
      metadataWrites.push({ serverId, agentId, goalId });
    },
    dispose: () => {},
  } as unknown as FleetBridge;
  return { fleet, sentPrompts, metadataWrites };
}

function createFakeNotifier() {
  const notifications: Array<{ title: string; body: string; key?: string }> = [];
  const notifier: GoalNotifier = {
    send: async (input) => {
      notifications.push({ title: input.title, body: input.body, key: input.key });
      return { status: "sent", notificationId: `n-${notifications.length}` };
    },
  };
  return { notifier, notifications };
}

describe("GoalTrackerEngine + Health Radar + Cross-Host Handoff + Recovery", () => {
  it("preserves Markdown indentation, hard-break spaces and blank lines through save, patch and reload", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();
    try {
      const description = "    indented code\n\n正文  \n下一行\n\n";
      const input = goalInputSchema.parse({ id: "markdown", title: "Markdown", description });
      assert.equal(input.description, description);
      await tracker.saveGoal(input);
      assert.equal((await store.read())[0].description, description);
      const patch = goalPatchSchema.parse({ id: "markdown", description: `${description}\n` });
      assert.equal(patch.description, `${description}\n`);
      await tracker.patchGoal(patch);
      assert.equal((await store.read())[0].description, patch.description);
      await tracker.saveGoal({ ...input, description });
      const reopened = new GoalTrackerEngine({ store });
      await reopened.initialize();
      try {
        assert.equal(reopened.snapshot().goals[0].description, description);
      } finally {
        await reopened.dispose();
      }
    } finally {
      await tracker.dispose();
    }
  });

  it("defaults priority to P2 and persists every priority through create, patch, and save updates", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();

    await tracker.saveGoal({ id: "default", title: "Default", description: "" });
    assert.equal(tracker.snapshot().goals[0].priority, "P2");

    const priorities = ["P0", "P1", "P2", "P3"] as const;
    for (const priority of priorities) {
      await tracker.saveGoal({ id: priority, title: priority, description: "", priority });
    }
    assert.deepEqual((await store.read()).slice(1).map((g) => g.priority), priorities);

    for (const priority of priorities) {
      await tracker.patchGoal({ id: "default", priority });
      assert.equal((await store.read())[0].priority, priority);
    }
    await tracker.saveGoal({ id: "default", title: "Updated", description: "", priority: "P0" });
    await tracker.saveGoal({ id: "default", title: "Keep priority", description: "" });
    await tracker.patchGoal({ id: "default", description: "Keep priority on patch" });
    assert.equal((await store.read())[0].priority, "P0");

    const reopened = new GoalTrackerEngine({ store });
    await reopened.initialize();
    assert.equal(reopened.snapshot().goals[0].priority, "P0");
    await reopened.dispose();
    await tracker.dispose();
  });

  it("rejects priorities outside P0-P3 at all contract boundaries", () => {
    for (const priority of ["P4", "p0", "", 0, null]) {
      assert.equal(goalInputSchema.safeParse({ title: "Goal", priority }).success, false);
      assert.equal(goalPatchSchema.safeParse({ id: "goal", priority }).success, false);
      assert.equal(goalSchema.safeParse({
        id: "goal", title: "Goal", priority,
        createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
      }).success, false);
    }
  });

  it("moves an entire subtree between parents and back to root without altering dependency direction", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();
    for (const id of ["a", "b", "c"]) {
      await tracker.saveGoal({ id, title: id, description: "" });
    }
    await tracker.saveGoal({ id: "child", title: "Child", description: "", parentId: "a" });

    await tracker.patchGoal({ id: "a", parentId: "b" });
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "a")?.parentId, "b");
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "child")?.parentId, "a");
    await tracker.patchGoal({ id: "a", parentId: "c" });
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "a")?.parentId, "c");

    await tracker.patchGoal({ id: "a", dependencies: ["b", "b", "a"] });
    assert.deepEqual(tracker.snapshot().goals.find((g) => g.id === "a")?.dependencies, ["b"]);
    assert.deepEqual(tracker.snapshot().goals.find((g) => g.id === "b")?.dependencies, []);
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "a")?.parentId, "c");

    await tracker.patchGoal({ id: "a", parentId: null });
    const moved = (await store.read()).find((g) => g.id === "a");
    assert.equal(moved?.parentId, null);
    assert.deepEqual(moved?.dependencies, ["b"]);
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "child")?.parentId, "a");
    await tracker.dispose();
  });

  it("supports 4-level deep nesting, deep blocker rollup, DAG risk propagation, archive/restore, and safe delete", async () => {
    let clock = Date.parse("2026-12-07T08:00:00.000Z");
    const store = new MemoryGoalStore();
    const { fleet } = createFakeFleet();
    const tracker = new GoalTrackerEngine({ store, fleet, now: () => new Date(clock) });
    await tracker.initialize();

    await tracker.saveGoal({ id: "l1", title: "上线 v1.0 支付", description: "", status: "in_progress", startAt: "2026-12-04", dueAt: "2026-12-12" });
    await tracker.saveGoal({ id: "l2", title: "接入 Stripe", description: "", status: "in_progress", parentId: "l1", startAt: "2026-12-05", dueAt: "2026-12-09" });
    await tracker.saveGoal({ id: "l3", title: "Webhook 幂等", description: "", status: "in_progress", parentId: "l2", startAt: "2026-12-06", dueAt: "2026-12-09" });
    await tracker.saveGoal({ id: "l4", title: "stripe listen 用例", description: "", status: "in_progress", progress: 40, parentId: "l3", startAt: "2026-12-06", dueAt: "2026-12-09" });
    await tracker.saveGoal({ id: "ui", title: "账单管理页 UI", description: "", status: "todo", parentId: "l1", dependencies: ["l2"], startAt: "2026-12-09", dueAt: "2026-12-12" });

    // Bind session at L4 and trigger permission blocker
    await tracker.bindSession({ goalId: "l4", serverId: "srv-mac", agentId: "ag-4", title: "Claude Stripe", provider: "claude" });
    await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-4", title: "Claude Stripe", provider: "claude" });
    await tracker.onPermissionBefore("srv-mac", "ag-4", "req-1", "Run stripe listen");

    const snap = tracker.snapshot();
    const radar = evaluateGoalRadar(snap.goals, snap.liveSessions, clock);
    assert.equal(radar.get("l4")?.level, "blocker");
    assert.equal(radar.get("l4")?.decision?.kind, "approval");
    // Blocker rolls up L4 -> L3 -> L2 -> L1
    assert.equal(radar.get("l3")?.level, "risk");
    assert.equal(radar.get("l2")?.level, "risk");
    assert.equal(radar.get("l1")?.level, "risk");
    // And propagates across DAG dependency l2 -> ui
    assert.equal(radar.get("ui")?.level, "risk");
    assert.deepEqual(radar.get("ui")?.upstreamRiskIds, ["l2"]);

    // Cycle protection on reparent & dependencies
    await tracker.patchGoal({ id: "l1", parentId: "l4" });
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "l1")?.parentId, null);
    await tracker.patchGoal({ id: "l2", dependencies: ["ui"] });
    assert.deepEqual(tracker.snapshot().goals.find((g) => g.id === "l2")?.dependencies, []);

    // Archive subtree l2 -> archives l2, l3, l4 cleanly; restore brings them back
    await tracker.archiveGoal("l2", true);
    const afterArchive = tracker.snapshot().goals;
    assert.ok(afterArchive.find((g) => g.id === "l2")?.archivedAt);
    assert.ok(afterArchive.find((g) => g.id === "l4")?.archivedAt);
    await tracker.archiveGoal("l2", false);
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "l4")?.archivedAt, null);

    // Non-cascade delete re-parents direct children upward & cleans dangling deps
    await tracker.removeGoal("l2", false);
    const afterRemove = tracker.snapshot().goals;
    assert.equal(afterRemove.find((g) => g.id === "l3")?.parentId, "l1");
    assert.deepEqual(afterRemove.find((g) => g.id === "ui")?.dependencies, []);
  });

  it("auto-adapts cross-host Paseo handoff into nested sub-goals with sequential dependencies & idempotency", async () => {
    let clock = Date.parse("2026-12-07T09:00:00.000Z");
    const store = new MemoryGoalStore();
    const { fleet } = createFakeFleet();
    const tracker = new GoalTrackerEngine({
      store,
      fleet,
      now: () => new Date(clock),
      sequentialHandoffGapMs: 5_000,
    });
    await tracker.initialize();

    await tracker.saveGoal({ id: "g-root", title: "跨主机模型评测", description: "", status: "in_progress", dueAt: "2026-12-10" });
    await tracker.bindSession({ goalId: "g-root", serverId: "srv-mac", agentId: "ag-parent", title: "Orchestrator" });

    // Cross-host parent key resolution from Paseo native labels
    const parentKey = extractParentSessionKey("srv-gpu", null, {
      "paseo.parent-server-id": "srv-mac",
      "paseo.parent-agent-id": "ag-parent",
    });
    assert.equal(parentKey, "srv-mac:ag-parent");

    // 1st handoff to remote GPU host -> creates sub-goal #1
    const sub1 = await tracker.handleHandoffDiscovered({
      serverId: "srv-gpu",
      hostLabel: "Linux-GPU",
      agentId: "ag-gpu-1",
      title: "在 GPU 跑基准测试",
      provider: "codex",
      parentSessionKey: parentKey,
      background: false,
    });
    assert.ok(sub1);
    assert.equal(sub1.parentId, "g-root");
    assert.equal(sub1.dueAt, "2026-12-10");
    assert.equal(sub1.sessions[0].serverId, "srv-gpu");
    assert.equal(sub1.sessions[0].role, "handoff");

    // Duplicate discovery is idempotent
    const dup = await tracker.handleHandoffDiscovered({
      serverId: "srv-gpu",
      agentId: "ag-gpu-1",
      title: "在 GPU 跑基准测试",
      parentSessionKey: parentKey,
    });
    assert.equal(dup, null);

    // Parallel handoff within 2s -> sibling WITHOUT fake dependency
    clock += 2_000;
    const subParallel = await tracker.handleHandoffDiscovered({
      serverId: "srv-gpu",
      agentId: "ag-gpu-2",
      title: "并行拉取数据集",
      provider: "codex",
      parentSessionKey: parentKey,
    });
    assert.ok(subParallel);
    assert.deepEqual(subParallel.dependencies, []);

    // Sequential handoff 10s later -> automatically depends on prior unfinished handoff sibling!
    clock += 10_000;
    const subSeq = await tracker.handleHandoffDiscovered({
      serverId: "srv-mac",
      agentId: "ag-mac-3",
      title: "汇总评测报告",
      provider: "claude",
      parentSessionKey: parentKey,
    });
    assert.ok(subSeq);
    assert.deepEqual(subSeq.dependencies, [subParallel.id]);

    // Background internal helpers are ignored
    const bg = await tracker.handleHandoffDiscovered({
      serverId: "srv-mac",
      agentId: "ag-bg",
      title: "internal helper",
      parentSessionKey: parentKey,
      background: true,
    });
    assert.equal(bg, null);
  });

  it("handles unfinished session auto-recovery with circuit breaker and human notifications", async () => {
    let clock = Date.parse("2026-12-07T10:00:00.000Z");
    const store = new MemoryGoalStore();
    const { fleet, sentPrompts } = createFakeFleet();
    const { notifier, notifications } = createFakeNotifier();
    const tracker = new GoalTrackerEngine({
      store,
      fleet,
      notifier,
      now: () => new Date(clock),
      autoResumeCooldownMs: 10_000,
    });
    await tracker.initialize();

    await tracker.saveGoal({ id: "g-1", title: "接口压测", description: "", status: "in_progress", recoveryMode: "retry_errors" });
    await tracker.bindSession({ goalId: "g-1", serverId: "srv-mac", agentId: "ag-1", title: "Codex" });

    // 1. User canceled -> NEVER auto-resume, NEVER notify
    await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-1" });
    clock += 5_000;
    await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-1" }, "canceled");
    assert.equal(sentPrompts.length, 0);
    assert.equal(notifications.length, 0);

    // 2. Failed turn under retry_errors -> auto-recovers up to maxAttempts (2), then notifies human!
    await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-1" });
    clock += 15_000;
    await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-1" }, "failed", "rate limit");
    assert.equal(sentPrompts.length, 1);
    assert.equal(notifications.length, 0);

    await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-1" });
    clock += 15_000;
    await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-1" }, "failed", "rate limit 2");
    assert.equal(sentPrompts.length, 2);
    assert.equal(notifications.length, 0);

    // 3rd failure trips circuit breaker -> escalates to human decision + notification!
    await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-1" });
    clock += 15_000;
    await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-1" }, "failed", "still failing");
    assert.equal(sentPrompts.length, 2);
    assert.equal(notifications.length, 1);
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck?.reason, "session_failed");

    // 3. Completed turn while still unfinished under retry_errors -> alerts human immediately
    await tracker.patchGoal({ id: "g-1", clearPendingCheck: true });
    await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-1" });
    clock += 15_000;
    await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-1" }, "completed", "请问选方案 A 还是方案 B？");
    assert.equal(notifications.length, 2);
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck?.reason, "session_completed_unfinished");
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck?.summary, "请问选方案 A 还是方案 B？");

    // 4. Moving goal to in_review notifies human immediately
    await tracker.patchGoal({ id: "g-1", status: "in_review" });
    assert.equal(notifications.length, 3);
    assert.match(notifications[2].title, /待人审/);
  });
});
