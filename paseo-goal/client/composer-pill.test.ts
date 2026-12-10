import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import ts from "typescript";
import * as computation from "../shared/computation.ts";
import { computationTaskSchema, goalSchema, liveSessionSchema } from "../shared/contracts.ts";
import * as health from "../shared/health.ts";

// Load pure resolveComposerPillSummary helper without pulling React Native runtime.
const source = ts.transpileModule(readFileSync(new URL("./composer-pill.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
}).outputText;

const mod = { exports: {} as Record<string, unknown> };
new Function("require", "exports", "module", source)(
  (id: string) => {
    if (id === "react") return { useMemo: (fn: () => unknown) => fn() };
    if (id === "react/jsx-runtime") return { jsx: () => null, jsxs: () => null, Fragment: "Fragment" };
    if (id === "react-native") return { Pressable: "Pressable", Text: "Text", View: "View" };
    if (id === "@getpaseo/plugin/client/ui") return { ComposerPill: "ComposerPill", Icon: "Icon", ScrollView: "ScrollView", useToast: () => ({}) };
    if (id === "../shared/computation") return computation;
    if (id === "../shared/health") return health;
    if (id === "./fleet-tracker") return { useFleetGoalTracker: () => ({}) };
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
    liveSessions: Readonly<Record<string, ReturnType<typeof liveSessionSchema.parse>>>,
    radar: ReadonlyMap<string, health.GoalHealth>,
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

describe("IssueComposerPill summary resolution", () => {
  it("returns null when the agent has no bound issues", () => {
    const radar = health.evaluateGoalRadar([], {});
    assert.equal(resolveComposerPillSummary([], {}, radar, "srv-a:ag-1"), null);
  });

  it("prioritizes fake-alive computation stalls over running computations and normal active status", () => {
    const goal = makeGoal({
      tasks: [
        makeTask({
          status: "stalled",
          stalledReason: "progress_timeout",
          attentionAt: nowIso,
          message: "业务推进超时",
        }),
      ],
    });
    const live = {
      "srv-a:ag-1": liveSessionSchema.parse({ key: "srv-a:ag-1", serverId: "srv-a", agentId: "ag-1", status: "idle" }),
    };
    const radar = health.evaluateGoalRadar([goal], live);
    const pill = resolveComposerPillSummary([goal], live, radar, "srv-a:ag-1");
    assert.ok(pill);
    assert.equal(pill.icon, "AlertTriangle");
    assert.equal(pill.label, "G-6 · 疑似假活");
  });

  it("shows running computation percentage when active", () => {
    const goal = makeGoal({ tasks: [makeTask({ progress: 68 })] });
    const live = {
      "srv-a:ag-1": liveSessionSchema.parse({
        key: "srv-a:ag-1",
        serverId: "srv-a",
        agentId: "ag-1",
        status: "idle",
        computationActive: true,
      }),
    };
    const radar = health.evaluateGoalRadar([goal], live);
    const pill = resolveComposerPillSummary([goal], live, radar, "srv-a:ag-1");
    assert.ok(pill);
    assert.equal(pill.icon, "Cpu");
    assert.equal(pill.label, "G-6 · 计算中 68%");
  });

  it("shows partial exception status when another sibling session errors while this session keeps running", () => {
    const goal = makeGoal({
      sessions: [
        { serverId: "srv-a", hostLabel: "Mac", agentId: "ag-1", boundAt: nowIso },
        { serverId: "srv-a", hostLabel: "Mac", agentId: "ag-2", boundAt: nowIso },
      ],
    });
    const live = {
      "srv-a:ag-1": liveSessionSchema.parse({ key: "srv-a:ag-1", serverId: "srv-a", agentId: "ag-1", status: "running" }),
      "srv-a:ag-2": liveSessionSchema.parse({
        key: "srv-a:ag-2",
        serverId: "srv-a",
        agentId: "ag-2",
        status: "error",
        attentionReason: "error",
        lastError: "CUDA OOM",
      }),
    };
    const radar = health.evaluateGoalRadar([goal], live);
    const pill = resolveComposerPillSummary([goal], live, radar, "srv-a:ag-1");
    assert.ok(pill);
    assert.equal(pill.label, "G-6 · 局部会话报错");
  });

  it("shows completed computation and normal active bound issue labels", () => {
    const doneTaskGoal = makeGoal({
      tasks: [makeTask({ status: "completed", progress: 100, attentionAt: nowIso })],
    });
    const idleLive = {
      "srv-a:ag-1": liveSessionSchema.parse({ key: "srv-a:ag-1", serverId: "srv-a", agentId: "ag-1", status: "idle" }),
    };
    const doneRadar = health.evaluateGoalRadar([doneTaskGoal], idleLive);
    const donePill = resolveComposerPillSummary([doneTaskGoal], idleLive, doneRadar, "srv-a:ag-1");
    assert.equal(donePill?.icon, "CheckCircle2");
    assert.equal(donePill?.label, "G-6 · 计算完成");

    const normalGoal = makeGoal();
    const runLive = {
      "srv-a:ag-1": liveSessionSchema.parse({ key: "srv-a:ag-1", serverId: "srv-a", agentId: "ag-1", status: "running" }),
    };
    const normalRadar = health.evaluateGoalRadar([normalGoal], runLive);
    const normalPill = resolveComposerPillSummary([normalGoal], runLive, normalRadar, "srv-a:ag-1");
    assert.equal(normalPill?.icon, "Target");
    assert.equal(normalPill?.label, "G-6 · 推进中");
  });
});
