import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalInputSchema, goalPatchSchema, goalSchema } from "../shared/contracts.ts";
import { parseQuickGoalInput } from "../shared/labels.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import { extractParentSessionKey, type FleetBridge } from "./fleet.ts";
import { registerTrackerHooks } from "./hooks.ts";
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

  it("assigns monotonic short identifiers (G-1, G-2, ...) and persists labels without built-in priority", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();

    await tracker.saveGoal({ id: "first", title: "First", description: "" });
    assert.equal(tracker.snapshot().goals[0].identifier, "G-1");
    assert.deepEqual(tracker.snapshot().goals[0].labels, []);

    await tracker.saveGoal({ id: "second", title: "Second", description: "", labels: [" 紧急 ", "bug", "BUG", "infra"] });
    assert.equal(tracker.snapshot().goals[1].identifier, "G-2");
    assert.deepEqual(tracker.snapshot().goals[1].labels, ["紧急", "bug", "infra"]);

    // Identifier lookup works for patchGoal and saveGoal updates, and omitting labels preserves them.
    await tracker.patchGoal({ id: "g-1", labels: ["P0", "核心"] });
    assert.deepEqual((await store.read())[0].labels, ["P0", "核心"]);
    await tracker.saveGoal({ id: "G-1", title: "First updated", description: "" });
    assert.deepEqual((await store.read())[0].labels, ["P0", "核心"]);
    assert.equal((await store.read())[0].title, "First updated");

    // Removing a goal does not reuse old issue numbers.
    await tracker.removeGoal("second", false);
    const reopened = new GoalTrackerEngine({ store });
    await reopened.initialize();
    await reopened.saveGoal({ id: "third", title: "Third", description: "" });
    assert.equal(reopened.snapshot().goals.find((g) => g.id === "third")?.identifier, "G-3");

    // Quick-create #label parsing extracts custom labels cleanly.
    assert.deepEqual(parseQuickGoalInput("修复构建缓存 #紧急 #infra #INFRA"), {
      title: "修复构建缓存",
      labels: ["紧急", "infra"],
    });
    assert.deepEqual(parseQuickGoalInput("#onlytag"), {
      title: "#onlytag",
      labels: [],
    });

    await reopened.dispose();
    await tracker.dispose();
  });

  it("records Comments & Activity timeline across lifecycle mutations and supports review actions", async () => {
    const store = new MemoryGoalStore();
    let tick = Date.parse("2026-12-07T08:00:00.000Z");
    const tracker = new GoalTrackerEngine({ store, now: () => new Date((tick += 60_000)) });
    await tracker.initialize();

    await tracker.saveGoal({ id: "issue-1", title: "解决登录态失效", description: "重现步骤", labels: ["bug"] });
    await tracker.patchGoal({ id: "G-1", labels: ["bug", "紧急"], status: "in_review", dueAt: "2026-12-10T18:00:00+08:00" });

    // Agent posts a comment with findings.
    const agentComment = await tracker.addComment({
      goalId: "G-1",
      body: "已定位根因：\n- Token 刷新竞态\n- 已补充单测",
      actor: { kind: "agent", label: "Codex", serverId: "srv-a", agentId: "ag-1", provider: "codex" },
    });
    assert.equal(agentComment.entry.kind, "comment");
    assert.equal(agentComment.snapshot.goals[0].commentCount, 1);
    assert.equal(agentComment.snapshot.goals[0].lastCommentPreview?.authorLabel, "Codex");
    assert.equal(agentComment.snapshot.goals[0].lastCommentPreview?.snippet, "已定位根因：");

    // Human reviews and sends back to in_progress together with a comment.
    const reviewBack = await tracker.addComment({
      goalId: "issue-1",
      body: "请再补一条并发重试测试",
      nextStatus: "in_progress",
    });
    assert.equal(reviewBack.snapshot.goals[0].status, "in_progress");
    assert.equal(reviewBack.snapshot.goals[0].commentCount, 2);

    const all = await tracker.listTimeline("G-1");
    assert.equal(all.total, all.entries.length);
    const eventTypes = all.entries.filter((e) => e.kind === "activity").map((e) => e.event.type);
    assert.deepEqual(eventTypes, ["created", "labels_changed", "due_changed", "status_changed", "status_changed"]);

    const commentsOnly = await tracker.listTimeline("G-1", { kind: "comment" });
    assert.equal(commentsOnly.total, 2);
    assert.equal(commentsOnly.entries[0].kind, "comment");
    assert.equal(commentsOnly.entries[1].kind, "comment");

    // Deleting a comment recomputes commentCount & lastCommentPreview; deleting activity is rejected.
    const activityId = all.entries.find((e) => e.kind === "activity")!.id;
    await assert.rejects(() => tracker.deleteComment("G-1", activityId), /不可删除/);
    const afterDelete = await tracker.deleteComment("G-1", reviewBack.entry.id);
    assert.equal(afterDelete.goals[0].commentCount, 1);
    assert.equal(afterDelete.goals[0].lastCommentPreview?.authorLabel, "Codex");

    // Report includes identifier, labels, and comment count.
    const report = tracker.formatGoalsReport();
    assert.match(report, /G-1 解决登录态失效/);
    assert.match(report, /labels:\[#bug,#紧急\]/);
    assert.match(report, /comments:1/);

    // Removing the goal cleans up its timeline.
    await tracker.removeGoal("issue-1", false);
    assert.deepEqual(await store.readTimeline("issue-1"), []);

    await tracker.dispose();
  });

  it("rejects invalid labels at contract boundaries", () => {
    assert.equal(goalInputSchema.safeParse({ title: "Goal", labels: [""] }).success, false);
    assert.equal(goalPatchSchema.safeParse({ id: "goal", labels: ["x".repeat(33)] }).success, false);
    assert.equal(goalSchema.safeParse({
      id: "goal", title: "Goal", labels: Array.from({ length: 21 }, (_, i) => `l-${i}`),
      createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
    }).success, false);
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

  it("binds all existing and future subagents (including multi-level & cross-host) to the parent issue and keeps overall state active while any subagent runs", async () => {
    let clock = Date.parse("2026-12-07T09:00:00.000Z");
    const store = new MemoryGoalStore();
    const { fleet: baseFleet, sentPrompts, metadataWrites } = createFakeFleet();
    let syncedLiveSessions: Record<string, any> = {
      "srv-mac:ag-parent": {
        key: "srv-mac:ag-parent",
        serverId: "srv-mac",
        hostLabel: "MacBook",
        hostOnline: true,
        agentId: "ag-parent",
        workspaceId: "ws-1",
        workspaceName: "主工作区",
        workspaceTitle: "跨主机模型评测",
        agentTitle: "Orchestrator",
        branch: "main",
        title: "跨主机模型评测",
        provider: "claude",
        status: "idle",
        requiresAttention: false,
        attentionReason: null,
        pendingPermissionId: null,
        pendingPermissionTitle: null,
        turnStartedAt: null,
        lastActivityAt: "2026-12-07T09:00:00.000Z",
        lastUserMessage: null,
        lastUserMessageAt: null,
        lastSummary: null,
        parentSessionKey: null,
        background: false,
      },
      "srv-gpu:ag-gpu-1": {
        key: "srv-gpu:ag-gpu-1",
        serverId: "srv-gpu",
        hostLabel: "Linux-GPU",
        hostOnline: true,
        agentId: "ag-gpu-1",
        workspaceId: "ws-gpu",
        workspaceName: "GPU",
        workspaceTitle: null,
        agentTitle: "在 GPU 跑基准测试",
        branch: "exp/bench",
        title: "在 GPU 跑基准测试",
        provider: "codex",
        status: "running",
        requiresAttention: false,
        attentionReason: null,
        pendingPermissionId: null,
        pendingPermissionTitle: null,
        turnStartedAt: "2026-12-07T09:00:00.000Z",
        lastActivityAt: "2026-12-07T09:00:00.000Z",
        lastUserMessage: null,
        lastUserMessageAt: null,
        lastSummary: null,
        parentSessionKey: "srv-mac:ag-parent",
        background: false,
      },
      "srv-gpu:ag-gpu-nested": {
        key: "srv-gpu:ag-gpu-nested",
        serverId: "srv-gpu",
        hostLabel: "Linux-GPU",
        hostOnline: true,
        agentId: "ag-gpu-nested",
        workspaceId: "ws-gpu",
        workspaceName: "GPU",
        workspaceTitle: null,
        agentTitle: "二级子代理采集指标",
        branch: "exp/bench",
        title: "二级子代理采集指标",
        provider: "codex",
        status: "idle",
        requiresAttention: false,
        attentionReason: null,
        pendingPermissionId: null,
        pendingPermissionTitle: null,
        turnStartedAt: null,
        lastActivityAt: "2026-12-07T09:00:00.000Z",
        lastUserMessage: null,
        lastUserMessageAt: null,
        lastSummary: null,
        parentSessionKey: "srv-gpu:ag-gpu-1",
        background: false,
      },
      "srv-mac:ag-bg": {
        key: "srv-mac:ag-bg",
        serverId: "srv-mac",
        hostLabel: "MacBook",
        hostOnline: true,
        agentId: "ag-bg",
        workspaceId: "ws-1",
        workspaceName: "主工作区",
        workspaceTitle: null,
        agentTitle: "internal helper",
        branch: "main",
        title: "internal helper",
        provider: "codex",
        status: "running",
        requiresAttention: false,
        attentionReason: null,
        pendingPermissionId: null,
        pendingPermissionTitle: null,
        turnStartedAt: "2026-12-07T09:00:00.000Z",
        lastActivityAt: "2026-12-07T09:00:00.000Z",
        lastUserMessage: null,
        lastUserMessageAt: null,
        lastSummary: null,
        parentSessionKey: "srv-mac:ag-parent",
        background: true,
      },
    };
    const fleet = Object.assign({}, baseFleet, {
      syncAllHosts: async () => ({
        selfHost: { serverId: "srv-mac", label: "MacBook" },
        hosts: [
          { serverId: "srv-mac", label: "MacBook", self: true, status: "online" as const },
          { serverId: "srv-gpu", label: "Linux-GPU", self: false, status: "online" as const },
        ],
        discovered: [],
        liveSessions: syncedLiveSessions,
      }),
    }) as unknown as FleetBridge;
    const { notifier, notifications } = createFakeNotifier();
    const tracker = new GoalTrackerEngine({
      store,
      fleet,
      notifier,
      now: () => new Date(clock),
    });
    await tracker.initialize();
    try {
      await tracker.syncFleet();
      await tracker.saveGoal({
        id: "g-root",
        title: "跨主机模型评测",
        description: "",
        status: "todo",
        dueAt: "2026-12-10",
        recoveryMode: "auto_continue",
      });

      // Cross-host parent key resolution from Paseo native labels
      const parentKey = extractParentSessionKey("srv-gpu", null, {
        "paseo.parent-server-id": "srv-mac",
        "paseo.parent-agent-id": "ag-parent",
      });
      assert.equal(parentKey, "srv-mac:ag-parent");

      // 1. Binding the parent immediately binds existing descendant subagents (excluding background helpers)
      //    and marks the issue in_progress because a subagent is already running!
      const boundSnap = await tracker.bindSession({
        goalId: "g-root",
        serverId: "srv-mac",
        agentId: "ag-parent",
        title: "Orchestrator",
      });
      assert.equal(boundSnap.goals.length, 1, "subagents bind to the same issue instead of creating extra sub-goals");
      const g = boundSnap.goals[0];
      assert.equal(g.status, "in_progress");
      assert.deepEqual(
        g.sessions.map((s) => `${s.serverId}:${s.agentId}:${s.role}`),
        [
          "srv-mac:ag-parent:primary",
          "srv-gpu:ag-gpu-1:subagent",
          "srv-gpu:ag-gpu-nested:subagent",
        ],
      );
      assert.ok(metadataWrites.some((m) => m.agentId === "ag-gpu-1" && m.goalId === "g-root"));
      assert.ok(metadataWrites.some((m) => m.agentId === "ag-gpu-nested" && m.goalId === "g-root"));

      // Overall health radar sees the issue as active even though the parent is idle
      const radar1 = evaluateGoalRadar(boundSnap.goals, boundSnap.liveSessions, clock);
      assert.equal(radar1.get("g-root")?.ownRunning, 1);
      assert.equal(radar1.get("g-root")?.level, "on_track");

      // 2. Parent starts and finishes a turn while subagent is still active -> NO unfinished check, NO auto_continue, NO notification
      await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-parent" });
      clock += 5_000;
      await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-parent" }, "completed", "已派发子代理，等待结果");
      assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck, null);
      assert.equal(sentPrompts.length, 0);
      assert.equal(notifications.length, 0);

      // 3. Newly spawned subagent is automatically bound to the same issue (idempotent, background ignored)
      const affected = await tracker.handleSubagentDiscovered({
        serverId: "srv-mac",
        hostLabel: "MacBook",
        agentId: "ag-mac-3",
        title: "汇总评测报告",
        provider: "claude",
        parentSessionKey: "srv-mac:ag-parent",
        background: false,
      });
      assert.equal(affected.length, 1);
      assert.equal(affected[0].id, "g-root");
      assert.equal(tracker.snapshot().goals.length, 1);
      assert.ok(tracker.snapshot().goals[0].sessions.some((s) => s.agentId === "ag-mac-3" && s.role === "subagent"));
      assert.deepEqual(
        await tracker.handleSubagentDiscovered({
          serverId: "srv-mac",
          agentId: "ag-mac-3",
          title: "汇总评测报告",
          parentSessionKey: "srv-mac:ag-parent",
        }),
        [],
      );
      assert.deepEqual(
        await tracker.handleSubagentDiscovered({
          serverId: "srv-mac",
          agentId: "ag-bg-2",
          title: "internal helper",
          parentSessionKey: "srv-mac:ag-parent",
          background: true,
        }),
        [],
      );

      // 4. Subagent finishing its turn or archiving while parent is alive does NOT spam unfinished/closed or auto-continue subagent
      await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-mac-3", parentSessionKey: "srv-mac:ag-parent" });
      clock += 5_000;
      await tracker.onTurnAfter({ serverId: "srv-gpu", id: "ag-gpu-1" }, "completed", "GPU 基准完成");
      assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck, null);
      assert.equal(sentPrompts.length, 0);
      clock += 5_000;
      await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-mac-3" }, "completed", "汇总完成");
      await tracker.onSessionClosed("srv-mac", "ag-mac-3", true);
      assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck, null);
      assert.equal(sentPrompts.length, 0);
      assert.equal(notifications.length, 0);

      // 5. Subagent permission request surfaces as blocker targeting the subagent
      await tracker.onPermissionBefore("srv-gpu", "ag-gpu-nested", "perm-sub-1", "Run benchmark script");
      const permSnap = tracker.snapshot();
      const radarPerm = evaluateGoalRadar(permSnap.goals, permSnap.liveSessions, clock);
      assert.equal(radarPerm.get("g-root")?.level, "blocker");
      assert.equal(radarPerm.get("g-root")?.decision?.kind, "approval");
      assert.equal(radarPerm.get("g-root")?.decision?.agentId, "ag-gpu-nested");
      await tracker.onPermissionAfter("srv-gpu", "ag-gpu-nested");

      // 6. Explicitly unbinding a subagent records opt-out (and cascades its nested children) so syncFleet does not re-bind it
      await tracker.unbindSession("g-root", "ag-gpu-1", "srv-gpu");
      assert.equal(tracker.snapshot().goals[0].sessions.some((s) => s.agentId === "ag-gpu-1"), false);
      assert.equal(tracker.snapshot().goals[0].sessions.some((s) => s.agentId === "ag-gpu-nested"), false);
      assert.ok(tracker.snapshot().goals[0].excludedSessions.includes("srv-gpu:ag-gpu-1"));
      await tracker.syncFleet();
      assert.equal(tracker.snapshot().goals[0].sessions.some((s) => s.agentId === "ag-gpu-1"), false);
      assert.equal(tracker.snapshot().goals[0].sessions.some((s) => s.agentId === "ag-gpu-nested"), false);

      // 7. Unbinding parent cascades to remaining auto-bound subagents while keeping manually bound primary sessions
      await tracker.bindSession({ goalId: "g-root", serverId: "srv-mac", agentId: "ag-manual", title: "Manual", role: "primary" });
      await tracker.unbindSession("g-root", "ag-parent", "srv-mac");
      assert.deepEqual(
        tracker.snapshot().goals[0].sessions.map((s) => s.agentId),
        ["ag-manual"],
      );
    } finally {
      await tracker.dispose();
    }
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
    //    without writing the raw agent reply summary into the Activity timeline
    await tracker.patchGoal({ id: "g-1", clearPendingCheck: true });
    await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-1" });
    clock += 15_000;
    await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-1" }, "completed", "请问选方案 A 还是方案 B？");
    assert.equal(notifications.length, 2);
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck?.reason, "session_completed_unfinished");
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck?.summary, "请问选方案 A 还是方案 B？");
    const timelineAfterTurn = await tracker.listTimeline("g-1");
    assert.equal(
      timelineAfterTurn.entries.some(
        (e) => e.kind === "activity" && e.event.type === "recovery_event" && e.event.reason === "session_completed_unfinished",
      ),
      false,
    );

    // 4. Moving goal to in_review notifies human immediately
    await tracker.patchGoal({ id: "g-1", status: "in_review" });
    assert.equal(notifications.length, 3);
    assert.match(notifications[2].title, /待人审/);
  });

  it("manages @human attention comments across create, reply-notify, dismiss, and done review resolution", async () => {
    const store = new MemoryGoalStore();
    const { fleet, sentPrompts } = createFakeFleet();
    const { notifier, notifications } = createFakeNotifier();
    const tracker = new GoalTrackerEngine({ store, fleet, notifier });
    await tracker.initialize();
    try {
      await tracker.saveGoal({ id: "g-attn", title: "联调登录态", description: "", status: "in_progress" });
      await tracker.bindSession({ goalId: "g-attn", serverId: "srv-mac", agentId: "ag-1", title: "Codex" });

      // 1. Agent comment requesting human decision creates openAttention and notifies human.
      const q = await tracker.addComment({
        goalId: "g-attn",
        body: "请问 Token 刷新走方案 A 还是方案 B？",
        needsHuman: true,
        attentionKind: "question",
        actor: { kind: "agent", label: "Codex", serverId: "srv-mac", agentId: "ag-1", provider: "codex" },
      });
      assert.equal(q.entry.attention?.kind, "question");
      assert.equal(q.entry.attention?.status, "open");
      assert.equal(q.snapshot.goals[0].openAttentions.length, 1);
      assert.equal(q.snapshot.goals[0].openAttentions[0].commentId, q.entry.id);
      assert.equal(notifications.length, 1);
      assert.match(notifications[0].title, /待回复/);

      // 2. Human replies with replyToId + resolveAttentionId + notifyAgent -> resolves attention & dispatches prompt.
      const reply = await tracker.addComment({
        goalId: "g-attn",
        body: "选方案 A",
        replyToId: q.entry.id,
        resolveAttentionId: q.entry.id,
        notifyAgent: true,
      });
      assert.equal(reply.snapshot.goals[0].openAttentions.length, 0);
      assert.equal(sentPrompts.length, 1);
      assert.match(sentPrompts[0].text, /选方案 A/);

      const tl1 = await tracker.listTimeline("g-attn", { kind: "comment" });
      const origQ = tl1.entries.find((e) => e.id === q.entry.id);
      assert.equal(origQ?.kind, "comment");
      if (origQ?.kind === "comment") {
        assert.equal(origQ.attention?.status, "resolved");
        assert.equal(origQ.attention?.resolvedByCommentId, reply.entry.id);
      }

      // 3. resolveAttention("dismiss") dismisses an open attention and clears openAttentions.
      const q2 = await tracker.addComment({
        goalId: "g-attn",
        body: "顺便确认下超时配置",
        needsHuman: true,
        attentionKind: "question",
        actor: { kind: "agent", label: "Codex", serverId: "srv-mac", agentId: "ag-1" },
      });
      assert.equal(q2.snapshot.goals[0].openAttentions.length, 1);
      const dismissedSnap = await tracker.resolveAttention({
        goalId: "g-attn",
        entryId: q2.entry.id,
        action: "dismiss",
        resolution: "已知",
      });
      assert.equal(dismissedSnap.goals[0].openAttentions.length, 0);
      const tl2 = await tracker.listTimeline("g-attn", { kind: "comment" });
      const origQ2 = tl2.entries.find((e) => e.id === q2.entry.id);
      if (origQ2?.kind === "comment") {
        assert.equal(origQ2.attention?.status, "dismissed");
      }

      // 4. Review attention auto-resolves when patchGoal sets status to "done".
      const rev = await tracker.addComment({
        goalId: "g-attn",
        body: "已完成改造，请验收",
        nextStatus: "in_review",
        needsHuman: true,
        attentionKind: "review",
        actor: { kind: "agent", label: "Codex", serverId: "srv-mac", agentId: "ag-1" },
      });
      assert.equal(rev.snapshot.goals[0].openAttentions.length, 1);
      assert.equal(rev.snapshot.goals[0].openAttentions[0].kind, "review");

      const doneSnap = await tracker.patchGoal({ id: "g-attn", status: "done" });
      assert.equal(doneSnap.goals[0].openAttentions.length, 0);
      const tl3 = await tracker.listTimeline("g-attn", { kind: "comment" });
      const origRev = tl3.entries.find((e) => e.id === rev.entry.id);
      if (origRev?.kind === "comment") {
        assert.equal(origRev.attention?.status, "resolved");
      }
    } finally {
      await tracker.dispose();
    }
  });

  it("preserves workspaceTitle across turn hooks instead of reverting to stale agent.title", async () => {
    const store = new MemoryGoalStore();
    const { fleet: baseFleet } = createFakeFleet();
    const fleet = Object.assign({}, baseFleet, {
      syncAllHosts: async () => ({
        selfHost: { serverId: "srv-mac", label: "MacBook Pro" },
        hosts: [{ serverId: "srv-mac", label: "MacBook Pro", self: true, status: "online" as const }],
        discovered: [],
        liveSessions: {
          "srv-mac:ag-1": {
            key: "srv-mac:ag-1",
            serverId: "srv-mac",
            hostLabel: "MacBook Pro",
            hostOnline: true,
            agentId: "ag-1",
            workspaceId: "ws-1",
            workspaceName: "全链路测试",
            workspaceTitle: "全链路测试",
            agentTitle: "旧的首条 prompt",
            branch: "main",
            title: "全链路测试",
            provider: "codex",
            status: "idle" as const,
            requiresAttention: false,
            attentionReason: null,
            attentionTimestamp: null,
            pendingPermissionId: null,
            pendingPermissionTitle: null,
            turnStartedAt: null,
            lastActivityAt: "2026-12-10T10:00:00Z",
            lastError: null,
            lastUserMessage: "开始跑回归",
            lastUserMessageAt: "2026-12-10T10:00:00Z",
            lastSummary: null,
            parentSessionKey: null,
            background: false,
          },
        },
      }),
    }) as unknown as FleetBridge;
    const { notifier } = createFakeNotifier();
    const tracker = new GoalTrackerEngine({ store, fleet, notifier });
    await tracker.initialize();
    try {
      await tracker.syncFleet();
      assert.equal(tracker.snapshot().liveSessions["srv-mac:ag-1"].title, "全链路测试");

      await tracker.onTurnBefore({ serverId: "srv-mac", id: "ag-1", title: "旧的首条 prompt", provider: "codex" });
      assert.equal(tracker.snapshot().liveSessions["srv-mac:ag-1"].title, "全链路测试");

      await tracker.onTurnAfter({ serverId: "srv-mac", id: "ag-1", title: "旧的首条 prompt", provider: "codex" }, "completed");
      assert.equal(tracker.snapshot().liveSessions["srv-mac:ag-1"].title, "全链路测试");
    } finally {
      await tracker.dispose();
    }
  });

  it("tracks live session error dismissal, clears it on new turn/failure/recovery, and catches fast remote idle->error transitions", async () => {
    let clock = Date.parse("2026-12-10T10:00:00.000Z");
    const store = new MemoryGoalStore();
    const { notifier, notifications } = createFakeNotifier();
    let remoteStatus: "idle" | "error" = "idle";
    let remoteLastError: string | null = null;
    let remoteAttentionTs: string | null = null;

    const fleet = {
      getSelfHost: () => ({ serverId: "srv-mac", label: "MacBook" }),
      getHostLabel: (sid: string) => (sid === "srv-gpu" ? "Linux-GPU" : "MacBook"),
      refreshHostDirectory: async () => [
        { serverId: "srv-mac", label: "MacBook", self: true, status: "online" as const },
        { serverId: "srv-gpu", label: "Linux-GPU", self: false, status: "online" as const },
      ],
      syncAllHosts: async () => ({
        selfHost: { serverId: "srv-mac", label: "MacBook" },
        hosts: [
          { serverId: "srv-mac", label: "MacBook", self: true, status: "online" as const },
          { serverId: "srv-gpu", label: "Linux-GPU", self: false, status: "online" as const },
        ],
        discovered: [],
        liveSessions: {
          "srv-gpu:ag-remote": {
            key: "srv-gpu:ag-remote",
            serverId: "srv-gpu",
            hostLabel: "Linux-GPU",
            hostOnline: true,
            agentId: "ag-remote",
            workspaceId: null,
            workspaceName: null,
            workspaceTitle: null,
            agentTitle: "GPU Trainer",
            branch: null,
            title: "GPU Trainer",
            provider: "codex",
            status: remoteStatus,
            requiresAttention: remoteStatus === "error",
            attentionReason: remoteStatus === "error" ? "error" as const : null,
            attentionTimestamp: remoteAttentionTs,
            pendingPermissionId: null,
            pendingPermissionTitle: null,
            turnStartedAt: null,
            lastActivityAt: new Date(clock).toISOString(),
            lastError: remoteLastError,
            lastUserMessage: null,
            lastUserMessageAt: null,
            lastSummary: null,
            parentSessionKey: null,
            background: false,
          },
        },
      }),
      sendPrompt: async () => {},
      setAgentGoalMetadata: async () => {},
      dispose: () => {},
    } as unknown as FleetBridge;

    const tracker = new GoalTrackerEngine({ store, fleet, notifier, now: () => new Date(clock) });
    await tracker.initialize();
    try {
      await tracker.saveGoal({ id: "g-remote", title: "远程训练", description: "", status: "in_progress", recoveryMode: "notify_only" });
      await tracker.bindSession({ goalId: "g-remote", serverId: "srv-gpu", agentId: "ag-remote", title: "GPU Trainer" });

      // First poll sees remote session idle
      await tracker.syncFleet();
      assert.equal(notifications.length, 0);

      // Remote session starts and errors within the poll interval (idle -> error)
      clock += 5_000;
      remoteStatus = "error";
      remoteLastError = "CUDA out of memory";
      remoteAttentionTs = new Date(clock).toISOString();
      await tracker.syncFleet();

      const afterErr = tracker.snapshot();
      assert.equal(afterErr.liveSessions["srv-gpu:ag-remote"].lastError, "CUDA out of memory");
      assert.equal(afterErr.goals[0].recovery.pendingCheck?.reason, "session_failed");
      assert.equal(afterErr.goals[0].recovery.pendingCheck?.summary, "CUDA out of memory");
      assert.equal(notifications.length, 1);

      // User dismisses the error reminder
      clock += 2_000;
      await tracker.patchGoal({ id: "g-remote", clearPendingCheck: true, dismissErrorSessionKey: "srv-gpu:ag-remote" });
      const dismissed = tracker.snapshot();
      assert.equal(dismissed.goals[0].recovery.pendingCheck, null);
      assert.ok(dismissed.goals[0].recovery.dismissedErrors["srv-gpu:ag-remote"]);

      // Once remote session recovers to idle, dismissedErrors entry is automatically cleared
      clock += 5_000;
      remoteStatus = "idle";
      remoteLastError = null;
      remoteAttentionTs = null;
      await tracker.syncFleet();
      assert.deepEqual(tracker.snapshot().goals[0].recovery.dismissedErrors, {});
    } finally {
      await tracker.dispose();
    }
  });

  it("resolves selfHost before matching persisted bindings and captures outcome.error.message in agent.turn.after hook", async () => {
    const store = new MemoryGoalStore();
    const { notifier, notifications } = createFakeNotifier();
    let selfHost = { serverId: "local", label: "本机" };
    const fleet = {
      getSelfHost: () => selfHost,
      getHostLabel: (sid: string) => (sid === "srv-mac" ? "MacBook" : sid),
      refreshHostDirectory: async () => {
        selfHost = { serverId: "srv-mac", label: "MacBook" };
        return [{ serverId: "srv-mac", label: "MacBook", self: true, status: "online" as const }];
      },
      fetchLastTurnSummary: async () => null,
      sendPrompt: async () => {},
      setAgentGoalMetadata: async () => {},
      dispose: () => {},
    } as unknown as FleetBridge;

    const tracker = new GoalTrackerEngine({ store, fleet, notifier });
    await tracker.initialize();
    await tracker.saveGoal({ id: "g-hook", title: "Hook 报错测试", description: "", status: "in_progress", recoveryMode: "notify_only" });
    // Persisted session already uses real serverId while tracker hasn't synced yet
    await tracker.bindSession({ goalId: "g-hook", serverId: "srv-mac", agentId: "ag-local", title: "Local Codex" });

    const handlers = new Map<string, (payload: any, context: any) => Promise<unknown>>();
    const fakeServer = {
      addHook(name: string, handler: (payload: any, context: any) => Promise<unknown>) {
        handlers.set(name, handler);
        return () => { handlers.delete(name); };
      },
    } as any;

    const unregister = registerTrackerHooks(fakeServer, {
      getTracker: async () => tracker,
      fleet,
    });

    try {
      const turnAfter = handlers.get("agent.turn.after")!;
      await turnAfter(
        {
          agent: { id: "ag-local", workspaceId: null, parentAgentId: null, provider: "codex", cwd: "/tmp", title: "Local Codex", background: false, metadata: {} },
          turnId: "turn-1",
          outcome: { kind: "failed", error: { code: "RATE_LIMIT", message: "Quota exceeded" } },
        },
        { paseo: {} },
      );

      const snap = tracker.snapshot();
      assert.equal(snap.liveSessions["srv-mac:ag-local"]?.status, "error");
      assert.equal(snap.liveSessions["srv-mac:ag-local"]?.lastError, "RATE_LIMIT: Quota exceeded");
      assert.equal(snap.goals[0].recovery.pendingCheck?.reason, "session_failed");
      assert.equal(snap.goals[0].recovery.pendingCheck?.summary, "RATE_LIMIT: Quota exceeded");
      assert.equal(notifications.length, 1);
    } finally {
      unregister();
      await tracker.dispose();
    }
  });
});
