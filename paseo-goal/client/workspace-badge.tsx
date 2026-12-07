import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { boundSessionKey } from "../shared/health";
import { getTaskAttention, isSessionActive } from "../shared/computation";
import { useSharedTrackerSnapshot } from "./goal-store";

export function GoalWorkspaceBadge({ workspaceId, host }: PluginWorkspaceRowBadgeItemProps) {
  const snapshot = useSharedTrackerSnapshot();
  if (!snapshot) return null;

  const hostId = host?.id;
  const matched = snapshot.goals.filter(
    (g) =>
      !g.archivedAt &&
      g.status !== "done" &&
      g.sessions.some((s) => {
        const live = snapshot.liveSessions[boundSessionKey(s)];
        const sameHost = !hostId || s.serverId === hostId || s.serverId === "local";
        return sameHost && (s.workspaceId === workspaceId || live?.workspaceId === workspaceId);
      }),
  );
  if (matched.length === 0) return null;

  const hasPermission = matched.some((g) =>
    g.sessions.some((s) => snapshot.liveSessions[boundSessionKey(s)]?.attentionReason === "permission"),
  );
  if (hasPermission) {
    return <WorkspaceRowBadge icon="AlertTriangle" accessibilityLabel="目标待审批" tone="warning" />;
  }

  const hasReview = matched.some((g) => g.status === "in_review" || Boolean(g.recovery.pendingCheck) || Boolean(getTaskAttention(g)));
  if (hasReview) {
    return <WorkspaceRowBadge icon="AlertCircle" accessibilityLabel="目标待决策" tone="warning" />;
  }

  const hasRunning = matched.some((g) =>
    g.sessions.some((s) => {
      const live = snapshot.liveSessions[boundSessionKey(s)];
      return isSessionActive(live);
    }),
  );
  if (hasRunning) {
    return <WorkspaceRowBadge icon="Target" accessibilityLabel="目标推进中" tone="success" />;
  }

  return <WorkspaceRowBadge icon="Target" accessibilityLabel={`关联目标：${matched[0].title}`} tone="info" />;
}
