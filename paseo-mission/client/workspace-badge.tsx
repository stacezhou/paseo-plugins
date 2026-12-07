import type { PluginWorkspaceRowBadgeItemProps } from "@getpaseo/plugin/client";
import { WorkspaceRowBadge } from "@getpaseo/plugin/client/ui";
import { useSharedMissionSnapshot } from "./mission-store";

export function MissionWorkspaceBadge({ workspaceId }: PluginWorkspaceRowBadgeItemProps) {
  const snapshot = useSharedMissionSnapshot();
  if (!snapshot) return null;
  const op = snapshot.operations.find(
    (o) =>
      o.kind === "acquire" &&
      o.status === "active" &&
      (o.grantContext?.workspaceId === workspaceId || o.grantState?.workspaceId === workspaceId),
  );
  if (!op) return null;
  const goal = snapshot.goals.find((g) => g.id === op.ownerId);
  if (!goal || goal.archivedAt || goal.status === "done" || goal.status === "canceled") return null;

  if (goal.status === "blocked") {
    return <WorkspaceRowBadge icon="AlertTriangle" label="待处理" tone="warning" />;
  }
  if (goal.status === "review") {
    return <WorkspaceRowBadge icon="GitPullRequest" label="待准入" tone="success" />;
  }
  if (goal.status === "active") {
    return <WorkspaceRowBadge icon="Target" label="进行中" tone="info" />;
  }
  return null;
}
