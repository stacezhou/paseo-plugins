import { getComputationStatusLabel, getTaskAttention, isSessionActive } from "./computation.ts";
import type { CommentAttentionKind, Goal, LiveSession, TimelineActor } from "./contracts.ts";
import {
  boundSessionKey,
  evaluateGoalRadar,
  getEffectiveBoundSessions,
  hasActiveGoalSession,
  isLiveSessionError,
  isSessionErrorDismissed,
  type GoalHealth,
} from "./health.ts";

export type AttentionKind = CommentAttentionKind | "session_error";

export interface PersistedInboxItem {
  key: string;
  source: "comment";
  commentId: string;
  goal: Goal;
  kind: AttentionKind;
  status: "open";
  author: TimelineActor;
  snippet: string;
  createdAt: string;
}

export interface LiveInboxItem {
  key: string;
  source: "live";
  virtualId: string;
  goal: Goal;
  kind: AttentionKind;
  status: "open";
  author: TimelineActor;
  snippet: string;
  createdAt: string;
  serverId?: string;
  agentId?: string;
  requestId?: string | null;
  taskId?: string;
  partial?: boolean;
}

export type InboxItem = PersistedInboxItem | LiveInboxItem;

const ATTENTION_PRIORITY: Record<AttentionKind, number> = {
  permission: 0,
  session_error: 1,
  review: 2,
  question: 3,
  session_stopped: 4,
};

export function getGoalOpenAttentions(
  goal: Goal,
  liveSessions: Readonly<Record<string, LiveSession>>,
  radar?: ReadonlyMap<string, GoalHealth>,
): InboxItem[] {
  if (goal.archivedAt) return [];
  const items: InboxItem[] = [];
  const coveredKinds = new Set<AttentionKind>();

  for (const attn of goal.openAttentions ?? []) {
    coveredKinds.add(attn.kind);
    items.push({
      key: `${goal.id}::${attn.commentId}`,
      source: "comment",
      commentId: attn.commentId,
      goal,
      kind: attn.kind,
      status: "open",
      author: attn.author,
      snippet: attn.snippet,
      createdAt: attn.createdAt,
    });
  }

  if (goal.status !== "done") {
    const effectiveSessions = getEffectiveBoundSessions(goal, liveSessions);
    if (!coveredKinds.has("permission")) {
      const permBound = effectiveSessions.find((bs) => {
        const live = liveSessions[boundSessionKey(bs)];
        return Boolean(live?.hostOnline && (live.attentionReason === "permission" || live.pendingPermissionId));
      });
      if (permBound) {
        const live = liveSessions[boundSessionKey(permBound)]!;
        coveredKinds.add("permission");
        items.push({
          key: `${goal.id}::live:permission`,
          source: "live",
          virtualId: "live:permission",
          goal,
          kind: "permission",
          status: "open",
          author: {
            kind: "agent",
            label: live.title || permBound.title || permBound.agentId.slice(0, 8),
            serverId: permBound.serverId,
            agentId: permBound.agentId,
            provider: live.provider || permBound.provider,
          },
          snippet: live.pendingPermissionTitle || "请求批准工具执行权限，批准后继续推进",
          createdAt: live.lastActivityAt || goal.updatedAt,
          serverId: permBound.serverId,
          agentId: permBound.agentId,
          requestId: live.pendingPermissionId,
        });
      }
    }

    if (!coveredKinds.has("session_error")) {
      const errBound = effectiveSessions.find((bs) => {
        const key = boundSessionKey(bs);
        const live = liveSessions[key];
        return isLiveSessionError(live) && !isSessionErrorDismissed(goal, key, live);
      });
      if (errBound) {
        const key = boundSessionKey(errBound);
        const live = liveSessions[key]!;
        const pc = goal.recovery.pendingCheck;
        const matchingPc =
          (pc?.reason === "session_failed" || pc?.reason === "partial_session_failed") && pc.sessionKey === key
            ? pc
            : null;
        const label = live.title || errBound.title || errBound.agentId.slice(0, 8);
        const otherRunning = effectiveSessions.some((bs) => {
          const k = boundSessionKey(bs);
          return k !== key && isSessionActive(liveSessions[k]);
        });
        const snippet = live.lastError || matchingPc?.summary || live.lastSummary || `会话「${label}」运行报错，请检查或重试恢复`;
        coveredKinds.add("session_error");
        items.push({
          key: `${goal.id}::live:error:${key}`,
          source: "live",
          virtualId: `live:error:${key}`,
          goal,
          kind: "session_error",
          status: "open",
          author: {
            kind: "agent",
            label,
            serverId: errBound.serverId,
            agentId: errBound.agentId,
            provider: live.provider || errBound.provider,
          },
          snippet,
          createdAt: live.attentionTimestamp || matchingPc?.at || live.lastActivityAt || goal.updatedAt,
          serverId: errBound.serverId,
          agentId: errBound.agentId,
          ...(otherRunning || matchingPc?.scope === "partial" ? { partial: true } : {}),
        });
      } else if (
        goal.recovery.pendingCheck?.reason === "session_failed" ||
        goal.recovery.pendingCheck?.reason === "partial_session_failed" ||
        goal.recovery.pendingCheck?.reason === "subagent_failed"
      ) {
        const pc = goal.recovery.pendingCheck;
        const [sid, aid] = pc.sessionKey.split(":");
        const boundMatch = goal.sessions.find((bs) => boundSessionKey(bs) === pc.sessionKey);
        const live = liveSessions[pc.sessionKey];
        coveredKinds.add("session_error");
        items.push({
          key: `${goal.id}::live:error`,
          source: "live",
          virtualId: "live:error",
          goal,
          kind: "session_error",
          status: "open",
          author: {
            kind: "agent",
            label: pc.sessionTitle || live?.title || boundMatch?.title || aid || "Agent",
            serverId: sid,
            agentId: aid,
            provider: live?.provider || boundMatch?.provider,
          },
          snippet: pc.summary || live?.lastError || `会话「${pc.sessionTitle || aid}」执行失败，目标仍未完成`,
          createdAt: pc.at || goal.updatedAt,
          serverId: sid,
          agentId: aid,
          ...(pc.scope === "partial" || pc.reason === "partial_session_failed" ? { partial: true } : {}),
        });
      }
    }

    if (!coveredKinds.has("review") && goal.status === "in_review") {
      const primary =
        goal.sessions.find((s) => s.role === "primary") ??
        goal.sessions.find((s) => s.role !== "subagent") ??
        goal.sessions[0];
      const primaryLive = primary ? liveSessions[boundSessionKey(primary)] : undefined;
      coveredKinds.add("review");
      items.push({
        key: `${goal.id}::live:review`,
        source: "live",
        virtualId: "live:review",
        goal,
        kind: "review",
        status: "open",
        author: primary
          ? {
              kind: "agent",
              label: primaryLive?.title || primary.title || primary.agentId.slice(0, 8),
              serverId: primary.serverId,
              agentId: primary.agentId,
              provider: primaryLive?.provider || primary.provider,
            }
          : { kind: "system", label: "系统" },
        snippet: goal.recovery.pendingCheck?.summary || "已提交阶段成果，等待验收确认完成或打回继续",
        createdAt: goal.updatedAt,
        serverId: primary?.serverId,
        agentId: primary?.agentId,
      });
    }

    if (!coveredKinds.has("session_stopped")) {
      const taskAttention = getTaskAttention(goal);
      const info = radar?.get(goal.id);
      if (taskAttention) {
        const taskTag = getComputationStatusLabel(taskAttention);
        coveredKinds.add("session_stopped");
        items.push({
          key: `${goal.id}::live:task:${taskAttention.id}`,
          source: "live",
          virtualId: `live:task:${taskAttention.id}`,
          goal,
          kind: "session_stopped",
          status: "open",
          author: {
            kind: "agent",
            label: taskAttention.title,
            serverId: taskAttention.serverId,
            agentId: taskAttention.agentId,
          },
          snippet: `${taskTag}${taskAttention.progress === null ? "" : ` (${Math.round(taskAttention.progress)}%)`}${taskAttention.message ? ` · ${taskAttention.message}` : ""}`,
          createdAt: taskAttention.attentionAt || goal.updatedAt,
          serverId: taskAttention.serverId,
          agentId: taskAttention.agentId,
          taskId: taskAttention.id,
        });
      } else if (
        goal.recovery.pendingCheck &&
        goal.recovery.pendingCheck.reason !== "session_failed" &&
        goal.recovery.pendingCheck.reason !== "partial_session_failed" &&
        goal.recovery.pendingCheck.reason !== "subagent_failed" &&
        (goal.recovery.pendingCheck.scope === "partial" ||
          goal.recovery.pendingCheck.reason === "partial_host_offline" ||
          (info ? info.ownRunning === 0 : !hasActiveGoalSession(goal, liveSessions)))
      ) {
        const pc = goal.recovery.pendingCheck;
        const [sid, aid] = pc.sessionKey.split(":");
        coveredKinds.add("session_stopped");
        items.push({
          key: `${goal.id}::live:stopped`,
          source: "live",
          virtualId: "live:stopped",
          goal,
          kind: "session_stopped",
          status: "open",
          author: {
            kind: "agent",
            label: pc.sessionTitle || aid || "Agent",
            serverId: sid,
            agentId: aid,
          },
          snippet: pc.summary || `会话「${pc.sessionTitle || aid}」已结束，目标仍未完成`,
          createdAt: pc.at || goal.updatedAt,
          serverId: sid,
          agentId: aid,
          ...(pc.scope === "partial" || pc.reason === "partial_host_offline" ? { partial: true } : {}),
        });
      }
    }
  }

  return items.sort((a, b) => {
    const pDiff = ATTENTION_PRIORITY[a.kind] - ATTENTION_PRIORITY[b.kind];
    if (pDiff !== 0) return pDiff;
    return Date.parse(b.createdAt) - Date.parse(a.createdAt);
  });
}

export function buildInboxItems(
  goals: readonly Goal[],
  liveSessions: Readonly<Record<string, LiveSession>>,
  radar?: ReadonlyMap<string, GoalHealth>,
): InboxItem[] {
  const all: InboxItem[] = [];
  for (const goal of goals) {
    if (goal.archivedAt) continue;
    all.push(...getGoalOpenAttentions(goal, liveSessions, radar));
  }
  return all.sort((a, b) => {
    const pDiff = ATTENTION_PRIORITY[a.kind] - ATTENTION_PRIORITY[b.kind];
    if (pDiff !== 0) return pDiff;
    const tA = Date.parse(a.createdAt);
    const tB = Date.parse(b.createdAt);
    if (Number.isFinite(tA) && Number.isFinite(tB) && tA !== tB) return tB - tA;
    return 0;
  });
}

/** Count the same deduplicated attention items displayed by the Inbox tab. */
export function countOpenInboxItems(
  goals: readonly Goal[],
  liveSessions: Readonly<Record<string, LiveSession>>,
  nowMs = Date.now(),
): number {
  return buildInboxItems(goals, liveSessions, evaluateGoalRadar(goals, liveSessions, nowMs)).length;
}
