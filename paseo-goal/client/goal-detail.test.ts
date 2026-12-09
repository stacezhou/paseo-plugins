import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { goalSchema } from "../shared/contracts.ts";
import * as health from "../shared/health.ts";
import * as deadline from "../shared/deadline.ts";
import * as computation from "../shared/computation.ts";
import * as labels from "../shared/labels.ts";

// Exercise the real component's handlers and effect dependencies without a native UI runtime.
function mountDetail(description: string) {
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
    runInNewContext(source, { exports: module.exports, module, require: (id: string) => {
      if (id === "react") return react;
      if (id === "react-native") return native;
      if (id === "@getpaseo/plugin/client/ui") return { ...native, TextInput: "TextInput", Markdown: "Markdown", ScrollView: "ScrollView", useToast: () => ({}) };
      if (id === "../shared/health") return health;
      if (id === "../shared/deadline") return deadline;
      if (id === "../shared/computation") return computation;
      if (id === "../shared/labels") return labels;
      if (id === "./theme") return load("./theme.ts");
      if (["./primitives", "./key-results", "./computation-tasks", "./goal-timeline"].includes(id)) return components;
      return require(id);
    } });
    return module.exports;
  }
  const { GoalDetail } = load("./goal-detail.tsx");
  let goal = goalSchema.parse({ id: "goal", title: "Goal", description, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z" });
  const patches: any[] = [];
  let nodes: any[] = [];
  function render() {
    for (let pass = 0; pass < 20; pass++) {
      cursor = 0;
      pending = [];
      changed = false;
      const nowMs = Date.parse("2026-12-07T00:00:00Z");
      const tree = GoalDetail({ goal, allGoals: [goal], radar: health.evaluateGoalRadar([goal], {}, nowMs), liveSessions: {}, hosts: [], nowMs, colors: {}, palette: {}, onPatchGoal: async (patch: unknown) => { patches.push(patch); } });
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
    assert.fail("component effects did not settle");
  }
  function find(prop: string, value: unknown) {
    const node = nodes.find((node) => node.props[prop] === value);
    assert.ok(node, `Missing ${prop}=${value}`);
    return node.props;
  }
  render();
  find("accessibilityRole", "tab").onPress(); // Open editing for nonempty descriptions.
  render();
  return {
    render, find, patches,
    input: () => find("accessibilityLabel", "目标说明（Markdown）"),
    updateDescription(value: string) { goal = { ...goal, description: value }; render(); },
  };
}

describe("goal description Markdown editing", () => {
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
    assert.equal(editor.input().value, "来自服务器\n");
  });
});
