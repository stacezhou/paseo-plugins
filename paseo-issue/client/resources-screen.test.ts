import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { goalSchema } from "../shared/contracts.ts";
import * as resources from "../shared/resources.ts";
import { goalKey, goalOwner } from "./fleet-store.ts";

const NOW = "2026-12-12T00:00:00Z";
const resource = (extra: Record<string, unknown> = {}) => resources.resourceDefinitionSchema.parse({
  id: "gpu", name: "GPU", kind: "capacity", capacity: 2, unit: "卡", createdAt: NOW, updatedAt: NOW, ...extra,
});
const lease = (id: string, status: string, extra: Record<string, unknown> = {}) => resources.resourceLeaseSchema.parse({
  id, issueId: "goal", ownerType: "job", ownerId: id, title: id, resourceId: "gpu", amount: 1, status,
  createdAt: NOW, updatedAt: NOW, ...extra,
});
const proposal = (id: string, severity: string) => resources.resourceProposalSchema.parse({
  id, type: "disk_warning", severity, title: id, summary: `${id} summary`, dedupeKey: id,
  options: [{ id: "dismiss", label: `忽略 ${id}`, action: "dismiss" }], createdAt: NOW, updatedAt: NOW,
});

function mount(component = "ResourcesScreen", partial: Partial<resources.ResourceSnapshot> = {}) {
  const slots: any[] = [];
  let cursor = 0;
  let nodes: any[] = [];
  let effects: Array<() => void> = [];
  let changed = false;
  const state = { hostId: "host", snapshot: resources.resourceSnapshotSchema.parse({
    resources: [resource()], probes: {}, leases: [], queueOrder: {}, samples: [], proposals: [], speculativeBranches: [], updatedAt: NOW, ...partial,
  }), error: null };
  const calls: Array<{ name: string; input: any }> = [];
  const toasts: string[] = [];
  const handlers: Record<string, (input?: any) => Promise<unknown>> = {};
  const actionNames = ["refreshResourcesAction", "removeResourceAction", "resolveProposalAction", "saveResourceAction", "startSpeculativeAction", "transitionLeaseAction", "updateSpeculativeAction"];
  const actions = Object.fromEntries(actionNames.map((name) => [name, async (input: unknown) => {
    calls.push({ name, input });
    return handlers[name]?.(input) ?? state.snapshot;
  }]));
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (next: unknown) => { const value = typeof next === "function" ? next(slots[index]) : next; if (!Object.is(value, slots[index])) changed = true; slots[index] = value; }];
    },
    useMemo: (fn: () => unknown) => fn(),
    useEffect(effect: () => void, deps: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) effects.push(effect);
      slots[index] = deps;
    },
    useRef(initial: unknown) { const index = cursor++; return slots[index] ??= { current: initial }; },
  };
  const exports: Record<string, any> = {};
  const element = (type: string, props: any, key?: unknown) => ({ type, props, key });
  const source = ts.transpileModule(readFileSync(new URL("./resources-screen.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  runInNewContext(source, { exports, Error, require(id: string) {
    if (id === "react") return react;
    if (id === "react/jsx-runtime") return { jsx: element, jsxs: element };
    if (id === "react-native") return { Pressable: "Pressable", Text: "Text", View: "View" };
    if (id === "@getpaseo/plugin/client/ui") return { Icon: "Icon", ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({ show: (s: string) => toasts.push(s) }) };
    if (id === "../shared/resources") return resources;
    if (id === "./fleet-store") return { goalOwner };
    if (id === "./primitives") return { ActionBtn: "ActionBtn", MONO_FONT: "monospace" };
    if (id === "./resource-store") return { ...actions, useResourceActions: () => actions, useResourceHostId: () => state.hostId, useResourceStore: () => state };
    if (id === "./theme") return { hairline: () => 1 };
    throw Error(`Unexpected import: ${id}`);
  } });
  const goal = goalSchema.parse({ id: goalKey("host", "goal"), identifier: "G-1", title: "Goal title", createdAt: NOW, updatedAt: NOW });
  const props = { goals: [goal], colors: { foreground: "black", foregroundMuted: "gray", statusDanger: "red", statusWarning: "orange", statusSuccess: "green", accent: "blue" }, palette: {}, onOpenResources() {} };
  function render() {
    for (let pass = 0; pass < 10; pass++) {
    cursor = 0;
    nodes = [];
    effects = [];
    changed = false;
    function visit(node: any) {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node?.props) { nodes.push(node); visit(node.props.children); }
    }
    visit(exports[component](props));
    effects.forEach((effect) => effect());
    if (!changed) return;
    }
    assert.fail("resource component effects did not settle");
  }
  function find(type: string, predicate: (props: any) => boolean) {
    const found = nodes.find((node) => node.type === type && predicate(node.props));
    assert.ok(found, `Missing ${type}`);
    return found.props;
  }
  function text(node: any): string {
    if (Array.isArray(node)) return node.map(text).join("");
    if (node?.props) return text(node.props.children);
    return node == null || typeof node === "boolean" ? "" : String(node);
  }
  function button(label: string) { return find("ActionBtn", (props) => props.label === label); }
  function input(label: string) { return find("TextInput", (props) => props.accessibilityLabel === label); }
  function pressText(label: string) { find("Pressable", (props) => text(props.children) === label).onPress(); render(); }
  async function click(label: string) { button(label).onPress(); await settle(); }
  async function settle() { for (let i = 0; i < 6; i++) await Promise.resolve(); render(); }
  render();
  return { state, calls, toasts, handlers, props, render, nodes: () => nodes, text: () => nodes.filter((n) => n.type === "Text").map((n) => text(n)).join("\n"), find, button, input, pressText, click, settle };
}

describe("resource registration safeguards", () => {
  it("rejects blank capacity, negative safety margin and missing command without mutating resources", async () => {
    const screen = mount();
    await screen.click("+ 注册资源");
    screen.input("资源名称").onChangeText("GPU 2");
    screen.input("资源总量").onChangeText("");
    screen.render();
    await screen.click("确认注册");
    assert.match(screen.text(), /总量必填/);
    assert.equal(screen.calls.length, 0);
    screen.input("资源总量").onChangeText("2");
    screen.input("安全红线").onChangeText("-1");
    screen.render();
    await screen.click("确认注册");
    assert.match(screen.text(), /安全红线必须为非负数字/);
    screen.input("安全红线").onChangeText("0");
    screen.pressText("自定义命令 (JSON)");
    await screen.click("确认注册");
    assert.match(screen.text(), /请填写自定义探测命令/);
    assert.equal(screen.calls.length, 0);
    screen.input("自定义探测命令").onChangeText("echo '{}'");
    screen.render();
    await screen.click("确认注册");
    assert.equal(screen.calls.at(-1)?.name, "saveResourceAction");
  });

  it("provides names for every form input and constrains the narrow exploration heading", async () => {
    const screen = mount();
    await screen.click("+ 注册资源");
    await screen.click("+ 发起分支探索");
    assert.ok(screen.nodes().filter((n) => n.type === "TextInput").every((n) => Boolean(n.props.accessibilityLabel)));
    assert.ok(screen.nodes().some((n) => n.type === "View" && n.props.style?.flexShrink === 1 && n.props.style?.minWidth === 0));
  });
});

describe("resource actions", () => {
  it("requires confirmation with lease counts and disables duplicate deletion while pending", async () => {
    const screen = mount("ResourcesScreen", { leases: [lease("active", "active"), lease("queued", "queued")] });
    screen.find("Pressable", (p) => p.accessibilityLabel === "移除资源 GPU").onPress();
    screen.render();
    assert.equal(screen.calls.length, 0);
    assert.match(screen.text(), /活跃 1.*排队 1/);
    let finish!: () => void;
    screen.handlers.removeResourceAction = () => new Promise<void>((resolve) => { finish = resolve; });
    screen.button("确认移除").onPress();
    screen.render();
    assert.equal(screen.button("确认移除").disabled, true);
    assert.equal(screen.find("Pressable", (p) => p.accessibilityLabel === "移除资源 GPU").disabled, true);
    finish();
    await screen.settle();
    assert.equal(screen.calls[0].name, "removeResourceAction");
  });

  it("disables spilling without a nonblank target and shows the reason", () => {
    const screen = mount("ResourcesScreen", { leases: [lease("active", "active", { yieldMode: "spill" })] });
    assert.equal(screen.button("转存慢盘").disabled, true);
    assert.match(screen.text(), /未配置慢盘转存目标/);
    const configured = mount("ResourcesScreen", {
      resources: [resource({ spillTarget: "/slow-disk" })],
      leases: [lease("active", "active", { yieldMode: "spill" })],
    });
    assert.equal(Boolean(configured.button("转存慢盘").disabled), false);
  });

  it("shows unknown capacity and a retry action in both cards and strip when probes fail", async () => {
    const partial = { resources: [resource({ probe: { type: "command", command: "false" } })], probes: { gpu: { total: 2, available: 2, sampledAt: NOW, error: "probe failed" } } };
    const screen = mount("ResourcesScreen", partial);
    assert.match(screen.text(), /探针异常 · 容量未知/);
    await screen.click("重试探针");
    assert.equal(screen.calls[0].name, "refreshResourcesAction");
    screen.state.snapshot = { ...screen.state.snapshot, probes: { gpu: { total: 2, available: 1, sampledAt: NOW } } };
    screen.render();
    assert.doesNotMatch(screen.text(), /容量未知/);
    assert.match(screen.text(), /可用 1 \/ 2/);
    const strip = mount("ResourceStrip", partial);
    assert.match(strip.text(), /探针异常 · 容量未知/);
    await strip.click("重试探针");
    assert.equal(strip.calls[0].name, "refreshResourcesAction");
  });

  it("selects an existing fleet issue and submits its local id", async () => {
    const screen = mount();
    await screen.click("+ 发起分支探索");
    assert.match(screen.text(), /G-1 · Goal title/);
    assert.equal(screen.nodes().some((n) => n.type === "TextInput" && n.props.accessibilityLabel === "关联 Issue ID"), false);
    screen.input("探索标题").onChangeText("Explore");
    screen.input("探索假设").onChangeText("Hypothesis");
    screen.input("探索预算上限（分钟）").onChangeText("1");
    screen.render();
    await screen.click("登记只读探索");
    assert.equal(screen.calls[0]?.input.issueId, "goal");
    assert.equal(screen.calls[0]?.input.budgetCap.maxDurationMin, 1);
    assert.ok(screen.toasts.some((t) => t.includes("不会自动创建 worktree")));
  });

  it("rejects invalid exploration budgets instead of silently substituting a duration", async () => {
    const screen = mount();
    await screen.click("+ 发起分支探索");
    screen.input("探索标题").onChangeText("Explore");
    screen.input("探索假设").onChangeText("Hypothesis");
    for (const value of ["", "-1", "not-a-number", "1441"]) {
      screen.input("探索预算上限（分钟）").onChangeText(value);
      screen.render();
      await screen.click("登记只读探索");
    }
    assert.equal(screen.calls.length, 0);
    assert.equal(screen.toasts.filter((s) => s.includes("1–1440")).length, 4);
  });

  it("clears stale deletion confirmation when the resource disappears", async () => {
    const screen = mount();
    screen.find("Pressable", (p) => p.accessibilityLabel === "移除资源 GPU").onPress();
    screen.render();
    await screen.click("取消移除");
    assert.equal(screen.calls.length, 0);
    screen.find("Pressable", (p) => p.accessibilityLabel === "移除资源 GPU").onPress();
    screen.render();
    screen.state.snapshot = { ...screen.state.snapshot, resources: [] };
    screen.render();
    screen.state.snapshot = { ...screen.state.snapshot, resources: [resource()] };
    screen.render();
    assert.equal(screen.nodes().some((n) => n.type === "ActionBtn" && n.props.label === "确认移除"), false);
  });

  it("filters foreign Host issues and resets an old selection on Host changes", async () => {
    const screen = mount();
    screen.props.goals.push(goalSchema.parse({ id: goalKey("other", "other-goal"), identifier: "G-2", title: "Other Host", createdAt: NOW, updatedAt: NOW }));
    await screen.click("+ 发起分支探索");
    assert.doesNotMatch(screen.text(), /Other Host/);
    screen.find("Pressable", (p) => p.accessibilityLabel === "关联 Issue G-1 · Goal title").onPress();
    screen.state.hostId = "other";
    screen.render();
    await screen.click("+ 发起分支探索");
    assert.match(screen.text(), /G-2 · Other Host/);
    assert.doesNotMatch(screen.text(), /G-1 · Goal title/);
    screen.input("探索标题").onChangeText("Explore");
    screen.input("探索假设").onChangeText("Hypothesis");
    screen.render();
    await screen.click("登记只读探索");
    assert.equal(screen.calls[0]?.input.issueId, "other-goal");
  });
});

describe("resource action accessibility", () => {
  it("renders ActionBtn as a named button with disabled semantics", () => {
    const exports: Record<string, any> = {};
    const element = (type: string, props: any) => ({ type, props });
    const source = ts.transpileModule(readFileSync(new URL("./primitives.tsx", import.meta.url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    }).outputText;
    runInNewContext(source, { exports, require(id: string) {
      if (id === "react/jsx-runtime") return { jsx: element, jsxs: element };
      if (id === "react-native") return { Platform: { OS: "web" }, Pressable: "Pressable", Text: "Text", View: "View" };
      return {};
    } });
    const button = exports.ActionBtn({ label: "确认移除", colors: {}, palette: {}, disabled: true, onPress() {} });
    assert.equal(button.props.accessibilityRole, "button");
    assert.equal(button.props.accessibilityState.disabled, true);
    assert.equal(button.props.disabled, true);
    assert.equal(button.props.children.at(-1).props.children, "确认移除");
  });
});

describe("Inbox resource proposals", () => {
  it("previews one complete highest-severity card, with a compact inline toggle and scrollable expansion", async () => {
    const screen = mount("ResourceProposalsBanner", { proposals: [proposal("info", "info"), proposal("warning", "warning"), proposal("critical", "critical")] });
    assert.deepEqual(screen.nodes().filter((n) => n.type === "ActionBtn" && n.props.label.startsWith("忽略")).map((n) => n.props.label), ["忽略 critical"]);
    assert.ok(!screen.nodes().some((n) => n.type === "ScrollView"));
    const header = screen.nodes().find((n) => n.type === "View" && n.props.style.flexDirection === "row" &&
      n.props.children?.some((child: any) => child?.type === "ActionBtn" && child.props.label === "展开全部 (3)"));
    assert.ok(header?.props.children.some((child: any) => child?.type === "Text"));
    assert.equal(header.props.style.justifyContent, "space-between");
    assert.equal(screen.button("展开全部 (3)").size, "xs");
    assert.ok(screen.nodes().some((n) => n.type === "Text" && n.props.numberOfLines === 1));
    await screen.click("展开全部 (3)");
    assert.equal(screen.nodes().filter((n) => n.type === "ActionBtn" && n.props.label.startsWith("忽略")).length, 3);
    assert.ok(screen.nodes().some((n) => n.type === "ScrollView" && n.props.style.maxHeight === 220));
    await screen.click("收起");
    assert.equal(screen.nodes().filter((n) => n.type === "ActionBtn" && n.props.label.startsWith("忽略")).length, 1);
    assert.ok(!screen.nodes().some((n) => n.type === "ScrollView"));
  });

  it("refreshes after success and retains proposals with visible feedback on RPC failure", async () => {
    const screen = mount("ResourceProposalsBanner", { proposals: [proposal("critical", "critical")] });
    screen.handlers.resolveProposalAction = async () => { throw new Error("RPC unavailable"); };
    await screen.click("忽略 critical");
    assert.ok(screen.toasts.includes("RPC unavailable"));
    assert.ok(screen.button("忽略 critical"));
    screen.handlers.resolveProposalAction = async () => { screen.state.snapshot.proposals = []; };
    await screen.click("忽略 critical");
    assert.equal(screen.nodes().length, 0);
  });
});
