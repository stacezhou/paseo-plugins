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

/** Wall time continues through stalls; terminal event time freezes the duration. */
export function getComputationTiming(task: ComputationTask, nowMs: number) {
  const parseTime = (value: string | null): number | null => {
    const ms = value ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  const reportedStartMs = parseTime(task.startedAt);
  const startedAtMs = reportedStartMs ?? parseTime(task.createdAt);
  const terminal = task.status === "completed" || task.status === "failed" || task.status === "canceled";
  const endedAtMs = terminal
    ? parseTime(task.attentionAt) ?? parseTime(task.lastHeartbeatAt) ?? parseTime(task.updatedAt)
    : null;
  const elapsedMs = startedAtMs === null ? null : Math.max(0, Math.min(endedAtMs ?? nowMs, nowMs) - startedAtMs);
  const reportedEstimateMs = parseTime(task.estimatedCompletionAt);
  const projectedEstimateMs = startedAtMs !== null && elapsedMs !== null && elapsedMs > 0 &&
    task.progress !== null && task.progress > 0 && task.progress <= 100
    ? startedAtMs + elapsedMs / (task.progress / 100)
    : null;
  const validProjectionMs = projectedEstimateMs !== null && Number.isFinite(projectedEstimateMs) &&
    projectedEstimateMs <= 8.64e15 ? projectedEstimateMs : null;
  return {
    startedAtMs,
    startIsRegistration: reportedStartMs === null,
    elapsedMs,
    estimatedCompletionAtMs: task.status === "running" ? reportedEstimateMs ?? validProjectionMs : null,
    estimateIsExtrapolated: task.status === "running" && reportedEstimateMs === null && validProjectionMs !== null,
  };
}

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
