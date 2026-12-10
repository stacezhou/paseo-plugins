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
});
