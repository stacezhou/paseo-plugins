import type { ComputationTask, Goal, LiveSession } from "./contracts.ts";

export function isSessionActive(live: LiveSession | undefined): boolean {
  return Boolean(live?.hostOnline && (
    live.status === "running" || live.status === "initializing" || live.computationActive
  ));
}

export const COMPUTATION_STATUS_LABEL: Record<ComputationTask["status"], string> = {
  running: "计算中",
  stalled: "心跳异常",
  completed: "计算完成",
  failed: "计算失败",
  canceled: "计算中止",
};

export function getTaskAttention(goal: Goal): ComputationTask | undefined {
  return goal.tasks
    .filter((task) => task.attentionAt && !task.acknowledgedAt && task.status !== "running" &&
      goal.sessions.some((session) => session.serverId === task.serverId && session.agentId === task.agentId))
    .sort((a, b) => Number(a.status === "completed") - Number(b.status === "completed") ||
      Date.parse(a.attentionAt!) - Date.parse(b.attentionAt!))[0];
}

export function computationSummary(tasks: readonly ComputationTask[]): string {
  if (tasks.length === 0) return "";
  const running = tasks.filter((t) => t.status === "running");
  const task = running[0] ?? tasks.find((t) => t.attentionAt && !t.acknowledgedAt) ?? tasks[0];
  const count = running.length || tasks.length;
  return `${COMPUTATION_STATUS_LABEL[task.status]}${task.progress === null ? "" : ` ${Math.round(task.progress)}%`}${count > 1 ? ` · ${count}项` : ""}`;
}
