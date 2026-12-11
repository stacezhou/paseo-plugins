import type { ComputationTask, Goal, LiveSession } from "./contracts.ts";
import { hasActiveBackgroundWork, hasHealthyNativeHeartbeat } from "./native-heartbeat.ts";

export function isSessionActive(live: LiveSession | undefined, nowMs = Date.now()): boolean {
  return Boolean(live?.hostOnline && (
    live.status === "running" || live.status === "initializing" || live.computationActive ||
    hasActiveBackgroundWork(live, nowMs) || hasHealthyNativeHeartbeat(live, nowMs)
  ));
}

export const COMPUTATION_STATUS_LABEL: Record<ComputationTask["status"], string> = {
  running: "计算中",
  stalled: "心跳异常",
  completed: "计算完成",
  failed: "计算失败",
  canceled: "计算中止",
};

export function getComputationStatusLabel(
  task: Pick<ComputationTask, "status" | "stalledReason">,
): string {
  if (task.status === "stalled") {
    if (task.stalledReason === "progress_timeout") return "疑似假活";
    if (task.stalledReason === "process_exited") return "进程退出";
    if (task.stalledReason === "heartbeat_timeout") return "心跳超时";
    return "心跳异常";
  }
  return COMPUTATION_STATUS_LABEL[task.status];
}

export function isComputationHealthy(task: ComputationTask, nowMs = Date.now()): boolean {
  if (task.status !== "running") return false;
  const heartbeatAnchor = Date.parse(task.lastHeartbeatAt ?? task.createdAt);
  if (!Number.isFinite(heartbeatAnchor) || nowMs - heartbeatAnchor >= task.staleAfterMs) {
    return false;
  }
  if (task.progressStaleAfterMs !== null && task.progressStaleAfterMs !== undefined) {
    const progressAnchor = Date.parse(task.lastProgressAt ?? task.createdAt);
    if (!Number.isFinite(progressAnchor) || nowMs - progressAnchor >= task.progressStaleAfterMs) {
      return false;
    }
  }
  return true;
}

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
  const attention = tasks.find((t) => t.attentionAt && !t.acknowledgedAt && t.status !== "running");
  const running = tasks.filter((t) => t.status === "running");
  const task = attention && attention.status !== "completed"
    ? attention
    : running[0] ?? attention ?? tasks[0];
  const count = running.length || tasks.length;
  return `${getComputationStatusLabel(task)}${task.progress === null ? "" : ` ${Math.round(task.progress)}%`}${count > 1 ? ` · ${count}项` : ""}`;
}
