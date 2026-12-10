export const GOAL_ID_METADATA_KEY = "paseo-goal.goalId";
export const HUB_SERVER_ID_METADATA_KEY = "paseo-goal.hubServerId";
export const GOAL_LABEL_METADATA_KEY = "paseo-goal.goalLabel";
export const PENDING_BIND_METADATA_KEY = "paseo-goal.pendingBind";
export const WORKSPACE_PENDING_BIND_METADATA_KEY = "paseo-goal.pendingWorkspaceBind";

export interface GoalBindingSelection {
  goalId: string;
  hubServerId: string | null;
  label: string | null;
}

export interface AgentGoalBindingMetadata extends GoalBindingSelection {
  pendingBind: boolean;
}

export type PendingWorkspaceGoalBinding = {
  goalId: string;
  hubServerId: string | null;
  label: string | null;
  nonce: string;
};

function readNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

export function createBindingNonce(): string {
  const randomUUID = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto?.randomUUID;
  if (typeof randomUUID === "function") {
    return randomUUID.call((globalThis as { crypto: { randomUUID: () => string } }).crypto);
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function formatGoalComboboxLabel(goal: { identifier?: string | null; title: string }): string {
  const id = readNonEmptyString(goal.identifier);
  return id ? `${id} ${goal.title}` : goal.title;
}

export function isBindingForHost(hubServerId: string | null | undefined, selfHostId: string): boolean {
  const normalized = readNonEmptyString(hubServerId);
  return !normalized || normalized === "local" || normalized === selfHostId;
}

export function parseAgentGoalBinding(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AgentGoalBindingMetadata | null {
  if (!metadata || typeof metadata !== "object") return null;
  const goalId = readNonEmptyString(metadata[GOAL_ID_METADATA_KEY]);
  if (!goalId) return null;
  return {
    goalId,
    hubServerId: readNonEmptyString(metadata[HUB_SERVER_ID_METADATA_KEY]),
    label: readNonEmptyString(metadata[GOAL_LABEL_METADATA_KEY]),
    pendingBind: metadata[PENDING_BIND_METADATA_KEY] === true,
  };
}

export function buildAgentGoalBindingPatch(
  selection: GoalBindingSelection | null,
): Record<string, string | boolean | null> {
  if (!selection) {
    return {
      [GOAL_ID_METADATA_KEY]: null,
      [HUB_SERVER_ID_METADATA_KEY]: null,
      [GOAL_LABEL_METADATA_KEY]: null,
      [PENDING_BIND_METADATA_KEY]: null,
    };
  }
  return {
    [GOAL_ID_METADATA_KEY]: selection.goalId,
    [HUB_SERVER_ID_METADATA_KEY]: selection.hubServerId,
    [GOAL_LABEL_METADATA_KEY]: selection.label,
    [PENDING_BIND_METADATA_KEY]: true,
  };
}

export function parseWorkspacePendingBinding(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): PendingWorkspaceGoalBinding | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = metadata[WORKSPACE_PENDING_BIND_METADATA_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const goalId = readNonEmptyString(record.goalId);
  const nonce = readNonEmptyString(record.nonce);
  if (!goalId || !nonce) return null;
  return {
    goalId,
    hubServerId: readNonEmptyString(record.hubServerId),
    label: readNonEmptyString(record.label),
    nonce,
  };
}

export function buildWorkspacePendingBindingPatch(
  selection: GoalBindingSelection | null,
  nonce = createBindingNonce(),
): Record<string, PendingWorkspaceGoalBinding | null> {
  if (!selection) {
    return { [WORKSPACE_PENDING_BIND_METADATA_KEY]: null };
  }
  return {
    [WORKSPACE_PENDING_BIND_METADATA_KEY]: {
      goalId: selection.goalId,
      hubServerId: selection.hubServerId,
      label: selection.label,
      nonce,
    },
  };
}
