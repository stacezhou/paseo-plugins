import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import {
  boundSessionKey,
  getEffectiveBoundSessions,
  hasActiveGoalSession,
  isLiveSessionError,
  isSessionErrorDismissed,
} from "../shared/health";
import { getTaskAttention } from "../shared/computation";
import { useSharedTrackerSnapshot } from "./goal-store";

export function GoalWorkspaceBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const snapshot = useSharedTrackerSnapshot();
  if (!snapshot) return null;

  const hostId = host?.id;
  const matched = snapshot.goals.filter(
    (g) =>
      !g.archivedAt &&
      g.status !== "done" &&
      getEffectiveBoundSessions(g, snapshot.liveSessions).some((s) => {
        const live = snapshot.liveSessions[boundSessionKey(s)];
        const sameHost = !hostId || s.serverId === hostId || s.serverId === "local";
        return sameHost && (s.workspaceId === workspaceId || live?.workspaceId === workspaceId);
      }),
  );
  if (matched.length === 0) return null;

  const hasPermission = matched.some((g) =>
    getEffectiveBoundSessions(g, snapshot.liveSessions).some((s) => {
      const live = snapshot.liveSessions[boundSessionKey(s)];
      return Boolean(live?.hostOnline && (live.attentionReason === "permission" || live.pendingPermissionId));
    }),
  );
  if (hasPermission) {
    return <WorkspaceRowBadge icon="AlertTriangle" accessibilityLabel="目标待审批" tone="warning" />;
  }

  const hasError = matched.some(
    (g) =>
      g.recovery.pendingCheck?.reason === "session_failed" ||
      g.recovery.pendingCheck?.reason === "partial_session_failed" ||
      g.recovery.pendingCheck?.reason === "subagent_failed" ||
      g.recovery.pendingCheck?.reason === "host_offline" ||
      g.recovery.pendingCheck?.reason === "partial_host_offline" ||
      getEffectiveBoundSessions(g, snapshot.liveSessions).some((s) => {
        const key = boundSessionKey(s);
        const live = snapshot.liveSessions[key];
        return isLiveSessionError(live) && !isSessionErrorDismissed(g, key, live);
      }),
  );
  if (hasError) {
    return <WorkspaceRowBadge icon="AlertTriangle" accessibilityLabel="目标会话报错" tone="danger" />;
  }

  const hasReview = matched.some(
    (g) =>
      g.status === "in_review" ||
      Boolean(getTaskAttention(g)) ||
      (Boolean(g.recovery.pendingCheck) && !hasActiveGoalSession(g, snapshot.liveSessions)),
  );
  if (hasReview) {
    return <WorkspaceRowBadge icon="AlertCircle" accessibilityLabel="目标待决策" tone="warning" />;
  }

  const hasRunning = matched.some((g) => hasActiveGoalSession(g, snapshot.liveSessions));

  if (hasRunning) {
    return <WorkspaceRowBadge icon="Target" accessibilityLabel="目标推进中" tone="success" />;
  }

  return <WorkspaceRowBadge icon="Target" accessibilityLabel={`关联目标：${matched[0].title}`} tone="info" />;
}
