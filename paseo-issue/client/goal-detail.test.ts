import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { boundSessionSchema, goalSchema, liveSessionSchema, type Goal, type LiveSession } from "../shared/contracts.ts";
import * as health from "../shared/health.ts";
import * as deadline from "../shared/deadline.ts";
import * as computation from "../shared/computation.ts";
import * as labels from "../shared/labels.ts";
import * as priority from "../shared/priority.ts";
import * as linearViewModel from "./linear-view-model.ts";
import * as subIssueBinding from "./sub-issue-binding.ts";

// Exercise the real component's handlers and effect dependencies without a native UI runtime.
function mountDetail(description: string, options?: { compact?: boolean; embeddedInInbox?: boolean; goal?: Partial<Goal>; autoOpenEdit?: boolean; liveSessions?: Record<string, LiveSession>; boundSessions?: Goal["sessions"]; onRefreshSessions?: () => void; allGoals?: Goal[]; patchResult?: () => Promise<unknown> }) {
  const require = createRequire(import.meta.url);
  const slots: any[] = [];
  let cursor = 0;
  let pending: Array<() => void> = [];
  let changed = false;
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (next: unknown) => {
        const value = typeof next === "function" ? next(slots[index]) : next;
        if (!Object.is(value, slots[index])) changed = true;
        slots[index] = value;
      }];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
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
    runInNewContext(source, { exports: module.exports, module, Error, require: (id: string) => {
      if (id === "react") return react;
      if (id === "react-native") return native;
      if (id === "@getpaseo/plugin/client/ui") return { ...native, Icon: "Icon", TextInput: "TextInput", Markdown: "Markdown", ScrollView: "ScrollView", useToast: () => ({}) };
      if (id === "../shared/health") return health;
      if (id === "../shared/deadline") return deadline;
      if (id === "../shared/computation") return computation;
      if (id === "../shared/labels") return labels;
      if (id === "../shared/priority") return priority;
      if (id === "./theme") return load("./theme.ts");
      if (id === "./linear-view-model") return linearViewModel;
      if (id === "./sub-issue-binding") return subIssueBinding;
      if (id === "./web") {
        return {
          ShimmerText: "ShimmerText",
          useWebEscapeKey: () => {},
          extractEventModifiers: () => ({ shiftKey: false, metaKey: false, ctrlKey: false }),
          borderlessInputStyle: () => ({}),
        };
      }
      if (["./primitives", "./key-results", "./computation-tasks", "./goal-timeline"].includes(id)) return components;
      return require(id);
    } });
    return module.exports;
  }
  const { GoalDetail } = load("./goal-detail.tsx");
  let goal = goalSchema.parse({ id: "goal", title: "Goal", description, sessions: options?.boundSessions, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z", ...options?.goal });
  const patches: any[] = [];
  const createdChildren: Array<{ parentId: string; title: string }> = [];
  let nodes: any[] = [];
  function render() {
    for (let pass = 0; pass < 20; pass++) {
      cursor = 0;
      pending = [];
      changed = false;
      const nowMs = Date.parse("2026-12-07T00:00:00Z");
      const allGoals = [goal, ...(options?.allGoals ?? [])];
      const tree = GoalDetail({ goal, allGoals, embeddedInInbox: options?.embeddedInInbox, radar: health.evaluateGoalRadar(allGoals, options?.liveSessions ?? {}, nowMs), liveSessions: options?.liveSessions ?? {}, hosts: [], compact: options?.compact ?? false, nowMs, colors: { foregroundMuted: "#777777", statusDanger: "#ee0000" }, palette: {}, onPatchGoal: async (patch: unknown) => { patches.push(patch); return options?.patchResult?.(); }, onAddSubGoal: async (parentId: string, title: string) => { createdChildren.push({ parentId, title }); }, onRefreshSessions: options?.onRefreshSessions });
      nodes = [];
      function visit(node: any, insidePressable = false) {
        if (Array.isArray(node)) node.forEach((child) => visit(child, insidePressable));
        else if (node && typeof node === "object" && node.props) {
          nodes.push({ ...node, insidePressable });
          visit(node.props.children, insidePressable || node.type === "Pressable");
        }
      }
      visit(tree);
      pending.forEach((effect) => effect());
      if (!changed) return;
    }
    assert.fail("component effects did not settle");
  }
  function find(prop: string, value: unknown) {
    const node = nodes.find((node) => node.props[prop] === value);
    assert.ok(node, `Missing ${prop}=${value}`);
    return node.props;
  }
  render();
  const openEdit = () => {
    find("accessibilityLabel", "点击编辑目标说明").onPress();
    render();
  };
  if (options?.autoOpenEdit !== false) openEdit();
  return {
    render, find, patches, createdChildren, openEdit,
    nodes: () => nodes,
    input: () => find("accessibilityLabel", "目标说明（Markdown）"),
    updateDescription(value: string) { goal = { ...goal, description: value }; render(); },
  };
}

describe("goal description Markdown editing", () => {
  it("records native heartbeat names and last wake outcomes beside bound sessions", () => {
    const now = "2026-12-07T00:00:00Z";
    const live = liveSessionSchema.parse({
      key: "local:agent", serverId: "local", agentId: "agent", status: "idle",
      nativeHeartbeatsObservedAt: now,
      nativeHeartbeats: [{ id: "heartbeat:ci", name: "检查 CI", startedAt: now, lastWakeAt: now,
        lastRunId: "run", lastTurnId: "turn", lastOutcome: "completed" }],
    });
    const view = mountDetail("", { autoOpenEdit: false, liveSessions: { [live.key]: live },
      boundSessions: [boundSessionSchema.parse({ serverId: "local", agentId: "agent", boundAt: now })] });
    assert.ok(view.nodes().some((node) => node.type === "Text" && typeof node.props.children === "string" &&
      node.props.children.startsWith("原生心跳 · 检查 CI · 上轮正常结束 · 最近唤醒")));
  });

  it("keeps Enter, consecutive blank lines and whitespace changes until saved", () => {
    const editor = mountDetail("已有内容");
    for (const value of ["已有内容\n", "已有内容\n\n", "已有内容\n\n下一段  "]) {
      editor.input().onChangeText(value);
      editor.render();
      assert.equal(editor.input().value, value);
      editor.find("label", "保存内容");
    }
    editor.input().onBlur();
    assert.equal(editor.patches[0].description, "已有内容\n\n下一段  ");
    editor.updateDescription("已有内容\n\n下一段  ");
    assert.equal(editor.input().value, "已有内容\n\n下一段  ");
  });

  it("keeps the first newline in an empty description and restores persisted text on cancel", () => {
    const editor = mountDetail("");
    editor.input().onChangeText("\n");
    editor.render();
    assert.equal(editor.input().value, "\n");
    editor.find("label", "取消").onPress();
    editor.render();
    assert.equal(editor.input().value, "");
    editor.input().onBlur();
    assert.equal(editor.patches.length, 0);
    editor.updateDescription("来自服务器\n");
    editor.openEdit();
    assert.equal(editor.input().value, "来自服务器\n");
  });

  it("renders quick property pills, toggles properties card, and edits Markdown cleanly in compact mode", () => {
    const mobileEditor = mountDetail("移动端正文", { compact: true });
    mobileEditor.find("accessibilityLabel", "切换属性详情").onPress();
    mobileEditor.render();
    mobileEditor.find("accessibilityLabel", "管理标签");
    mobileEditor.input().onChangeText("移动端更新\n");
    mobileEditor.render();
    mobileEditor.find("label", "保存内容");
  });

  it("renders non-empty descriptions with standard Markdown outside Pressable and opens editor via 编辑 button", () => {
    const markdown = "## 标题\n\n- 列表项\n\n[链接](https://paseo.sh)";
    const view = mountDetail(markdown, { autoOpenEdit: false });
    const markdownNode = view.nodes().find((node) => node.type === "Markdown" && node.props.children === markdown);
    assert.ok(markdownNode, "Expected Markdown node for persisted description");
    assert.equal(markdownNode.insidePressable, false);
    const editBtn = view.find("accessibilityLabel", "点击编辑目标说明");
    assert.equal(editBtn.accessibilityRole, "button");
    view.openEdit();
    assert.equal(view.input().value, markdown);
  });

  it("displays session title first, then branch, host, and latest user message when binding a session", () => {
    const session = liveSessionSchema.parse({
      key: "mac:ag_1",
      serverId: "mac",
      hostLabel: "MacBook-Pro",
      agentId: "ag_1",
      title: "修复 Inbox 排序问题",
      branch: "scrawny-piranha",
      provider: "codex",
      status: "idle",
      lastUserMessage: "请优先展示标题、分支名、主机和最新一次用户消息",
      lastUserMessageAt: "2026-12-07T00:00:00Z",
    });
    let refreshCount = 0;
    const view = mountDetail("正文", {
      autoOpenEdit: false,
      liveSessions: { [session.key]: session },
      onRefreshSessions: () => { refreshCount++; },
    });

    // Open the session bind/dispatch panel
    const assignTrigger = view.find("accessibilityLabel", "绑定或派发会话");
    assignTrigger.onPress();
    view.render();
    assert.equal(refreshCount, 1);

    const row = view.nodes().find((node) => node.props.accessibilityLabel === "绑定会话 修复 Inbox 排序问题");
    assert.ok(row, "Expected bindable session row");

    // Collect rendered Text elements in visual order inside the session row
    const texts: string[] = [];
    const readText = (node: any): string => {
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(readText).join("");
      if (node && typeof node === "object" && node.props) return readText(node.props.children);
      return "";
    };
    const collect = (node: any) => {
      if (Array.isArray(node)) node.forEach(collect);
      else if (node && typeof node === "object" && node.props) {
        if (node.type === "Text") texts.push(readText(node.props.children));
        else collect(node.props.children);
      }
    };
    collect(row);
    const joined = texts.join(" | ");
    const idxTitle = joined.indexOf("修复 Inbox 排序问题");
    const idxBranch = joined.indexOf("scrawny-piranha");
    const idxHost = joined.indexOf("@MacBook-Pro");
    const idxMsg = joined.indexOf("请优先展示标题、分支名、主机和最新一次用户消息");
    assert.ok(idxTitle >= 0 && idxBranch > idxTitle && idxHost > idxBranch && idxMsg > idxHost, `Unexpected order: ${joined}`);
  });
});

describe("binding existing sub-issues in details", () => {
  const candidate = goalSchema.parse({ id: "candidate", identifier: "G-42", title: "Fix Inbox", createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z" });

  it("preserves creating a new child alongside existing-issue binding", () => {
    const view = mountDetail("正文", { autoOpenEdit: false });
    view.find("label", "新建子问题").onPress();
    view.render();
    view.find("placeholder", "输入子问题标题，回车添加…").onChangeText("New child");
    view.render();
    view.find("placeholder", "输入子问题标题，回车添加…").onSubmitEditing();
    assert.deepEqual(view.createdChildren, [{ parentId: "goal", title: "New child" }]);
  });

  it("searches and binds an existing issue from an empty sub-issues section", async () => {
    const view = mountDetail("正文", { autoOpenEdit: false, allGoals: [candidate] });
    view.find("label", "绑定已有问题").onPress();
    view.render();
    view.find("accessibilityLabel", "搜索可绑定的子问题").onChangeText("G-42");
    view.render();
    view.find("accessibilityLabel", "绑定子问题 G-42 Fix Inbox").onPress();
    view.render();
    assert.equal(view.find("accessibilityLabel", "绑定子问题 G-42 Fix Inbox").disabled, true);
    await new Promise((resolve) => setImmediate(resolve));
    view.render();
    assert.equal(view.patches.length, 1);
    assert.equal(view.patches[0].id, "candidate");
    assert.equal(view.patches[0].parentId, "goal");
    assert.equal(view.nodes().some((node) => node.props.accessibilityLabel === "搜索可绑定的子问题"), false);
  });

  it("keeps the picker open and reports a rejected save", async () => {
    const view = mountDetail("正文", { autoOpenEdit: false, allGoals: [candidate], patchResult: async () => false });
    view.find("label", "绑定已有问题").onPress();
    view.render();
    view.find("accessibilityLabel", "绑定子问题 G-42 Fix Inbox").onPress();
    await new Promise((resolve) => setImmediate(resolve));
    view.render();
    assert.equal(view.find("accessibilityRole", "alert").children, "绑定失败，请重试");
    assert.equal(view.find("accessibilityLabel", "绑定子问题 G-42 Fix Inbox").disabled, false);
  });

  it("reports thrown save errors without an unhandled rejection", async () => {
    const view = mountDetail("正文", { autoOpenEdit: false, allGoals: [candidate], patchResult: async () => { throw new Error("Host unavailable"); } });
    view.find("label", "绑定已有问题").onPress();
    view.render();
    view.find("accessibilityLabel", "绑定子问题 G-42 Fix Inbox").onPress();
    await new Promise((resolve) => setImmediate(resolve));
    view.render();
    assert.match(view.find("accessibilityRole", "alert").children, /Host unavailable/);
  });
});

describe("issue priority in details", () => {
  it("renders each priority SVG with the theme's muted color through the SDK icon prop", () => {
    const view = mountDetail("正文", { autoOpenEdit: false });
    view.find("accessibilityLabel", "设置优先级").onPress();
    view.render();
    for (const { icon } of priority.ISSUE_PRIORITIES) {
      const rendered = view.nodes().filter((node) => node.type === "Icon" && node.props.icon === icon);
      assert.ok(rendered.length > 0);
      assert.ok(rendered.every((node) => node.props.color === "#777777" && node.props.name === undefined));
    }
  });

  it("sets a priority through the properties picker", async () => {
    const view = mountDetail("正文", { autoOpenEdit: false });
    view.find("accessibilityLabel", "设置优先级").onPress();
    view.render();
    await view.find("accessibilityLabel", "优先级：高").onPress();
    view.render();
    assert.equal(view.patches[0].id, "goal");
    assert.equal(view.patches[0].priority, 2);
    assert.equal(view.nodes().some((node) => node.props.accessibilityLabel === "优先级：高"), false);
  });

  it("opens only the priority picker from the compact quick properties pill without expanding the full sidebar", () => {
    const view = mountDetail("正文", { autoOpenEdit: false, compact: true });
    view.find("accessibilityLabel", "快捷设置优先级").onPress();
    view.render();
    view.find("accessibilityLabel", "优先级：紧急");
    view.find("accessibilityLabel", "优先级：未设置");
    assert.equal(view.nodes().some((node) => node.props.accessibilityLabel === "管理标签"), false);
  });

  it("uses tap-to-edit title and omits duplicate sidebar toggle in compact topbar", () => {
    const view = mountDetail("正文", { autoOpenEdit: false, compact: true });
    assert.equal(view.nodes().some((node) => node.props.accessibilityLabel === "显示或隐藏属性栏"), false);
    const titleBtn = view.find("accessibilityLabel", "点击编辑标题");
    titleBtn.onPress();
    view.render();
    const titleInput = view.find("placeholder", "输入问题标题…");
    assert.equal(titleInput.value, "Goal");
  });
});


describe("issue identifiers in details", () => {
  for (const compact of [false, true]) {
    for (const embeddedInInbox of [false, true]) {
      it(`hides identifiers in ${compact ? "compact" : "desktop"} ${embeddedInInbox ? "Inbox" : "standalone"} details and hierarchy`, () => {
        const related = (id: string, identifier: string, extra: Partial<Goal> = {}) => goalSchema.parse({
          id, identifier, title: `${id} title`, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z", ...extra,
        });
        const view = mountDetail("正文", {
          autoOpenEdit: false, compact, embeddedInInbox,
          goal: { identifier: "G-1", parentId: "parent", dependencies: ["dependency"] },
          allGoals: [related("parent", "G-2"), related("child", "G-3", { parentId: "goal" }), related("dependency", "G-4"), related("downstream", "G-5", { dependencies: ["goal"] })],
        });
        const texts = view.nodes().filter((node) => node.type === "Text").map((node) => JSON.stringify(node.props.children)).join(" ");
        assert.doesNotMatch(texts, /G-[1-5]/);
        assert.match(texts, /parent title/);
        assert.match(texts, /child title/);
        if (!compact && !embeddedInInbox) view.find("accessibilityLabel", "复制编号 G-1");
      });
    }
  }

  it("searches sub-issues by identifier while showing their titles", () => {
    const candidate = goalSchema.parse({ id: "candidate", identifier: "G-42", title: "Fix Inbox", createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z" });
    const view = mountDetail("正文", { autoOpenEdit: false, allGoals: [candidate] });
    view.find("label", "绑定已有问题").onPress();
    view.render();
    view.find("accessibilityLabel", "搜索可绑定的子问题").onChangeText("G-42");
    view.render();
    view.find("accessibilityLabel", "绑定子问题 G-42 Fix Inbox");
    const texts = view.nodes().filter((node) => node.type === "Text").map((node) => JSON.stringify(node.props.children)).join(" ");
    assert.match(texts, /Fix Inbox/);
    assert.doesNotMatch(texts, /G-42/);
  });
});
