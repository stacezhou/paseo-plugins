import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import ts from "typescript";
import * as computation from "../shared/computation.ts";
import { computationTaskSchema, goalSchema } from "../shared/contracts.ts";
import * as health from "../shared/health.ts";

// Load pure resolveComposerPillSummary helper without pulling React Native runtime.
const source = ts.transpileModule(readFileSync(new URL("./composer-pill.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

let snapshot = { goals: [] as ReturnType<typeof goalSchema.parse>[], liveSessions: {} };

const mod = { exports: {} as Record<string, unknown> };
new Function("require", "exports", "module", source)(
  (id: string) => {
    if (id === "react") return { useMemo: (fn: () => unknown) => fn() };
    if (id === "react/jsx-runtime") {
      const jsx = (type: unknown, props: unknown) => ({ type, props });
      return { jsx, jsxs: jsx, Fragment: "Fragment" };
    }
    if (id === "react-native") return { Pressable: "Pressable", Text: "Text", View: "View" };
    if (id === "@getpaseo/plugin/client/ui") return { ComposerPill: "ComposerPill", Icon: "Icon", ScrollView: "ScrollView", useToast: () => ({}) };
    if (id === "../shared/computation") return computation;
    if (id === "../shared/health") return health;
    if (id === "./fleet-tracker") return { useFleetGoalTracker: () => ({ snapshot }) };
    if (id === "./fleet-screen") return { fleetScreen: { open: () => {} } };
    if (id === "./goal-store") return { useLiveClock: () => Date.now() };
    if (id === "./primitives") return { ActionBtn: "ActionBtn", LiveDot: "LiveDot", MONO_FONT: "mono", PaceBar: "PaceBar", StatusRing: "StatusRing" };
    if (id === "./theme") return { buildPalette: () => ({}), hairline: () => 1, healthColor: () => "#000" };
    throw new Error(`Unexpected import ${id}`);
  },
  mod.exports,
  mod,
);

const { resolveComposerPillSummary } = mod.exports as {
  resolveComposerPillSummary: (
    boundGoals: readonly ReturnType<typeof goalSchema.parse>[],
    myKey: string,
  ) => { icon: string; label: string; title: string } | null;
};

const nowIso = "2026-12-10T08:00:00.000Z";

function makeGoal(patch: Record<string, unknown> = {}) {
  return goalSchema.parse({
    id: "g-6",
    identifier: "G-6",
    title: "解决目标推进中断提醒",
    status: "in_progress",
    createdAt: nowIso,
    updatedAt: nowIso,
    sessions: [
      {
        serverId: "srv-a",
        hostLabel: "Mac",
        agentId: "ag-1",
        boundAt: nowIso,
      },
    ],
    ...patch,
  });
}

function makeTask(patch: Record<string, unknown> = {}) {
  return computationTaskSchema.parse({
    id: "job-1",
    serverId: "srv-a",
    agentId: "ag-1",
    title: "SFT Training",
    progressPath: "/tmp/job.json",
    pid: null,
    staleAfterMs: 600_000,
    status: "running",
    progress: 42,
    message: "step 42",
    createdAt: nowIso,
    updatedAt: nowIso,
    lastHeartbeatAt: nowIso,
    attentionAt: null,
    handledAt: null,
    acknowledgedAt: null,
    ...patch,
  });
}

describe("background computation pill summary", () => {
  it("hides without background tasks, regardless of issue status", () => {
    assert.equal(resolveComposerPillSummary([], "srv-a:ag-1"), null);
    for (const status of ["in_progress", "in_review", "done"]) {
      assert.equal(resolveComposerPillSummary([makeGoal({ status })], "srv-a:ag-1"), null);
    }
  });

  it("prioritizes stalled computations over running tasks", () => {
    const goal = makeGoal({ tasks: [
      makeTask(),
      makeTask({ id: "stalled", status: "stalled", stalledReason: "progress_timeout", attentionAt: nowIso }),
    ] });
    const pill = resolveComposerPillSummary([goal], "srv-a:ag-1");
    assert.equal(pill?.icon, "AlertTriangle");
    assert.equal(pill?.label, "后台计算 · 疑似假活");
  });

  it("shows computation progress without repeating issue identity", () => {
    const pill = resolveComposerPillSummary([makeGoal({ tasks: [makeTask({ progress: 68 })] })], "srv-a:ag-1");
    assert.equal(pill?.icon, "Cpu");
    assert.equal(pill?.label, "后台计算 · 计算中 68%");
    assert.equal(pill?.title, "SFT Training：计算中 68%");
  });

  it("shows completed computations awaiting follow-up", () => {
    const goal = makeGoal({ tasks: [makeTask({ status: "completed", progress: 100, attentionAt: nowIso })] });
    assert.equal(resolveComposerPillSummary([goal], "srv-a:ag-1")?.label, "后台计算 · 计算完成");
  });

  it("keeps acknowledged terminal tasks accessible as computations", () => {
    const goal = makeGoal({ tasks: [makeTask({ status: "failed", attentionAt: nowIso, acknowledgedAt: nowIso })] });
    assert.equal(resolveComposerPillSummary([goal], "srv-a:ag-1")?.label, "后台计算 · 计算失败");
  });

  it("prefers this session's tasks and counts running computations", () => {
    const goal = makeGoal({ tasks: [
      makeTask({ id: "other", agentId: "ag-2", status: "failed", attentionAt: nowIso }),
      makeTask({ id: "own-1" }),
      makeTask({ id: "own-2" }),
    ] });
    const pill = resolveComposerPillSummary([goal], "srv-a:ag-1");
    assert.equal(pill?.icon, "Cpu");
    assert.equal(pill?.label, "后台计算 · 计算中 42% · 2项");
  });

  it("retains shared issue computations when no tasks belong to this session", () => {
    const goal = makeGoal({ tasks: [makeTask({ agentId: "ag-2" })] });
    assert.equal(resolveComposerPillSummary([goal], "srv-a:ag-1")?.label, "后台计算 · 计算中 42%");
  });
});

function collectText(node: any): string {
  if (Array.isArray(node)) return node.map(collectText).join("");
  if (node?.props) return collectText(node.props.children);
  return typeof node === "string" || typeof node === "number" ? String(node) : "";
}

describe("background computation popover", () => {
  it("lists only goals with computations and removes issue status actions", () => {
    snapshot = { goals: [makeGoal({ id: "no-task", title: "Issue without computation" }), makeGoal({ tasks: [makeTask()] })], liveSessions: {} };
    const render = mod.exports.IssueComputationPopover as (props: any) => unknown;
    const text = collectText(render({ agentId: "ag-1", host: { id: "srv-a" }, theme: { colors: {} }, close: () => {} }));
    assert.ok(text.includes("后台计算 (1)"));
    assert.ok(text.includes("SFT Training"));
    assert.ok(!text.includes("Issue without computation"));
    assert.ok(!text.includes("关联 Issue"));
    const tree = JSON.stringify(render({ agentId: "ag-1", host: { id: "srv-a" }, theme: { colors: {} }, close: () => {} }));
    assert.ok(!tree.includes("送人审"));
    assert.ok(!tree.includes("标记完成"));
  });

  it("shows a computation empty state after the final task is removed", () => {
    snapshot = { goals: [makeGoal()], liveSessions: {} };
    const render = mod.exports.IssueComputationPopover as (props: any) => unknown;
    const text = collectText(render({ agentId: "ag-1", host: { id: "srv-a" }, theme: { colors: {} }, close: () => {} }));
    assert.ok(text.includes("当前会话暂无后台计算。"));
  });
});
