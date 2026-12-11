export const GOAL_ID_METADATA_KEY = "paseo-goal.goalId";
export const HUB_SERVER_ID_METADATA_KEY = "paseo-goal.hubServerId";
export const GOAL_LABEL_METADATA_KEY = "paseo-goal.goalLabel";
export const PENDING_BIND_METADATA_KEY = "paseo-goal.pendingBind";
export const WORKSPACE_PENDING_BIND_METADATA_KEY = "paseo-goal.pendingWorkspaceBind";
// Plugin-internal federation channel: worker host's paseo-goal publishes locally observed
// computation telemetry on its own agent so the Hub host can merge it during syncFleet.
export const OBSERVED_COMPUTATIONS_METADATA_KEY = "paseo-goal.observedComputations";

export type SyncedComputationObservation = {
  id: string;
  goalId: string;
  hubServerId: string;
  title: string;
  status: "running" | "stalled" | "completed" | "failed" | "canceled";
  stalledReason: "heartbeat_timeout" | "progress_timeout" | "process_exited" | "reported" | null;
  progress: number | null;
  message: string;
  staleAfterMs: number;
  progressStaleAfterMs: number | null;
  createdAt: string;
  updatedAt: string;
  startedAt: string | null;
  estimatedCompletionAt: string | null;
  lastHeartbeatAt: string | null;
  lastProgressAt: string | null;
  attentionAt: string | null;
};

export interface GoalBindingSelection {
  goalId: string;
  hubServerId: string | null;
  label: string | null;
}

export type AgentPendingBindingIntent = {
  action: "bind" | "unbind";
  goalId: string | null;
  hubServerId: string | null;
  previousGoalId: string | null;
  previousHubServerId: string | null;
  nonce: string | null;
};

export interface AgentGoalBindingMetadata extends GoalBindingSelection {
  pendingBind: boolean;
  pendingIntent: AgentPendingBindingIntent | null;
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

export function parseAgentPendingBindingIntent(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AgentPendingBindingIntent | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = metadata[PENDING_BIND_METADATA_KEY];
  if (raw === true) {
    const goalId = readNonEmptyString(metadata[GOAL_ID_METADATA_KEY]);
    if (!goalId) return null;
    return {
      action: "bind",
      goalId,
      hubServerId: readNonEmptyString(metadata[HUB_SERVER_ID_METADATA_KEY]),
      previousGoalId: null,
      previousHubServerId: null,
      nonce: null,
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const action = record.action === "bind" || record.action === "unbind" ? record.action : null;
  if (!action) return null;
  const goalId = readNonEmptyString(record.goalId) ?? (action === "bind" ? readNonEmptyString(metadata[GOAL_ID_METADATA_KEY]) : null);
  const hubServerId =
    readNonEmptyString(record.hubServerId) ??
    (action === "bind" ? readNonEmptyString(metadata[HUB_SERVER_ID_METADATA_KEY]) : null);
  if (action === "bind" && !goalId) return null;
  return {
    action,
    goalId,
    hubServerId,
    previousGoalId: readNonEmptyString(record.previousGoalId),
    previousHubServerId: readNonEmptyString(record.previousHubServerId),
    nonce: readNonEmptyString(record.nonce),
  };
}

export function parseAgentGoalBinding(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): AgentGoalBindingMetadata | null {
  if (!metadata || typeof metadata !== "object") return null;
  const goalId = readNonEmptyString(metadata[GOAL_ID_METADATA_KEY]);
  if (!goalId) return null;
  const pendingIntent = parseAgentPendingBindingIntent(metadata);
  return {
    goalId,
    hubServerId: readNonEmptyString(metadata[HUB_SERVER_ID_METADATA_KEY]),
    label: readNonEmptyString(metadata[GOAL_LABEL_METADATA_KEY]),
    pendingBind: pendingIntent?.action === "bind",
    pendingIntent,
  };
}

export function buildAgentGoalBindingPatch(
  selection: GoalBindingSelection | null,
  options?: {
    previous?: Pick<GoalBindingSelection, "goalId" | "hubServerId"> | null;
    nonce?: string;
  },
): Record<string, string | boolean | AgentPendingBindingIntent | null> {
  if (!selection) {
    return {
      [GOAL_ID_METADATA_KEY]: null,
      [HUB_SERVER_ID_METADATA_KEY]: null,
      [GOAL_LABEL_METADATA_KEY]: null,
      [PENDING_BIND_METADATA_KEY]: null,
    };
  }
  const nonce = options?.nonce ?? createBindingNonce();
  return {
    [GOAL_ID_METADATA_KEY]: selection.goalId,
    [HUB_SERVER_ID_METADATA_KEY]: selection.hubServerId,
    [GOAL_LABEL_METADATA_KEY]: selection.label,
    [PENDING_BIND_METADATA_KEY]: {
      action: "bind",
      goalId: selection.goalId,
      hubServerId: selection.hubServerId,
      previousGoalId: options?.previous?.goalId ?? null,
      previousHubServerId: options?.previous?.hubServerId ?? null,
      nonce,
    },
  };
}

export function buildAgentGoalUnbindPatch(
  previous: Pick<GoalBindingSelection, "goalId" | "hubServerId"> | null,
  nonce = createBindingNonce(),
): Record<string, string | AgentPendingBindingIntent | null> {
  return {
    [GOAL_ID_METADATA_KEY]: null,
    [HUB_SERVER_ID_METADATA_KEY]: null,
    [GOAL_LABEL_METADATA_KEY]: null,
    [PENDING_BIND_METADATA_KEY]: {
      action: "unbind",
      goalId: null,
      hubServerId: null,
      previousGoalId: previous?.goalId ?? null,
      previousHubServerId: previous?.hubServerId ?? null,
      nonce,
    },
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

const VALID_COMP_STATUSES = new Set(["running", "stalled", "completed", "failed", "canceled"]);
const VALID_STALLED_REASONS = new Set(["heartbeat_timeout", "progress_timeout", "process_exited", "reported"]);

function readFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function parseObservedComputations(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): SyncedComputationObservation[] {
  if (!metadata || typeof metadata !== "object") return [];
  const raw = metadata[OBSERVED_COMPUTATIONS_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  const out: SyncedComputationObservation[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = readNonEmptyString(rec.id);
    const goalId = readNonEmptyString(rec.goalId);
    const hubServerId = readNonEmptyString(rec.hubServerId);
    const title = readNonEmptyString(rec.title);
    const status = typeof rec.status === "string" && VALID_COMP_STATUSES.has(rec.status)
      ? (rec.status as SyncedComputationObservation["status"])
      : null;
    const staleAfterMs = readFiniteNumber(rec.staleAfterMs);
    const createdAt = readNonEmptyString(rec.createdAt);
    const updatedAt = readNonEmptyString(rec.updatedAt);
    if (!id || !goalId || !hubServerId || !title || !status || !staleAfterMs || staleAfterMs <= 0 || !createdAt || !updatedAt) {
      continue;
    }
    const rawProgress = readFiniteNumber(rec.progress);
    const progress = rawProgress !== null && rawProgress >= 0 && rawProgress <= 100 ? rawProgress : null;
    const rawProgressStale = readFiniteNumber(rec.progressStaleAfterMs);
    const progressStaleAfterMs = rawProgressStale !== null && rawProgressStale > 0 ? Math.round(rawProgressStale) : null;
    const stalledReason = typeof rec.stalledReason === "string" && VALID_STALLED_REASONS.has(rec.stalledReason)
      ? (rec.stalledReason as SyncedComputationObservation["stalledReason"])
      : null;
    out.push({
      id,
      goalId,
      hubServerId,
      title,
      status,
      stalledReason,
      progress,
      message: typeof rec.message === "string" ? rec.message.slice(0, 2000) : "",
      staleAfterMs: Math.round(staleAfterMs),
      progressStaleAfterMs,
      createdAt,
      updatedAt,
      startedAt: readNonEmptyString(rec.startedAt),
      estimatedCompletionAt: readNonEmptyString(rec.estimatedCompletionAt),
      lastHeartbeatAt: readNonEmptyString(rec.lastHeartbeatAt),
      lastProgressAt: readNonEmptyString(rec.lastProgressAt),
      attentionAt: readNonEmptyString(rec.attentionAt),
    });
    if (out.length >= 50) break;
  }
  return out;
}

export function buildObservedComputationsPatch(
  items: readonly SyncedComputationObservation[],
): Record<string, SyncedComputationObservation[] | null> {
  if (items.length === 0) {
    return { [OBSERVED_COMPUTATIONS_METADATA_KEY]: null };
  }
  return {
    [OBSERVED_COMPUTATIONS_METADATA_KEY]: items.slice(0, 50).map((item) => ({ ...item })),
  };
}
