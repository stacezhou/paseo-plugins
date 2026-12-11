import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { goalSchema, type Goal } from "../shared/contracts.ts";
import * as health from "../shared/health.ts";
import * as labels from "../shared/labels.ts";
import * as priority from "../shared/priority.ts";
import { ISSUE_PRIORITIES } from "../shared/priority.ts";
import * as fleet from "./fleet-store.ts";
import * as model from "./linear-view-model.ts";
import * as options from "./issue-view-options.ts";

const NOW = Date.parse("2026-12-10T00:00:00Z");
const goal = (id: string, status: Goal["status"] = "todo") => goalSchema.parse({
  id: fleet.goalKey("mac", id), title: id, status,
  createdAt: "2026-12-09T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
});

function mountScreen(config: {
  goals?: Goal[];
  settings?: Record<string, any>;
  loading?: boolean;
  noSnapshot?: boolean;
  hosts?: any[];
  params?: Record<string, string>;
  compact?: boolean;
} = {}) {
  const slots: any[] = [];
  let cursor = 0;
  let changed = false;
  let effects: Array<() => void> = [];
  let nodes: Array<{ type: string; props: Record<string, any> }> = [];
  let clockEnabled = false;
  const state = {
    settings: config.settings ?? { status: "ready", values: { defaultIssueView: "inbox_if_nonempty" } },
    tracker: {
      snapshot: config.noSnapshot ? null : { goals: config.goals ?? [], liveSessions: {}, hosts: [] },
      hosts: config.hosts ?? [], loading: config.loading ?? false, busy: false, error: null,
      createHostId: "mac",
    } as Record<string, any>,
    params: config.params,
  };
  const react = {
    useState(initial: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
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
    useCallback: (callback: unknown) => callback,
    useEffect(effect: () => void, deps: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (!previous || deps.some((value, i) => !Object.is(value, previous[i]))) effects.push(effect);
      slots[index] = deps;
    },
  };
  const element = (type: string, props: Record<string, any>) => ({ type, props });
  const components = new Proxy({}, { get: (_target, name) => name });
  const exports: Record<string, any> = {};
  const source = ts.transpileModule(
    readFileSync(new URL("./goals-screen.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  runInNewContext(source, {
    exports,
    setTimeout, clearTimeout,
    require(id: string) {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return { jsx: element, jsxs: element, Fragment: "Fragment" };
      if (id === "react-native") return { Platform: { OS: "web" }, Pressable: "Pressable", Text: "Text", View: "View", useWindowDimensions: () => ({ width: config.compact ? 390 : 1200, height: 800 }) };
      if (id === "@getpaseo/plugin/client") return { useSettings: () => state.settings };
      if (id === "@getpaseo/plugin/client/ui") return { Icon: "Icon", Loading: "Loading", ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({ show() {}, error() {} }) };
      if (id === "../shared/health") return health;
      if (id === "../shared/labels") return labels;
      if (id === "../shared/settings") return { goalSettings: {} };
      if (id === "../shared/priority") return priority;
      if (id === "./fleet-store") return fleet;
      if (id === "./fleet-screen") return { fleetScreen: { open() {} } };
      if (id === "./fleet-tracker") return { useFleetGoalTracker: () => state.tracker };
      if (id === "./goal-detail") return { GoalDetail: "GoalDetail" };
      if (id === "./issue-priority-picker") return { IssuePriorityPicker: "IssuePriorityPicker" };
      if (id === "./goal-store") return { useLiveClock: (enabled: boolean) => { clockEnabled = enabled; return NOW; } };
      if (id === "./linear-view-model") return model;
      if (id === "./issue-view-options") return options;
      if (id === "./issue-view-controls") return {
        IssueViewControls: "IssueViewControls",
        hasIssueFilters: (filters: any) => Object.values(filters).some(Boolean),
      };
      if (id === "./primitives") return components;
      if (id === "./resources-screen") return { ResourceProposalsBanner: "ResourceProposalsBanner", ResourcesScreen: "ResourcesScreen", ResourceStrip: "ResourceStrip" };
      if (id === "./session-navigation") return { openGoalSession() {} };
      if (id === "./theme") return {
        buildPalette: () => ({}), hairline: () => 1, formatShortRelativeTime: () => "刚刚", labelDotColor: () => "muted",
        STATUS_META: { todo: { label: "待启动" }, in_progress: { label: "推进中" }, in_review: { label: "待人审" }, done: { label: "已完成" } },
      };
      if (id === "./web") return {
        borderlessInputStyle: () => ({}), useWebEscapeKey() {},
        extractEventModifiers: () => ({ shiftKey: false, metaKey: false, ctrlKey: false }),
      };
      throw new Error(`Unexpected import ${id}`);
    },
  });
  function render() {
    for (let pass = 0; pass < 30; pass++) {
      cursor = 0;
      changed = false;
      effects = [];
      nodes = [];
      const tree = exports.GoalsScreen({ theme: { colors: {} }, layout: { compact: config.compact ?? false }, navigation: {}, params: state.params, host: { id: "mac" } });
      function visit(node: any) {
        if (Array.isArray(node)) node.forEach(visit);
        else if (node && typeof node === "object" && node.props) {
          nodes.push(node);
          visit(node.props.children);
        }
      }
      visit(tree);
      effects.forEach((effect) => effect());
      if (!changed) return;
    }
    assert.fail("screen effects did not settle");
  }
  function find(type: string) {
    const node = nodes.find((candidate) => candidate.type === type);
    assert.ok(node, `Missing ${type}`);
    return node.props;
  }
  render();
  return {
    state, render, find, nodes: () => nodes,
    get clockEnabled() { return clockEnabled; },
    get view() { return nodes.find((node) => node.type === "ModeSwitch")?.props.view; },
  };
}

describe("issue screen startup", () => {
  it("renders cached issues with missing or invalid priority as unset", () => {
    for (const compact of [false, true]) {
      for (const defaultIssueView of ["issues", "inbox"]) {
        for (const priority of [undefined, null, -1, 5, 1.5, "2"]) {
          const legacy = { ...goal("legacy", "in_review"), priority } as unknown as Goal;
          const screen = mountScreen({ compact, goals: [legacy], settings: { status: "ready", values: { defaultIssueView } } });
          if (defaultIssueView === "issues") {
            assert.equal(screen.find("IssuePriorityPicker").goal.id, legacy.id);
          } else {
            assert.ok(screen.nodes().some((node) => node.type === "Icon" && node.props.icon === ISSUE_PRIORITIES[0].icon));
          }
        }
      }
    }
  });

  it("waits for persisted preferences before selecting the requested empty Inbox", () => {
    const screen = mountScreen({ settings: { status: "loading" } });
    screen.find("Loading");
    assert.equal(screen.view, undefined);
    screen.state.settings = { status: "ready", values: { defaultIssueView: "inbox" } };
    screen.render();
    assert.equal(screen.view, "inbox");
  });

  it("uses the list preference even when attention items exist", () => {
    const screen = mountScreen({ goals: [goal("review", "in_review")], settings: { status: "ready", values: { defaultIssueView: "issues" } } });
    assert.equal(screen.view, "issues");
  });

  it("uses nonempty Inbox fallback on settings read errors and invalid data", () => {
    for (const status of ["error", "invalid"]) {
      const empty = mountScreen({ settings: { status, error: "read failed" } });
      assert.equal(empty.view, "issues");
      const nonempty = mountScreen({ goals: [goal("review", "in_review")], settings: { status, error: "read failed" } });
      assert.equal(nonempty.view, "inbox");
    }
  });

  it("waits for the first tracker snapshot before freezing its initial view", () => {
    const screen = mountScreen({ noSnapshot: true, loading: true });
    screen.find("Loading");
    screen.state.tracker.snapshot = { goals: [goal("review", "in_review")], liveSessions: {}, hosts: [] };
    screen.state.tracker.loading = false;
    screen.render();
    assert.equal(screen.view, "inbox");
  });

  it("waits for known pending remote hosts before choosing Inbox or list", () => {
    const pending = { hostId: "remote", client: {}, snapshot: null, error: null };
    const screen = mountScreen({ hosts: [pending] });
    assert.equal(screen.view, "issues");
    screen.state.tracker.hosts = [{ ...pending, snapshot: {} }];
    screen.state.tracker.snapshot = { goals: [goal("remote-review", "in_review")], liveSessions: {}, hosts: [] };
    screen.render();
    assert.equal(screen.view, "inbox");
  });

  it("preserves a manual switch while a remote snapshot finishes loading", () => {
    const pending = { hostId: "remote", client: {}, snapshot: null, error: null };
    const screen = mountScreen({ hosts: [pending] });
    screen.find("ModeSwitch").onChange("issues");
    screen.render();
    screen.state.tracker.hosts = [{ ...pending, snapshot: {} }];
    screen.state.tracker.snapshot = { goals: [goal("remote-review", "in_review")], liveSessions: {}, hosts: [] };
    screen.render();
    assert.equal(screen.view, "issues");
  });

  it("opens a deep-linked issue while settings are loading and keeps it open after hydration", () => {
    const target = goal("target");
    const screen = mountScreen({ goals: [target], params: { goalId: "target" }, settings: { status: "loading" } });
    assert.equal(screen.find("GoalDetail").goal.id, target.id);
    screen.state.settings = { status: "ready", values: { defaultIssueView: "inbox" } };
    screen.render();
    assert.equal(screen.find("GoalDetail").goal.id, target.id);
  });

  it("keeps user navigation after later preference updates", () => {
    const screen = mountScreen({ settings: { status: "ready", values: { defaultIssueView: "inbox" } } });
    screen.find("ModeSwitch").onChange("issues");
    screen.render();
    screen.state.settings = { status: "ready", values: { defaultIssueView: "inbox_if_nonempty" } };
    screen.render();
    assert.equal(screen.view, "issues");
  });

  it("enables the live clock for date filters and recently completed display without active sessions", () => {
    const screen = mountScreen({ goals: [goal("idle")] });
    assert.equal(screen.clockEnabled, false);
    screen.find("IssueViewControls").onFiltersChange({ onlyAttention: false, hostId: null, label: null, due: "overdue" });
    screen.render();
    assert.equal(screen.clockEnabled, true);
    screen.find("IssueViewControls").onFiltersChange({ onlyAttention: false, hostId: null, label: null });
    screen.render();
    assert.equal(screen.clockEnabled, false);
    const controls = screen.find("IssueViewControls");
    controls.onOptionsChange({ ...controls.options, completed: "week" });
    screen.render();
    assert.equal(screen.clockEnabled, true);
  });
});

describe("issue list priority editing", () => {
  for (const compact of [false, true]) {
    it(`wires ${compact ? "mobile" : "desktop"} row priority changes to the fleet tracker`, async () => {
      const target = goal("target");
      const screen = mountScreen({ goals: [target], compact });
      const patches: any[] = [];
      screen.state.tracker.patchGoal = async (patch: any) => {
        patches.push(patch);
        screen.state.tracker.snapshot.goals = [{ ...target, ...patch }];
      };
      screen.render();
      const picker = screen.find("IssuePriorityPicker");
      assert.equal(picker.goal.id, target.id);
      assert.equal(picker.compact, compact);
      await picker.onPatchGoal({ id: picker.goal.id, priority: 2 });
      screen.render();
      assert.deepEqual(patches, [{ id: target.id, priority: 2 }]);
      assert.equal(screen.find("IssuePriorityPicker").goal.priority, 2);
      assert.equal(screen.nodes().some((node) => node.type === "GoalDetail"), false);
    });
  }
});

describe("Inbox issue detail identifiers", () => {
  it("shows the title without an identifier in the detail header", () => {
    const target = { ...goal("review", "in_review"), identifier: "G-42" };
    const screen = mountScreen({ goals: [target] });
    const header = screen.nodes().find((node) => node.type === "View" &&
      Array.isArray(node.props.children) && node.props.children.some((child: any) => child?.props?.accessibilityLabel === "Issue 快捷菜单"));
    assert.ok(header);
    const texts = header.props.children.filter((node: any) => node?.type === "Text").map((node: any) => node.props.children).join(" ");
    assert.match(texts, /review/);
    assert.doesNotMatch(texts, /G-42/);
  });
});

describe("flat sub-issue rendering", () => {
  for (const compact of [false, true]) {
    it(`renders same-group sub-issues flat with parent label on ${compact ? "mobile" : "desktop"}`, () => {
      const parent = { ...goal("parent", "in_progress"), title: "精搜模型训练", priority: 3 };
      const child = { ...goal("child", "in_progress"), title: "GPT 6.1 对齐测试集标注", parentId: parent.id, priority: 1 };
      const grandchild = { ...goal("grandchild", "in_progress"), title: "标注抽检", parentId: child.id, priority: 2 };
      const screen = mountScreen({
        compact,
        goals: [parent, child, grandchild],
        settings: { status: "ready", values: { defaultIssueView: "issues" } },
      });

      const pickers = screen.nodes().filter((node) => node.type === "IssuePriorityPicker");
      assert.deepEqual(
        pickers.map((node) => node.props.goal.id),
        [child.id, grandchild.id, parent.id],
      );

      const textStrings = screen.nodes()
        .filter((node) => node.type === "Text")
        .map((node) => Array.isArray(node.props.children) ? node.props.children.join("") : String(node.props.children ?? ""));
      assert.ok(textStrings.includes("› 精搜模型训练"));
      assert.ok(textStrings.includes("› GPT 6.1 对齐测试集标注"));

      // No tree L-connector (desktop) or vertical indent bar (mobile)
      assert.equal(
        screen.nodes().some((node) => node.type === "View" && node.props.style?.borderBottomLeftRadius === 5),
        false,
      );
      assert.equal(
        screen.nodes().some((node) => node.type === "View" && node.props.pointerEvents === "none" && node.props.style?.width === 2),
        false,
      );
    });
  }
});
