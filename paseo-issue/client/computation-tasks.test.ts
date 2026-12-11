import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { goalSchema } from "../shared/contracts.ts";
import * as computation from "../shared/computation.ts";
import * as health from "../shared/health.ts";

// Render the real card with native primitives stubbed, as in goal-detail.test.ts.
const require = createRequire(import.meta.url);
const module = { exports: {} as any };
const source = ts.transpileModule(readFileSync(new URL("./computation-tasks.tsx", import.meta.url), "utf8"), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText;
runInNewContext(source, { exports: module.exports, module, require: (id: string) => {
  if (id === "react-native") return { Text: "Text", View: "View" };
  if (id === "../shared/computation") return computation;
  if (id === "../shared/health") return health;
  if (id === "./primitives") return { ActionBtn: "ActionBtn", SectionHeader: "SectionHeader", MONO_FONT: "monospace" };
  if (id === "./theme") return { hairline: () => 1 };
  return require(id);
} });

const start = "2026-12-07T08:00:00Z";
function renderTimes(patch: Record<string, unknown> = {}, nowMs = Date.parse(start) + 60_000): string[] {
  const goal = goalSchema.parse({ id: "goal", title: "Goal", createdAt: start, updatedAt: start, tasks: [{
    id: "task", title: "Task", serverId: "local", agentId: "agent", progressPath: "/tmp/progress.json",
    pid: null, staleAfterMs: 600_000, status: "running", progress: null, message: "",
    createdAt: start, updatedAt: start, lastHeartbeatAt: start, attentionAt: null, handledAt: null, acknowledgedAt: null,
    ...patch,
  }] });
  const tree = module.exports.ComputationTasks({ goal, liveSessions: {}, nowMs, busy: false, colors: {}, palette: {} });
  const lines: string[] = [];
  const text = (node: any): string => Array.isArray(node) ? node.map(text).join("")
    : node?.props ? text(node.props.children) : typeof node === "string" || typeof node === "number" ? String(node) : "";
  function visit(node: any) {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node?.props) {
      if (node.type === "Text") lines.push(text(node));
      else visit(node.props.children);
    }
  }
  visit(tree);
  return lines;
}

describe("computation task timing display", () => {
  it("shows registration fallback and updates elapsed time as the clock advances", () => {
    const lines = renderTimes();
    assert.ok(lines.some((line) => line.startsWith("开始时间：") && line.endsWith("（登记时间）")));
    assert.ok(lines.includes("持续时间：1m"));
    assert.ok(lines.includes("预期完成时间：进度不足，待估算"));
    assert.ok(renderTimes({}, Date.parse(start) + 120_000).includes("持续时间：2m"));
  });

  it("labels automatic estimates based on progress", () => {
    assert.ok(renderTimes({ progress: 25 }).some((line) => line.startsWith("预期完成时间：") && line.endsWith("（按进度估算）")));
    assert.ok(renderTimes({ progress: 0 }).includes("预期完成时间：进度不足，待估算"));
    assert.ok(renderTimes({ progress: 25, estimatedCompletionAt: start }).some((line) => line.startsWith("预期完成时间：") && !line.includes("按进度估算") && line.endsWith("（已超时）")));
  });

  it("shows reported start and overdue estimate, then freezes elapsed time at completion", () => {
    const timing = { startedAt: start, estimatedCompletionAt: start };
    const running = renderTimes(timing);
    assert.ok(running.some((line) => line.startsWith("开始时间：") && !line.includes("登记时间")));
    assert.ok(running.some((line) => line.startsWith("预期完成时间：") && line.endsWith("（已超时）")));
    const completed = renderTimes({ ...timing, status: "completed", attentionAt: "2026-12-07T08:00:30Z" });
    assert.ok(completed.includes("持续时间：30s"));
    assert.ok(completed.includes("预期完成时间：已结束"));
    assert.ok(renderTimes({ ...timing, status: "stalled" }).includes("预期完成时间：异常，待更新"));
  });
});
