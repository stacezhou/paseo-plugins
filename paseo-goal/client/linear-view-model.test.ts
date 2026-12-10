import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalSchema, liveSessionSchema, type Goal, type LiveSession } from "../shared/contracts.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import {
  buildInboxItems,
  computeIssueGroups,
  computeRangeSelection,
  filterBindableSessions,
  getDisplayedIssueIds,
  getGoalOpenAttentions,
  pickPrimarySessions,
  resolveInitialView,
  resolveViewportMode,
  stripMarkdownPreview,
} from "./linear-view-model.ts";

function makeGoal(overrides: Record<string, unknown> & { id: string; title: string }): Goal {
  return goalSchema.parse({
    description: "",
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    ...overrides,
  });
}

function makeLive(overrides: Record<string, unknown> & { serverId: string; agentId: string }): LiveSession {
  return liveSessionSchema.parse({
    key: `${overrides.serverId}:${overrides.agentId}`,
    hostLabel: "MacBook",
    hostOnline: true,
    workspaceId: null,
    workspaceName: null,
    title: "Agent Session",
    provider: "codex",
    status: "idle",
    isRunning: false,
    attentionReason: null,
    pendingPermissionId: null,
    pendingPermissionTitle: null,
    lastActivityAt: "2026-12-08T01:00:00.000Z",
    lastSummary: null,
    ...overrides,
  });
}

describe("linear-view-model", () => {
  it("combines persisted openAttentions with live synthesized attentions without duplicating covered kinds", () => {
    const goal = makeGoal({
      id: '["srv-a","g-1"]',
      identifier: "G-1",
      title: "Fix permission and review",
      status: "in_review",
      sessions: [{ serverId: "srv-a", agentId: "ag-1", hostLabel: "MacBook", role: "primary", boundAt: "2026-12-08T00:00:00.000Z" }],
      recovery: {
        mode: "notify_only",
        maxAttempts: 2,
        attempts: 0,
        pendingCheck: {
          reason: "session_completed_unfinished",
          sessionKey: "srv-a:ag-1",
          sessionTitle: "Codex",
          summary: "会话意外结束",
          at: "2026-12-08T00:50:00.000Z",
        },
        lastNudgeAt: null,
      },
      openAttentions: [
        {
          commentId: "cmt-review-1",
          kind: "review",
          author: { kind: "agent", label: "Codex", serverId: "srv-a", agentId: "ag-1", provider: "codex" },
          snippet: "请验收 PR 结果",
          createdAt: "2026-12-08T00:40:00.000Z",
        },
      ],
    });
    const live = {
      "srv-a:ag-1": makeLive({
        serverId: "srv-a",
        agentId: "ag-1",
        status: "idle",
        attentionReason: "permission",
        pendingPermissionId: "perm-1",
        pendingPermissionTitle: "Run npm test",
      }),
    };
    const archived = makeGoal({
      id: '["srv-a","g-arch"]',
      title: "Archived",
      status: "in_review",
      archivedAt: "2026-12-08T02:00:00.000Z",
    });

    const radar = evaluateGoalRadar([goal, archived], live, Date.parse("2026-12-08T01:10:00.000Z"));
    const items = getGoalOpenAttentions(goal, live, radar);
    assert.deepEqual(
      items.map((x) => `${x.source}:${x.kind}`),
      ["live:permission", "comment:review", "live:session_stopped"],
    );
    // Persisted review prevents duplicate live:review synthesis.
    assert.equal(items.filter((x) => x.kind === "review").length, 1);
    assert.deepEqual(getGoalOpenAttentions(archived, live, radar), []);
  });

  it("orders inbox items by priority (permission -> review -> question -> session_stopped) and recency", () => {
    const qOld = makeGoal({
      id: "g-q-old",
      title: "Older question",
      status: "in_progress",
      openAttentions: [
        { commentId: "c1", kind: "question", author: { kind: "agent", label: "Claude" }, snippet: "old?", createdAt: "2026-12-08T01:00:00.000Z" },
      ],
    });
    const qNew = makeGoal({
      id: "g-q-new",
      title: "Newer question",
      status: "in_progress",
      openAttentions: [
        { commentId: "c2", kind: "question", author: { kind: "agent", label: "Codex" }, snippet: "new?", createdAt: "2026-12-08T03:00:00.000Z" },
      ],
    });
    const rev = makeGoal({
      id: "g-rev",
      title: "In review",
      status: "in_review",
      updatedAt: "2026-12-08T00:30:00.000Z",
    });
    const perm = makeGoal({
      id: "g-perm",
      title: "Needs permission",
      status: "in_progress",
      sessions: [{ serverId: "srv-a", agentId: "ag-1", hostLabel: "Mac", role: "primary", boundAt: "2026-12-08T00:00:00.000Z" }],
    });
    const live = {
      "srv-a:ag-1": makeLive({
        serverId: "srv-a",
        agentId: "ag-1",
        attentionReason: "permission",
        pendingPermissionId: "p-1",
      }),
    };

    const items = buildInboxItems([qOld, qNew, rev, perm], live);
    assert.deepEqual(
      items.map((x) => `${x.goal.id}:${x.kind}`),
      ["g-perm:permission", "g-rev:review", "g-q-new:question", "g-q-old:question"],
    );
  });

  it("computes issue groups across scopes, filters, collapsed groups, and Shift-range selection", () => {
    const rootRev = makeGoal({ id: '["srv-a","g1"]', status: "in_review", title: "Root review", labels: ["bug"] });
    const childRev = makeGoal({ id: '["srv-a","g2"]', status: "in_review", parentId: '["srv-a","g1"]', title: "Child review", labels: ["bug"] });
    const prog = makeGoal({ id: '["srv-b","g3"]', status: "in_progress", title: "In progress on B", labels: ["infra"] });
    const todo = makeGoal({ id: '["srv-a","g4"]', status: "todo", title: "Todo" });
    const done = makeGoal({ id: '["srv-a","g5"]', status: "done", title: "Done" });
    const archived = makeGoal({ id: '["srv-a","g6"]', status: "todo", title: "Archived", archivedAt: "2026-12-08T00:00:00.000Z" });
    const goals = [rootRev, childRev, prog, todo, done, archived];
    const openIds = new Set([rootRev.id, todo.id]);

    const activeGroups = computeIssueGroups(goals, "active", { onlyAttention: false, hostId: null, label: null }, openIds, null);
    assert.deepEqual(activeGroups.map((g) => g.id), ["in_review", "in_progress", "todo"]);
    assert.deepEqual(getDisplayedIssueIds(activeGroups, { in_progress: true }), [rootRev.id, childRev.id, todo.id]);

    const allGroups = computeIssueGroups(goals, "all", { onlyAttention: false, hostId: null, label: null }, openIds, null);
    assert.deepEqual(allGroups.map((g) => g.id), ["in_review", "in_progress", "todo", "done"]);

    const archivedGroups = computeIssueGroups(goals, "archived", { onlyAttention: false, hostId: null, label: null }, openIds, null);
    assert.deepEqual(archivedGroups.map((g) => g.id), ["archived"]);
    assert.deepEqual(archivedGroups[0].items.map((g) => g.id), [archived.id]);

    const filteredHostLabel = computeIssueGroups(goals, "active", { onlyAttention: true, hostId: "srv-a", label: "BUG" }, openIds, null);
    assert.deepEqual(getDisplayedIssueIds(filteredHostLabel, {}), [rootRev.id]);

    const ordered = [rootRev.id, childRev.id, prog.id, todo.id];
    const ranged = computeRangeSelection(ordered, [rootRev.id], rootRev.id, prog.id, true);
    assert.deepEqual(ranged, [rootRev.id, childRev.id, prog.id]);
    assert.deepEqual(computeRangeSelection(ordered, ranged, prog.id, childRev.id, false), [rootRev.id, prog.id]);
  });

  it("resolves responsive viewport breakpoints across phones, narrow splits, desktop, and compactFlag override", () => {
    assert.deepEqual(resolveViewportMode(false, 375), {
      isMobile: true,
      isNarrowPhone: true,
      isDesktopTwoPane: false,
      inboxPaneWidth: 300,
      detailCompactStandalone: true,
      detailCompactInbox: true,
    });
    assert.deepEqual(resolveViewportMode(false, 430), {
      isMobile: true,
      isNarrowPhone: true,
      isDesktopTwoPane: false,
      inboxPaneWidth: 300,
      detailCompactStandalone: true,
      detailCompactInbox: true,
    });
    assert.deepEqual(resolveViewportMode(false, 820), {
      isMobile: false,
      isNarrowPhone: false,
      isDesktopTwoPane: true,
      inboxPaneWidth: 300,
      detailCompactStandalone: false,
      detailCompactInbox: true,
    });
    assert.deepEqual(resolveViewportMode(false, 1280), {
      isMobile: false,
      isNarrowPhone: false,
      isDesktopTwoPane: true,
      inboxPaneWidth: 348,
      detailCompactStandalone: false,
      detailCompactInbox: false,
    });
    assert.deepEqual(resolveViewportMode(true, 1280), {
      isMobile: true,
      isNarrowPhone: false,
      isDesktopTwoPane: false,
      inboxPaneWidth: 348,
      detailCompactStandalone: true,
      detailCompactInbox: true,
    });
  });

  it("strips Markdown syntax into a clean single-line preview for Inbox excerpts", () => {
    const raw = [
      "## 架构设计说明",
      "",
      "> 关键结论：先完成 `schema` 校验，再查看 [设计文档](https://paseo.sh/docs)。",
      "",
      "- **第一项**：*支持* ~~旧字段~~ 迁移",
      "```ts",
      "const secret = 42;",
      "```",
    ].join("\n");
    assert.equal(
      stripMarkdownPreview(raw),
      "架构设计说明 关键结论：先完成 schema 校验，再查看 设计文档。 第一项：支持 旧字段 迁移 const secret = 42;",
    );
    assert.equal(stripMarkdownPreview("   "), "");
  });

  it("defaults to issues when Inbox is empty, prioritizes Inbox when non-empty, and respects initial goal deep link", () => {
    assert.equal(resolveInitialView(0, false), "issues");
    assert.equal(resolveInitialView(1, false), "inbox");
    assert.equal(resolveInitialView(5, false), "inbox");
    assert.equal(resolveInitialView(3, true), "issues");
    assert.equal(resolveInitialView(0, true), "issues");
  });

  it("filters bindable sessions by title, branch, host, or latest user message and sorts by status then recency", () => {
    const live = {
      "h1:a1": liveSessionSchema.parse({
        key: "h1:a1",
        serverId: "h1",
        hostLabel: "MacBook",
        agentId: "a1",
        title: "优化缓存",
        branch: "feat/cache-v2",
        status: "idle",
        lastUserMessage: "帮我检查 Redis 连接池超时",
        lastUserMessageAt: "2026-12-10T09:00:00Z",
      }),
      "h2:a2": liveSessionSchema.parse({
        key: "h2:a2",
        serverId: "h2",
        hostLabel: "GPU-Node",
        agentId: "a2",
        title: "训练脚本",
        branch: "exp/lr-sweep",
        status: "running",
        lastUserMessage: "跑一轮 8 卡基线评测",
        lastUserMessageAt: "2026-12-10T08:00:00Z",
      }),
      "h1:a3": liveSessionSchema.parse({
        key: "h1:a3",
        serverId: "h1",
        hostLabel: "MacBook",
        agentId: "a3",
        title: "更新文档",
        branch: "docs/readme",
        status: "idle",
        lastUserMessage: "补充安装说明",
        lastUserMessageAt: "2026-12-10T10:00:00Z",
      }),
      "h1:bg": liveSessionSchema.parse({
        key: "h1:bg",
        serverId: "h1",
        hostLabel: "MacBook",
        agentId: "bg",
        title: "后台任务",
        status: "running",
        background: true,
      }),
    };
    const bound = [
      {
        serverId: "h1",
        hostLabel: "MacBook",
        agentId: "a3",
        workspaceId: null,
        workspaceName: null,
        title: "更新文档",
        provider: "codex",
        role: "primary" as const,
        boundAt: "2026-12-10T10:00:00Z",
      },
    ];

    // Running comes before idle; background and already-bound are excluded
    assert.deepEqual(
      filterBindableSessions(live, bound, "").map((s) => s.key),
      ["h2:a2", "h1:a1"],
    );
    // Search by branch name
    assert.deepEqual(
      filterBindableSessions(live, bound, "cache-v2").map((s) => s.key),
      ["h1:a1"],
    );
    // Search by latest user message
    assert.deepEqual(
      filterBindableSessions(live, bound, "redis").map((s) => s.key),
      ["h1:a1"],
    );
    // Search by host label
    assert.deepEqual(
      filterBindableSessions(live, bound, "gpu-node").map((s) => s.key),
      ["h2:a2"],
    );
  });

  it("treats active descendant subagents as active overall in pickPrimarySessions, radar, and inbox", () => {
    const goal = makeGoal({
      id: "g-sub",
      identifier: "G-9",
      title: "Subagent active test",
      status: "in_progress",
      sessions: [
        { serverId: "srv-a", agentId: "ag-parent", hostLabel: "MacBook", role: "primary", boundAt: "2026-12-08T00:00:00.000Z" },
      ],
      recovery: {
        mode: "retry_errors",
        maxAttempts: 2,
        attempts: 0,
        lastAttemptAt: null,
        pendingCheck: {
          reason: "session_completed_unfinished",
          sessionKey: "srv-a:ag-parent",
          sessionTitle: "Parent",
          summary: "父会话暂停等待子代理",
          at: "2026-12-08T00:50:00.000Z",
        },
      },
    });
    const live = {
      "srv-a:ag-parent": makeLive({ serverId: "srv-a", agentId: "ag-parent", title: "Parent", status: "idle" }),
      "srv-b:ag-sub": makeLive({
        serverId: "srv-b",
        agentId: "ag-sub",
        hostLabel: "GPU",
        title: "Subagent Worker",
        status: "running",
        parentSessionKey: "srv-a:ag-parent",
      }),
      "srv-b:ag-sub-excluded": makeLive({
        serverId: "srv-b",
        agentId: "ag-sub-excluded",
        title: "Excluded Sub",
        status: "running",
        parentSessionKey: "srv-a:ag-parent",
      }),
    };
    goal.excludedSessions = ["srv-b:ag-sub-excluded"];

    // Whole-goal pickPrimarySessions surfaces running subagent first while respecting excludedSessions
    const sessions = pickPrimarySessions(goal, live);
    assert.deepEqual(
      sessions.map((s) => `${s.bound.agentId}:${s.status}:${s.bound.role}`),
      ["ag-sub:running:subagent", "ag-parent:idle:primary"],
    );

    // Per-session lookup (includeLiveSubagents: false) reflects only the parent's own idle status
    const parentOnly = pickPrimarySessions(goal, live, { includeLiveSubagents: false });
    assert.deepEqual(
      parentOnly.map((s) => `${s.bound.agentId}:${s.status}`),
      ["ag-parent:idle"],
    );

    // Health radar and Inbox both suppress session_stopped while subagent is active
    const radar = evaluateGoalRadar([goal], live, Date.parse("2026-12-08T01:00:00.000Z"));
    assert.equal(radar.get("g-sub")?.ownRunning, 1);
    assert.equal(radar.get("g-sub")?.level, "on_track");
    assert.deepEqual(getGoalOpenAttentions(goal, live, radar), []);
    assert.deepEqual(getGoalOpenAttentions(goal, live), []);

    // When subagent requests permission, Inbox surfaces it with subagent's target IDs
    const permLive = {
      ...live,
      "srv-b:ag-sub": makeLive({
        serverId: "srv-b",
        agentId: "ag-sub",
        title: "Subagent Worker",
        status: "running",
        attentionReason: "permission",
        pendingPermissionId: "perm-99",
        pendingPermissionTitle: "Execute build",
        parentSessionKey: "srv-a:ag-parent",
      }),
    };
    const permInbox = getGoalOpenAttentions(goal, permLive);
    assert.equal(permInbox.length, 1);
    assert.equal(permInbox[0].kind, "permission");
    assert.equal(permInbox[0].source, "live");
    if (permInbox[0].source === "live") {
      assert.equal(permInbox[0].serverId, "srv-b");
      assert.equal(permInbox[0].agentId, "ag-sub");
      assert.equal(permInbox[0].requestId, "perm-99");
    }
  });

  it("surfaces bound live session errors in Inbox with priority, deduplicates session_failed pendingCheck, and respects dismissal", () => {
    const errGoal = makeGoal({
      id: "g-err",
      title: "Bound errored agent",
      status: "in_progress",
      sessions: [
        { serverId: "srv-a", agentId: "ag-err", hostLabel: "MacBook", role: "primary", boundAt: "2026-12-08T00:00:00.000Z" },
        { serverId: "srv-a", agentId: "ag-run", hostLabel: "MacBook", role: "helper", boundAt: "2026-12-08T00:00:00.000Z" },
      ],
    });
    const bothGoal = makeGoal({
      id: "g-both",
      title: "Live error + pendingCheck",
      status: "in_progress",
      sessions: [{ serverId: "srv-a", agentId: "ag-both", hostLabel: "MacBook", role: "primary", boundAt: "2026-12-08T00:00:00.000Z" }],
      recovery: {
        mode: "notify_only",
        maxAttempts: 2,
        attempts: 0,
        lastAttemptAt: null,
        pendingCheck: {
          reason: "session_failed",
          sessionKey: "srv-a:ag-both",
          sessionTitle: "Codex",
          summary: "熔断失败",
          at: "2026-12-08T01:05:00.000Z",
        },
        dismissedErrors: {},
      },
    });
    const pendingOnlyGoal = makeGoal({
      id: "g-pending-fail",
      title: "Pending failed without live error",
      status: "in_progress",
      sessions: [{ serverId: "srv-a", agentId: "ag-idle", hostLabel: "MacBook", role: "primary", boundAt: "2026-12-08T00:00:00.000Z" }],
      recovery: {
        mode: "notify_only",
        maxAttempts: 2,
        attempts: 0,
        lastAttemptAt: null,
        pendingCheck: {
          reason: "session_failed",
          sessionKey: "srv-a:ag-idle",
          sessionTitle: "Claude",
          summary: "Provider crashed",
          at: "2026-12-08T01:02:00.000Z",
        },
        dismissedErrors: {},
      },
    });
    const revGoal = makeGoal({ id: "g-rev", title: "Ready for review", status: "in_review", updatedAt: "2026-12-08T02:00:00.000Z" });
    const doneGoal = makeGoal({
      id: "g-done",
      title: "Done with errored agent",
      status: "done",
      sessions: [{ serverId: "srv-a", agentId: "ag-err", hostLabel: "MacBook", role: "primary", boundAt: "2026-12-08T00:00:00.000Z" }],
    });

    const live: Record<string, LiveSession> = {
      "srv-a:ag-err": makeLive({
        serverId: "srv-a",
        agentId: "ag-err",
        title: "Codex Worker",
        status: "error",
        attentionReason: "error",
        attentionTimestamp: "2026-12-08T01:10:00.000Z",
        lastError: "429 Too Many Requests",
      }),
      "srv-a:ag-run": makeLive({
        serverId: "srv-a",
        agentId: "ag-run",
        title: "Helper",
        status: "running",
      }),
      "srv-a:ag-both": makeLive({
        serverId: "srv-a",
        agentId: "ag-both",
        title: "Codex",
        status: "idle",
        attentionReason: "error",
        attentionTimestamp: "2026-12-08T01:05:00.000Z",
        lastError: "Upstream 502",
      }),
      "srv-a:ag-idle": makeLive({
        serverId: "srv-a",
        agentId: "ag-idle",
        title: "Claude",
        status: "idle",
      }),
    };

    const radar = evaluateGoalRadar([errGoal, bothGoal, pendingOnlyGoal, revGoal, doneGoal], live, Date.parse("2026-12-08T01:15:00.000Z"));
    assert.equal(radar.get("g-err")?.level, "blocker");
    assert.equal(radar.get("g-err")?.ownError, 1);

    // Even though ag-run is actively running on g-err, the errored bound session still appears in Inbox.
    const errItems = getGoalOpenAttentions(errGoal, live, radar);
    assert.equal(errItems.length, 1);
    assert.equal(errItems[0].kind, "session_error");
    assert.equal(errItems[0].snippet, "429 Too Many Requests");

    // Live error + matching session_failed pendingCheck produces a single session_error card (no duplicate session_stopped).
    const bothItems = getGoalOpenAttentions(bothGoal, live, radar);
    assert.deepEqual(bothItems.map((i) => i.kind), ["session_error"]);
    assert.equal(bothItems[0].snippet, "Upstream 502");

    // Done goals are excluded.
    assert.deepEqual(getGoalOpenAttentions(doneGoal, live, radar), []);

    // Priority order: session_error sorts before review.
    const allItems = buildInboxItems([revGoal, pendingOnlyGoal, bothGoal, errGoal, doneGoal], live, radar);
    assert.deepEqual(
      allItems.map((i) => `${i.goal.id}:${i.kind}`),
      ["g-err:session_error", "g-both:session_error", "g-pending-fail:session_error", "g-rev:review"],
    );

    // Dismissing at or after attentionTimestamp hides the error until a newer attentionTimestamp arrives.
    const dismissedGoal: Goal = {
      ...errGoal,
      recovery: { ...errGoal.recovery, dismissedErrors: { "srv-a:ag-err": "2026-12-08T01:10:00.000Z" } },
    };
    assert.deepEqual(getGoalOpenAttentions(dismissedGoal, live), []);

    const newerLive = {
      ...live,
      "srv-a:ag-err": { ...live["srv-a:ag-err"], attentionTimestamp: "2026-12-08T01:20:00.000Z", lastError: "Second crash" },
    };
    const retriggered = getGoalOpenAttentions(dismissedGoal, newerLive);
    assert.equal(retriggered.length, 1);
    assert.equal(retriggered[0].kind, "session_error");
    assert.equal(retriggered[0].snippet, "Second crash");
  });
});
