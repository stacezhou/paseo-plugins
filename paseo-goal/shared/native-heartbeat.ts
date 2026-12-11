import type { LiveSession, NativeHeartbeat } from "./contracts.ts";

// Fleet inventory refreshes every 12 seconds. An old successful wake must not
// keep an unreachable/stuck observer looking active indefinitely.
export const NATIVE_HEARTBEAT_OBSERVATION_TTL_MS = 60_000;

export const NATIVE_HEARTBEAT_OUTCOME_LABEL: Record<NativeHeartbeat["lastOutcome"], string> = {
  unknown: "尚未确认唤醒结果", running: "本轮执行中", completed: "上轮正常结束", failed: "上轮失败", canceled: "上轮已取消",
};

export const BACKGROUND_WORK_KIND_LABEL: Record<string, string> = {
  shell: "后台终端",
  monitor: "后台监听",
  other: "后台任务",
};

export function hasActiveBackgroundWork(live: LiveSession | undefined, nowMs = Date.now()): boolean {
  if (!live?.hostOnline || live.status !== "idle" || live.attentionReason === "permission" ||
      live.attentionReason === "error" || live.pendingPermissionId) return false;
  const observedAtMs = Date.parse(live.backgroundWorkObservedAt ?? "");
  if (!Number.isFinite(observedAtMs) || observedAtMs > nowMs + 5_000 ||
      nowMs - observedAtMs > NATIVE_HEARTBEAT_OBSERVATION_TTL_MS) return false;
  return Boolean(live.backgroundWork?.some((item) =>
    item.id && item.kind !== "heartbeat" && item.startedAt && Number.isFinite(Date.parse(item.startedAt)),
  ));
}

export function hasHealthyNativeHeartbeat(live: LiveSession | undefined, nowMs = Date.now()): boolean {
  if (!live?.hostOnline || live.status !== "idle" || live.attentionReason === "permission" ||
      live.attentionReason === "error" || live.pendingPermissionId) return false;
  const observedAtMs = Date.parse(live.nativeHeartbeatsObservedAt ?? "");
  if (!Number.isFinite(observedAtMs) || observedAtMs > nowMs + 5_000 ||
      nowMs - observedAtMs > NATIVE_HEARTBEAT_OBSERVATION_TTL_MS) return false;
  return Boolean(live.nativeHeartbeats?.some((heartbeat) =>
    heartbeat.lastOutcome === "completed" && heartbeat.lastRunId && heartbeat.lastTurnId &&
    heartbeat.lastWakeAt && Number.isFinite(Date.parse(heartbeat.lastWakeAt)) &&
    Date.parse(heartbeat.lastWakeAt) <= nowMs + 5_000,
  ));
}
