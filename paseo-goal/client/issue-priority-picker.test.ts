import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { goalSchema } from "../shared/contracts.ts";
import { getIssuePriority, ISSUE_PRIORITIES } from "../shared/priority.ts";

function mountPicker(config: { width?: number; height?: number; x?: number; y?: number } = {}) {
  const slots: any[] = [];
  let cursor = 0;
  let nodes: any[] = [];
  let stopped = 0;
  const patches: any[] = [];
  const errors: string[] = [];
  const props = {
    goal: goalSchema.parse({ id: '["remote","one"]', title: "One", priority: 3, createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" }),
    busy: false, compact: false, colors: { foregroundMuted: "muted" }, palette: {},
    onPatchGoal: async (patch: any) => { patches.push(patch); },
  };
  const element = (type: string, props: any) => ({ type, props });
  const exports: Record<string, any> = {};
  const source = ts.transpileModule(readFileSync(new URL("./issue-priority-picker.tsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  runInNewContext(source, {
    exports, Error,
    require(id: string) {
      if (id === "react") return {
        useState(initial: any) {
          const index = cursor++;
          if (!(index in slots)) slots[index] = initial;
          return [slots[index], (next: any) => { slots[index] = next; }];
        },
        useRef(initial: any) {
          const index = cursor++;
          if (!(index in slots)) slots[index] = { current: initial };
          return slots[index];
        },
      };
      if (id === "react/jsx-runtime") return { jsx: element, jsxs: element };
      if (id === "react-native") return { Modal: "Modal", Pressable: "Pressable", Text: "Text", View: "View", useWindowDimensions: () => ({ width: config.width ?? 1200, height: config.height ?? 800 }) };
      if (id === "@getpaseo/plugin/client/ui") return { Icon: "Icon", ScrollView: "ScrollView", useToast: () => ({ error: (message: string) => errors.push(message) }) };
      if (id === "../shared/priority") return { getIssuePriority, ISSUE_PRIORITIES };
      if (id === "./theme") return { hairline: () => 1 };
      throw new Error(`Unexpected import ${id}`);
    },
  });
  function render() {
    cursor = 0;
    nodes = [];
    function visit(node: any) {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node?.props) {
        nodes.push(node);
        if (node.props.ref) node.props.ref.current = {
          measureInWindow: (callback: (...args: number[]) => void) => callback(config.x ?? 80, config.y ?? 120, 22, 22),
        };
        visit(node.props.children);
      }
    }
    visit(exports.IssuePriorityPicker(props));
  }
  function find(label: string) {
    const node = nodes.find((node) => node.props.accessibilityLabel === label);
    assert.ok(node, `Missing ${label}`);
    return node.props;
  }
  const event = { stopPropagation() { stopped++; } };
  const trigger = () => find(`设置 One 的优先级：${getIssuePriority(props.goal.priority).label}`);
  const modal = () => nodes.find((node) => node.type === "Modal");
  function open() { trigger().onPress(event); render(); }
  async function choose(label: string) { await find(`优先级：${label}`).onPress(event); render(); }
  render();
  return { props, patches, errors, nodes: () => nodes, render, find, trigger, modal, open, choose, event, get stopped() { return stopped; } };
}

describe("issue list priority picker", () => {
  it("treats missing and invalid cached priorities as unset and still allows editing", async () => {
    for (const priority of [undefined, null, -1, 5, 1.5, "2"]) {
      const view = mountPicker();
      view.props.goal = { ...view.props.goal, priority } as unknown as typeof view.props.goal;
      view.render();
      assert.equal(view.trigger().children.props.icon, ISSUE_PRIORITIES[0].icon);
      view.open();
      assert.equal(view.find("优先级：未设置").accessibilityState.selected, true);
      await view.choose("高");
      assert.equal(view.patches[0].priority, 2);
    }
  });

  it("shows all priorities with themed icons and the current selection", () => {
    const view = mountPicker();
    view.open();
    for (const item of ISSUE_PRIORITIES) {
      const option = view.find(`优先级：${item.label}`);
      assert.equal(option.accessibilityState.selected, item.value === 3);
      assert.equal(option.children[0].props.icon, item.icon);
      assert.equal(option.children[0].props.color, "muted");
    }
    assert.equal(view.stopped, 1);
  });

  it("saves each new priority including unset, preserves the fleet ID, and closes", async () => {
    for (const item of ISSUE_PRIORITIES.filter((item) => item.value !== 3)) {
      const view = mountPicker();
      view.open();
      await view.choose(item.label);
      assert.equal(view.patches.length, 1);
      assert.equal(view.patches[0].id, view.props.goal.id);
      assert.equal(view.patches[0].priority, item.value);
      assert.equal(view.modal(), undefined);
      assert.equal(view.stopped, 2);
    }
  });

  it("closes without saving when the current priority is chosen or dismissed", async () => {
    const view = mountPicker();
    view.open();
    await view.choose("中");
    assert.equal(view.patches.length, 0);
    assert.equal(view.modal(), undefined);
    view.open();
    view.modal().props.onRequestClose();
    view.render();
    assert.equal(view.modal(), undefined);
    view.open();
    view.find("关闭优先级选项").onPress(view.event);
    view.render();
    assert.equal(view.modal(), undefined);
  });

  it("disables archived issues and blocks busy changes", async () => {
    const view = mountPicker();
    view.props.goal.archivedAt = "2026-12-10T00:00:00Z";
    view.render();
    assert.equal(view.trigger().disabled, true);
    view.open();
    assert.equal(view.modal(), undefined);
    view.props.goal.archivedAt = null;
    view.render();
    view.open();
    view.props.busy = true;
    view.render();
    assert.equal(view.find("优先级：高").disabled, true);
    await view.choose("高");
    assert.equal(view.patches.length, 0);
  });

  it("blocks duplicate saves and keeps failures open for retry", async () => {
    const view = mountPicker();
    let reject!: (error: Error) => void;
    view.props.onPatchGoal = (patch: any) => {
      view.patches.push(patch);
      return new Promise<void>((_resolve, fail) => { reject = fail; });
    };
    view.open();
    const press = view.find("优先级：高").onPress;
    const pending = press(view.event);
    await press(view.event);
    assert.equal(view.patches.length, 1);
    view.render();
    assert.equal(view.find("优先级：低").disabled, true);
    reject(new Error("主机离线"));
    await pending;
    view.render();
    assert.deepEqual(view.errors, ["主机离线"]);
    assert.ok(view.modal());
    assert.equal(view.find("优先级：高").disabled, false);
    view.props.onPatchGoal = async (patch: any) => { view.patches.push(patch); };
    view.render();
    await view.choose("高");
    assert.equal(view.modal(), undefined);
    assert.equal(view.patches.length, 2);
  });

  it("keeps the menu within a compact viewport near the bottom right", () => {
    const view = mountPicker({ width: 320, height: 400, x: 300, y: 380 });
    view.open();
    const menu = view.nodes().find((node) => node.props.style?.width === 220).props.style;
    assert.ok(menu.left >= 12);
    assert.ok(menu.left + menu.width <= 308);
    assert.ok(menu.top + 240 <= 388);
  });
});
