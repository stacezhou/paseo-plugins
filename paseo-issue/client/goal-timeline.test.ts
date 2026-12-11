import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import type { Goal, GoalActivityEntry, GoalCommentEntry, GoalTimelineListOutput } from "../shared/contracts.ts";
import { goalSchema } from "../shared/contracts.ts";
import * as deadline from "../shared/deadline.ts";
import * as computation from "../shared/computation.ts";
import * as priority from "../shared/priority.ts";
import * as linearViewModel from "./linear-view-model.ts";
import type { LiveInboxItem } from "./linear-view-model.ts";

async function mountTimeline(options?: {
  goal?: Goal;
  entries?: GoalTimelineListOutput["entries"];
  liveAttentions?: LiveInboxItem[];
  onPatchGoal?: (patch: unknown) => Promise<unknown>;
  onDeleteComment?: (goalId: string, entryId: string) => Promise<unknown>;
}) {
  const require = createRequire(import.meta.url);
  const slots: any[] = [];
  let cursor = 0;
  let pending: Array<() => void> = [];
  let changed = false;
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [
        slots[index],
        (next: unknown) => {
          const value = typeof next === "function" ? next(slots[index]) : next;
          if (!Object.is(value, slots[index])) changed = true;
          slots[index] = value;
        },
      ];
    },
    useMemo: (compute: () => unknown) => compute(),
    useEffect(effect: () => void, deps: unknown[]) {
      const index = cursor++;
      if (!slots[index] || deps.some((dep, i) => !Object.is(dep, slots[index][i]))) pending.push(effect);
      slots[index] = deps;
    },
  };
  const components = new Proxy({}, { get: (_target, name) => name });
  const native = { ...components, Text: "Text", View: "View", Pressable: "Pressable", Platform: { OS: "web" }, PixelRatio: { get: () => 1 } };
  function load(name: string): any {
    const module = { exports: {} };
    const source = ts.transpileModule(readFileSync(new URL(name, import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    runInNewContext(source, {
      exports: module.exports,
      module,
      require: (id: string) => {
        if (id === "react") return react;
        if (id === "react-native") return native;
        if (id === "@getpaseo/plugin/client/ui") return { ...native, Icon: "Icon", Markdown: "Markdown", TextInput: "TextInput" };
        if (id === "../shared/deadline") return deadline;
        if (id === "../shared/computation") return computation;
        if (id === "../shared/priority") return priority;
        if (id === "./linear-view-model") return linearViewModel;
        if (id === "./theme") return load("./theme.ts");
        if (id === "./web") return { borderlessInputStyle: () => ({}) };
        if (id === "./primitives") return { ...components, ActionBtn: "ActionBtn", ProviderBadge: "ProviderBadge", MONO_FONT: "monospace" };
        return require(id);
      },
    });
    return module.exports;
  }

  const theme = load("./theme.ts");
  const { GoalTimeline } = load("./goal-timeline.tsx");
  const colors = {
    foreground: "#111827",
    foregroundMuted: "#6b7280",
    surface0: "#ffffff",
    surface1: "#f9fafb",
    surface2: "#f3f4f6",
    border: "#e5e7eb",
    accent: "#6366f1",
    statusSuccess: "#16a34a",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  };
  const palette = theme.buildPalette(colors);
  const goal =
    options?.goal ??
    goalSchema.parse({
      id: "goal_timeline_test",
      issueKey: "PAS-12",
      title: "测试 Timeline Markdown",
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
    });
  const addedComments: any[] = [];
  let nodes: any[] = [];

  function renderOnce() {
    for (let pass = 0; pass < 20; pass++) {
      cursor = 0;
      pending = [];
      changed = false;
      const nowMs = Date.parse("2026-12-07T00:05:00Z");
      const tree = GoalTimeline({
        goal,
        nowMs,
        busy: false,
        colors,
        palette,
        liveAttentions: options?.liveAttentions ?? [],
        onLoadTimeline: async () => ({
          goalId: goal.id,
          totalCount: options?.entries?.length ?? 0,
          entries: options?.entries ?? [],
        }),
        onAddComment: async (input: unknown) => {
          addedComments.push(input);
          return {};
        },
        onResolveAttention: async () => ({}),
        onResumeSession: async () => ({}),
        onPatchGoal: options?.onPatchGoal,
        onDeleteComment: options?.onDeleteComment,
      });
      nodes = [];
      function visit(node: any) {
        if (Array.isArray(node)) node.forEach(visit);
        else if (node && typeof node === "object" && node.props) {
          nodes.push(node);
          visit(node.props.children);
        }
      }
      visit(tree);
      pending.forEach((effect) => effect());
      if (!changed) return;
    }
    assert.fail("timeline component effects did not settle");
  }

  async function flush() {
    renderOnce();
    await Promise.resolve();
    await Promise.resolve();
    renderOnce();
  }

  await flush();
  return {
    nodes: () => nodes,
    addedComments,
    flush,
    renderOnce,
    find(prop: string, value: unknown) {
      const node = nodes.find((n) => n.props[prop] === value);
      assert.ok(node, `Missing ${prop}=${String(value)}`);
      return node.props;
    },
    findAll(prop: string, value: unknown) {
      return nodes.filter((n) => n.props[prop] === value).map((n) => n.props);
    },
  };
}

describe("goal timeline Markdown and inline reply", () => {
  it("renders both persisted comments and live attention cards with standard Markdown", async () => {
    const goal = goalSchema.parse({
      id: "goal_timeline_test",
      issueKey: "PAS-12",
      title: "测试 Timeline Markdown",
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
    });
    const commentMarkdown = "## 进展说明\n\n- 完成 `API` 对接\n- 查看 [文档](https://paseo.sh)";
    const liveMarkdown = "### 审批请求\n\n请确认是否执行 **迁移脚本**";
    const commentEntry: GoalCommentEntry = {
      kind: "comment",
      id: "cmt_1",
      goalId: goal.id,
      createdAt: "2026-12-07T00:01:00Z",
      updatedAt: null,
      body: commentMarkdown,
      author: { kind: "agent", label: "Coder", serverId: "srv_1", agentId: "agt_1", provider: "codex" },
      attention: { kind: "question", status: "open" },
    };
    const liveAttention: LiveInboxItem = {
      key: "live_1",
      source: "live",
      virtualId: "live_1",
      goal,
      kind: "permission",
      status: "open",
      author: { kind: "agent", label: "Runner", serverId: "srv_1", agentId: "agt_2", provider: "claude" },
      snippet: liveMarkdown,
      createdAt: "2026-12-07T00:02:00Z",
      serverId: "srv_1",
      agentId: "agt_2",
      requestId: "req_1",
    };

    const view = await mountTimeline({
      goal,
      entries: [commentEntry],
      liveAttentions: [liveAttention],
    });

    const markdownNodes = view.nodes().filter((n) => n.type === "Markdown").map((n) => n.props.children);
    assert.ok(markdownNodes.includes(commentMarkdown), "Expected persisted comment body rendered via Markdown");
    assert.ok(markdownNodes.includes(liveMarkdown), "Expected live attention snippet rendered via Markdown");
  });

  it("switches into note-only inline reply mode and submits with notifyAgent=false", async () => {
    const goal = goalSchema.parse({
      id: "goal_timeline_test",
      issueKey: "PAS-12",
      title: "测试 Timeline Markdown",
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
    });
    const commentEntry: GoalCommentEntry = {
      kind: "comment",
      id: "cmt_q",
      goalId: goal.id,
      createdAt: "2026-12-07T00:01:00Z",
      updatedAt: null,
      body: "请确认 **上线窗口**",
      author: { kind: "agent", label: "Coder", serverId: "srv_1", agentId: "agt_1", provider: "codex" },
      attention: { kind: "question", status: "open" },
    };

    const view = await mountTimeline({ goal, entries: [commentEntry] });
    view.find("label", "仅留备注").onPress();
    view.renderOnce();

    const replyInput = view.find("placeholder", "仅作为时间线备注记录（不会唤醒空闲 Agent）…");
    replyInput.onChangeText("已记录：**今晚 22:00**");
    view.renderOnce();

    const noteButtons = view.findAll("label", "仅留备注");
    await noteButtons[noteButtons.length - 1].onPress();
    await view.flush();

    assert.equal(view.addedComments.length, 1);
    assert.deepEqual(
      { ...view.addedComments[0] },
      {
        goalId: "goal_timeline_test",
        body: "已记录：**今晚 22:00**",
        nextStatus: undefined,
        replyToId: "cmt_q",
        resolveAttentionId: "cmt_q",
        notifyAgent: false,
      },
    );
  });

  it("renders session_error live cards with retry and dismisses with dismissErrorSessionKey", async () => {
    const goal = goalSchema.parse({
      id: "goal_error_test",
      title: "测试会话报错卡片",
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
    });
    const patches: any[] = [];
    const errorAttention: LiveInboxItem = {
      key: `${goal.id}::live:error:srv_1:agt_err`,
      source: "live",
      virtualId: "live:error:srv_1:agt_err",
      goal,
      kind: "session_error",
      status: "open",
      author: { kind: "agent", label: "Codex", serverId: "srv_1", agentId: "agt_err", provider: "codex" },
      snippet: "API 500 Internal Server Error",
      createdAt: "2026-12-07T00:02:00Z",
      serverId: "srv_1",
      agentId: "agt_err",
    };

    const view = await mountTimeline({
      goal,
      entries: [],
      liveAttentions: [errorAttention],
      onPatchGoal: async (patch) => {
        patches.push(patch);
        return {};
      },
    });

    view.find("label", "重试恢复");
    await view.find("label", "忽略本次提醒").onPress();
    assert.deepEqual(
      patches.map((p) => ({ ...p })),
      [
        {
          id: "goal_error_test",
          clearPendingCheck: true,
          dismissErrorSessionKey: "srv_1:agt_err",
        },
      ],
    );
  });

  it("defaults to comments-only mode and reveals activity entries after switching to all", async () => {
    const goal = goalSchema.parse({
      id: "goal_default_comment_mode",
      title: "测试默认仅评论",
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
    });
    const activityEntry: GoalActivityEntry = {
      kind: "activity",
      id: "act_1",
      goalId: goal.id,
      createdAt: "2026-12-07T00:00:30Z",
      actor: { kind: "human", label: "Alice" },
      event: { type: "created", origin: "manual" },
    };
    const commentEntry: GoalCommentEntry = {
      kind: "comment",
      id: "cmt_only_1",
      goalId: goal.id,
      createdAt: "2026-12-07T00:01:00Z",
      updatedAt: null,
      body: "这是一条评论",
      author: { kind: "human", label: "Alice" },
    };

    const view = await mountTimeline({
      goal,
      entries: [activityEntry, commentEntry],
    });

    const tabs = view.findAll("accessibilityRole", "tab");
    assert.equal(tabs.length, 2);
    assert.equal(tabs[0].accessibilityState?.selected, true);
    assert.equal(tabs[1].accessibilityState?.selected, false);

    const initialTexts = view
      .nodes()
      .filter((n) => n.type === "Text")
      .map((n) => (Array.isArray(n.props.children) ? n.props.children.join("") : String(n.props.children ?? "")));
    assert.ok(!initialTexts.some((t) => t.includes("创建了该目标")), "Activity entry should be hidden by default");
    const markdownNodes = view.nodes().filter((n) => n.type === "Markdown").map((n) => n.props.children);
    assert.ok(markdownNodes.includes("这是一条评论"), "Comment entry should be visible by default");

    tabs[1].onPress();
    view.renderOnce();

    const updatedTabs = view.findAll("accessibilityRole", "tab");
    assert.equal(updatedTabs[0].accessibilityState?.selected, false);
    assert.equal(updatedTabs[1].accessibilityState?.selected, true);

    const allTexts = view
      .nodes()
      .filter((n) => n.type === "Text")
      .map((n) => (Array.isArray(n.props.children) ? n.props.children.join("") : String(n.props.children ?? "")));
    assert.ok(allTexts.some((t) => t.includes("创建了该目标")), "Activity entry should appear after switching to all");
  });

  it("supports inline reply and two-step delete confirmation on normal comments", async () => {
    const goal = goalSchema.parse({
      id: "goal_normal_comment_actions",
      title: "测试普通评论回复与删除确认",
      createdAt: "2026-12-07T00:00:00Z",
      updatedAt: "2026-12-07T00:00:00Z",
    });
    const commentEntry: GoalCommentEntry = {
      kind: "comment",
      id: "cmt_normal_1",
      goalId: goal.id,
      createdAt: "2026-12-07T00:01:00Z",
      updatedAt: null,
      body: "普通进展评论",
      author: { kind: "human", label: "Alice" },
    };
    const deleted: Array<{ goalId: string; entryId: string }> = [];

    const view = await mountTimeline({
      goal,
      entries: [commentEntry],
      onDeleteComment: async (goalId, entryId) => {
        deleted.push({ goalId, entryId });
        return {};
      },
    });

    // Inline reply on normal comment
    view.find("accessibilityLabel", "回复评论").onPress();
    view.renderOnce();
    view.find("placeholder", "仅作为时间线备注记录（不会唤醒空闲 Agent）…").onChangeText("收到，已跟进");
    view.renderOnce();
    await view.find("label", "仅留备注").onPress();
    await view.flush();

    assert.equal(view.addedComments.length, 1);
    assert.equal(view.addedComments[0].replyToId, "cmt_normal_1");
    assert.equal(view.addedComments[0].notifyAgent, false);

    // Two-step delete confirmation
    view.find("accessibilityLabel", "删除评论").onPress();
    view.renderOnce();
    assert.equal(deleted.length, 0);
    await view.find("accessibilityLabel", "确认删除评论").onPress();
    await view.flush();
    assert.deepEqual(deleted, [{ goalId: goal.id, entryId: "cmt_normal_1" }]);
  });
});
