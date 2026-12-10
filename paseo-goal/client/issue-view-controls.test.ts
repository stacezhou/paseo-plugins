import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { goalSchema, type Goal } from "../shared/contracts.ts";
import { ISSUE_PRIORITIES } from "../shared/priority.ts";
import { DEFAULT_INBOX_VIEW, DEFAULT_ISSUE_VIEW, matchesIssueProperties, type IssueViewOptions } from "./issue-view-options.ts";
import type { IssueFilters } from "./linear-view-model.ts";

interface Node {
  type: string;
  props: Record<string, any>;
}

function mountControls(config: {
  inbox?: boolean;
  filters?: IssueFilters;
  kind?: "all" | "human" | "runtime";
  scope?: "all" | "archived";
  width?: number;
  height?: number;
  goals?: Goal[];
} = {}) {
  const slots: any[] = [];
  let cursor = 0;
  let nodes: Node[] = [];
  const measured: string[] = [];
  const filterChanges: IssueFilters[] = [];
  const optionChanges: IssueViewOptions[] = [];
  const kindChanges: string[] = [];
  const scopeChanges: string[] = [];
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = initial;
      return [slots[index], (next: unknown) => {
        slots[index] = typeof next === "function" ? next(slots[index]) : next;
      }];
    },
    useRef(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = { current: initial };
      return slots[index];
    },
    useMemo: (compute: () => unknown) => compute(),
  };
  const native = {
    Modal: "Modal", Pressable: "Pressable", Text: "Text", View: "View",
    useWindowDimensions: () => ({ width: config.width ?? 1200, height: config.height ?? 800 }),
  };
  const element = (type: string, props: Node["props"]) => ({ type, props });
  const exports: Record<string, any> = {};
  const source = ts.transpileModule(
    readFileSync(new URL("./issue-view-controls.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  runInNewContext(source, {
    exports,
    require(id: string) {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return { jsx: element, jsxs: element };
      if (id === "react-native") return native;
      if (id === "@getpaseo/plugin/client/ui") return { Icon: "Icon", ScrollView: "ScrollView", TextInput: "TextInput" };
      if (id === "../shared/priority") return { ISSUE_PRIORITIES };
      if (id === "./theme") return {
        hairline: () => 1,
        STATUS_META: {
          todo: { label: "待启动" }, in_progress: { label: "推进中" },
          in_review: { label: "待人审" }, done: { label: "已完成" },
        },
      };
      throw new Error(`Unexpected import ${id}`);
    },
  });
  const props = {
    inbox: config.inbox,
    goals: config.goals ?? [
      goalSchema.parse({ id: "one", title: "One", status: "todo", priority: 2, labels: ["bug"], createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" }),
      goalSchema.parse({ id: "two", title: "Two", status: "in_progress", priority: 3, labels: ["feature"], createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z" }),
    ],
    liveSessions: {}, hosts: [{ hostId: "mac", label: "Mac" }],
    filters: config.filters ?? { onlyAttention: false, hostId: null, label: null },
    options: { ...(config.inbox ? DEFAULT_INBOX_VIEW : DEFAULT_ISSUE_VIEW) },
    scope: config.scope ?? "all",
    kind: config.kind ?? "all",
    colors: {}, palette: {},
    onFiltersChange(next: IssueFilters) { filterChanges.push(next); props.filters = next; },
    onOptionsChange(next: IssueViewOptions) { optionChanges.push(next); props.options = next; },
    onKindChange: config.inbox ? (kind: "all" | "human" | "runtime") => { kindChanges.push(kind); props.kind = kind; } : undefined,
    onScopeChange: config.inbox ? undefined : (scope: "all" | "archived") => { scopeChanges.push(scope); props.scope = scope; },
  };
  function render() {
    cursor = 0;
    nodes = [];
    function visit(node: any) {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node && typeof node === "object" && node.props) {
        nodes.push(node);
        if (node.props.ref) {
          const button = node.props.children;
          const name = button.props.accessibilityLabel;
          node.props.ref.current = {
            measureInWindow(callback: (x: number, y: number, width: number, height: number) => void) {
              measured.push(name);
              callback(name === "显示选项" ? 964 : 930, 80, 30, 30);
            },
          };
        }
        if (node.type !== "Modal" || node.props.visible) visit(node.props.children);
      }
    }
    visit(exports.IssueViewControls(props));
  }
  function findLabel(label: string) {
    const node = nodes.find((item) => item.props.accessibilityLabel === label);
    assert.ok(node, `Missing accessibilityLabel=${label}`);
    return node.props;
  }
  function row(label: string) {
    const node = nodes.find((item) => item.type === "Pressable" &&
      [item.props.children].flat().some((child: any) => child?.type === "Text" && child.props.style?.flex === 1 && child.props.children === label));
    assert.ok(node, `Missing row ${label}`);
    return node.props;
  }
  function pressRow(label: string) { row(label).onPress(); render(); }
  function pressLabel(label: string) { findLabel(label).onPress(); render(); }
  render();
  return {
    props, nodes: () => nodes, measured, filterChanges, optionChanges, kindChanges, scopeChanges,
    render, findLabel, row, pressRow, pressLabel,
    openFilter: () => pressLabel(`筛选${config.inbox ? " Inbox" : " Issues"}`),
    openDisplay: () => pressLabel("显示选项"),
    modal: () => nodes.find((node) => node.type === "Modal")!.props,
  };
}

describe("issue view control interactions", () => {
  it("renders the Linear priority category and checkbox choices with their matching SVGs", () => {
    const screen = mountControls();
    screen.openFilter();
    const categoryIcon = screen.row("优先级").children.find((child: any) => child?.type === "Icon" && child.props.icon);
    assert.equal(categoryIcon.props.icon, ISSUE_PRIORITIES[2].icon);
    screen.pressRow("优先级");
    for (const { label, icon } of ISSUE_PRIORITIES) {
      const icons = screen.row(label).children.filter((child: any) => child?.type === "Icon");
      assert.equal(icons[0].props.name, "Square");
      assert.equal(icons[1].props.icon, icon);
      assert.equal(icons[1].props.name, undefined);
    }
    screen.pressRow("高");
    const selectedIcons = screen.row("高").children.filter((child: any) => child?.type === "Icon");
    assert.equal(selectedIcons[0].props.name, "SquareCheck");
    assert.equal(selectedIcons[1].props.icon, ISSUE_PRIORITIES[2].icon);
  });

  it("opens each modal at its measured anchor and closes on a native dismiss request", () => {
    const screen = mountControls();
    assert.equal(screen.modal().visible, false);
    screen.openFilter();
    assert.equal(screen.modal().visible, true);
    assert.deepEqual(screen.measured, ["筛选 Issues"]);
    const filterPanel = screen.nodes().find((node) => node.type === "View" && node.props.style?.width === 300)!;
    assert.equal(filterPanel.props.style.left, 660);
    assert.equal(filterPanel.props.style.top, 118);
    screen.modal().onRequestClose();
    screen.render();
    assert.equal(screen.modal().visible, false);
    screen.openDisplay();
    assert.deepEqual(screen.measured, ["筛选 Issues", "显示选项"]);
    const displayPanel = screen.nodes().find((node) => node.type === "View" && node.props.style?.width === 300)!;
    assert.equal(displayPanel.props.style.left, 694);
  });

  it("keeps the popup within a narrow viewport", () => {
    const screen = mountControls({ width: 320, height: 480 });
    screen.openFilter();
    const panel = screen.nodes().find((node) => node.type === "View" && node.props.style?.width === 296)!;
    assert.equal(panel.props.style.left, 12);
    assert.ok(panel.props.style.left + panel.props.style.width <= 320);
  });

  it("multiselects statuses and priorities with OR within a field while retaining other filters", () => {
    const screen = mountControls({ filters: { onlyAttention: true, hostId: "mac", label: "bug" } });
    screen.openFilter();
    screen.pressRow("状态");
    screen.pressRow("待启动");
    screen.pressRow("推进中");
    assert.deepEqual([...screen.props.filters.statuses!], ["todo", "in_progress"]);
    assert.equal(screen.row("待启动").accessibilityState.checked, true);
    assert.equal(screen.row("推进中").accessibilityState.checked, true);
    screen.pressLabel("返回筛选分类");
    screen.pressRow("优先级");
    screen.pressRow("高");
    screen.pressRow("中");
    assert.deepEqual([...screen.props.filters.priorities!], [2, 3]);
    assert.equal(screen.props.filters.hostId, "mac");
    assert.equal(screen.props.filters.label, "bug");
    assert.equal(screen.props.filters.onlyAttention, true);
    assert.equal(matchesIssueProperties(screen.props.goals[0], screen.props.filters), true);
    assert.equal(matchesIssueProperties(screen.props.goals[1], screen.props.filters), true);
    assert.equal(matchesIssueProperties({ ...screen.props.goals[1], status: "done" }, screen.props.filters), false);
    assert.equal(matchesIssueProperties({ ...screen.props.goals[0], priority: 4 }, screen.props.filters), false);

    screen.pressRow("高");
    assert.deepEqual([...screen.props.filters.priorities!], [3]);
    assert.equal(screen.row("高").accessibilityState.checked, false);
    screen.pressRow("清除此项筛选");
    assert.deepEqual([...screen.props.filters.priorities!], []);
    assert.deepEqual([...screen.props.filters.statuses!], ["todo", "in_progress"]);
  });

  it("searches category values and resets its search when navigating back", () => {
    const screen = mountControls();
    screen.openFilter();
    screen.pressRow("标签");
    screen.findLabel("搜索筛选值").onChangeText("bug");
    screen.render();
    screen.pressRow("bug");
    assert.equal(screen.props.filters.label, "bug");
    assert.equal(screen.nodes().some((node) => node.type === "Text" && node.props.children === "feature"), false);
    screen.pressLabel("返回筛选分类");
    screen.pressRow("标签");
    assert.equal(screen.findLabel("搜索筛选值").value, "");
    screen.row("feature");
  });

  it("resets property filters and the active Inbox reminder category", () => {
    const screen = mountControls({ inbox: true, kind: "runtime", filters: { onlyAttention: false, hostId: "mac", label: "bug", statuses: ["todo"], priorities: [1] } });
    screen.openFilter();
    screen.pressRow("重置全部筛选");
    assert.deepEqual(JSON.parse(JSON.stringify(screen.props.filters)), { onlyAttention: false, hostId: null, label: null });
    assert.deepEqual(screen.kindChanges, ["all"]);
    assert.equal(screen.props.kind, "all");
  });

  it("resets the archived list scope even when it is the only active filter", () => {
    const screen = mountControls({ scope: "archived" });
    screen.openFilter();
    assert.equal(screen.row("查看已归档").accessibilityState.checked, true);
    screen.pressRow("重置全部筛选");
    assert.deepEqual(screen.scopeChanges, ["all"]);
    assert.equal(screen.props.scope, "all");
  });

  it("uses archived issues for label, provider and priority filter candidates and counts", () => {
    const archived = goalSchema.parse({
      id: "archived", title: "Archived", status: "done", priority: 2, labels: ["archive-only"],
      archivedAt: "2026-12-10T00:00:00Z", createdAt: "2026-12-09T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
      sessions: [{ serverId: "mac", agentId: "old-agent", provider: "archived-provider", boundAt: "2026-12-09T00:00:00Z" }],
    });
    const active = goalSchema.parse({
      id: "active", title: "Active", priority: 2, labels: ["active-only"],
      createdAt: "2026-12-09T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
      sessions: [{ serverId: "mac", agentId: "new-agent", provider: "active-provider", boundAt: "2026-12-09T00:00:00Z" }],
    });
    const screen = mountControls({ scope: "archived", goals: [active, archived] });
    screen.openFilter();
    screen.pressRow("标签");
    screen.row("archive-only");
    assert.equal(screen.nodes().some((node) => node.type === "Text" && node.props.children === "active-only"), false);
    screen.pressRow("archive-only");
    assert.equal(screen.props.filters.label, "archive-only");
    screen.pressLabel("返回筛选分类");
    screen.pressRow("Agent");
    screen.row("archived-provider");
    assert.equal(screen.nodes().some((node) => node.type === "Text" && node.props.children === "active-provider"), false);
    screen.pressLabel("返回筛选分类");
    screen.pressRow("优先级");
    const count = screen.row("高").children.find((node: any) => node?.type === "Text" && typeof node.props.children === "number");
    assert.equal(count.props.children, 1);
    screen.pressLabel("返回筛选分类");
    screen.pressRow("状态");
    const completedCount = screen.row("已完成").children.find((node: any) => node?.type === "Text" && typeof node.props.children === "number");
    assert.equal(completedCount.props.children, 1);
  });

  it("emits grouping, ordering, completed, child visibility and direction changes without losing other options", () => {
    const screen = mountControls();
    screen.openDisplay();
    screen.pressRow("分组");
    screen.pressRow("不分组");
    assert.equal(screen.props.options.grouping, "none");
    screen.pressRow("排序");
    screen.pressRow("创建时间");
    assert.equal(screen.props.options.ordering, "created");
    screen.pressRow("已完成的 Issue");
    screen.pressRow("最近一周");
    assert.equal(screen.props.options.completed, "week");
    screen.pressRow("展示子 issue");
    assert.equal(screen.props.options.showSubIssues, false);
    assert.equal(screen.row("展示子 issue").accessibilityState.checked, false);
    screen.pressRow("反向排序");
    assert.equal(screen.props.options.reversed, true);
    assert.equal(screen.row("反向排序").accessibilityState.checked, true);
    assert.deepEqual(JSON.parse(JSON.stringify(screen.props.options)), {
      grouping: "none", ordering: "created", completed: "week", showSubIssues: false, reversed: true,
    });
    assert.equal(screen.optionChanges.length, 5);
  });

  it("offers attention ordering in Inbox and excludes it from list ordering", () => {
    const inbox = mountControls({ inbox: true });
    inbox.openDisplay();
    inbox.pressRow("排序");
    assert.equal(inbox.row("提醒紧迫程度").accessibilityState.checked, true);
    inbox.pressRow("更新时间");
    inbox.pressRow("排序");
    inbox.pressRow("提醒紧迫程度");
    assert.equal(inbox.props.options.ordering, "attention");

    const list = mountControls();
    list.openDisplay();
    list.pressRow("排序");
    assert.equal(list.nodes().some((node) => node.type === "Text" && node.props.children === "提醒紧迫程度"), false);
  });
});
