import { z } from "zod";
import type { Goal, LiveSession, TrackerSnapshot } from "./contracts.ts";
import {
  addGoalComment,
  approveSessionPermission,
  archiveGoal,
  backgroundWorkItemSchema,
  bindSession,
  computationRegistrationSchema,
  computationTaskSchema,
  deleteGoalComment,
  dispatchGoalSession,
  getSnapshot,
  goalInputSchema,
  goalPatchSchema,
  goalSchema,
  goalTimelineEntrySchema,
  goalTimelineListOutputSchema,
  hostInfoSchema,
  listGoalTimeline,
  liveSessionSchema,
  nativeHeartbeatSchema,
  patchGoal,
  refreshSessions,
  removeGoal,
  resolveGoalAttention,
  resumeGoalSession,
  saveGoal,
  trackerSnapshotSchema,
  unbindSession,
} from "./contracts.ts";

// ============================================================================
// 1. Hub Connection Config
// ============================================================================

export const hubConnectionConfigSchema = z.object({
  hubUrl: z.string().trim().default(""),
  password: z.string().default(""),
});

export type HubConnectionConfig = z.output<typeof hubConnectionConfigSchema>;

export function normalizeHubUrl(raw: string | undefined | null): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  return withScheme.replace(/\/+$/, "");
}

export function isLocalhostUrl(urlString: string): boolean {
  try {
    const parsed = new URL(urlString);
    return (
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

export function validateHubUrl(raw: string | undefined | null): string {
  const normalized = normalizeHubUrl(raw);
  if (!normalized) return "";
  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new Error("Hub URL 格式无效。");
  }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocalhostUrl(normalized))) {
    throw new Error("公网环境必须使用 https://（WebSocket 自动升级为 wss://），仅 localhost 允许 http://。");
  }
  return normalized;
}

export function toHubWebSocketUrl(hubUrl: string, path: "/ws/host" | "/ws/client"): string {
  const base = validateHubUrl(hubUrl);
  if (!base) throw new Error("Hub URL is empty");
  const wsBase = base.replace(/^https:/i, "wss:").replace(/^http:/i, "ws:");
  return `${wsBase}${path}`;
}

/** Default maximum WebSocket connection lifetime before scheduled rotation (5 hours). */
export const DEFAULT_WS_MAX_LIFETIME_MS = 5 * 60 * 60 * 1000;

/**
 * Compute a randomized WebSocket rotation delay around `baseMs` (±10% jitter by default)
 * so periodic disconnects do not happen on a rigid fixed cadence.
 */
export function computeWsRotateDelayMs(baseMs = DEFAULT_WS_MAX_LIFETIME_MS, jitterRatio = 0.1): number {
  if (baseMs <= 0) return 0;
  const spread = baseMs * jitterRatio;
  const offset = (Math.random() * 2 - 1) * spread;
  return Math.max(1, Math.round(baseMs + offset));
}

// ============================================================================
// 2. HTTP RPC Protocol (Client / Daemon MCP Tools -> paseo-issue-hub)
// ============================================================================

export const HUB_RPC_DEFINITIONS = {
  getSnapshot,
  saveGoal,
  patchGoal,
  archiveGoal,
  removeGoal,
  bindSession,
  unbindSession,
  approveSessionPermission,
  resumeGoalSession,
  dispatchGoalSession,
  refreshSessions,
  listGoalTimeline,
  addGoalComment,
  resolveGoalAttention,
  deleteGoalComment,
} as const;

export type HubRpcMethod = keyof typeof HUB_RPC_DEFINITIONS;

export const hubRegisterComputationInputSchema = computationRegistrationSchema.extend({
  serverId: z.string().trim().min(1),
  agentId: z.string().trim().min(1),
});

export const hubRegisterComputationOutputSchema = z.object({
  goal: goalSchema,
  task: computationTaskSchema,
});

export const hubRpcEnvelopeSchema = z.discriminatedUnion("ok", [
  z.object({ ok: z.literal(true), data: z.unknown() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);

export const hubPingOutputSchema = z.object({
  ok: z.literal(true),
  service: z.literal("paseo-issue-hub"),
  hubId: z.string(),
  hosts: z.array(hostInfoSchema),
  issueCount: z.number().int().nonnegative(),
});

export type HubPingOutput = z.output<typeof hubPingOutputSchema>;

// ============================================================================
// 3. Discovered Agent Payload (Daemon -> Hub Sync)
// ============================================================================

export const hubDiscoveredAgentSchema = z.object({
  serverId: z.string().trim().min(1),
  hostLabel: z.string(),
  agentId: z.string().trim().min(1),
  workspaceId: z.string().nullable(),
  workspaceName: z.string().nullable(),
  workspaceTitle: z.string().nullable(),
  agentTitle: z.string().nullable(),
  branch: z.string().nullable(),
  title: z.string(),
  provider: z.string(),
  status: z.enum(["initializing", "idle", "running", "error", "closed"]),
  requiresAttention: z.boolean(),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable(),
  attentionTimestamp: z.string().nullable(),
  pendingPermissionId: z.string().nullable(),
  pendingPermissionTitle: z.string().nullable(),
  turnStartedAt: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  lastError: z.string().nullable(),
  lastUserMessage: z.string().nullable(),
  lastUserMessageAt: z.string().nullable(),
  parentSessionKey: z.string().nullable(),
  background: z.boolean(),
  labels: z.record(z.string(), z.string()),
  metadata: z.record(z.string(), z.unknown()),
});

export type HubDiscoveredAgent = z.output<typeof hubDiscoveredAgentSchema>;

// ============================================================================
// 4. Daemon <-> Hub WebSocket Protocol (/ws/host)
// ============================================================================

export const hostCommandNameSchema = z.enum([
  "approvePermission",
  "sendPrompt",
  "dispatchSession",
  "setAgentGoalMetadata",
  "setAgentObservedComputations",
  "fetchLastUserMessage",
  "fetchLastTurnSummary",
  "observeTurnBackgroundWork",
  "syncNow",
]);

export type HostCommandName = z.output<typeof hostCommandNameSchema>;

/**
 * High-privilege commands that mutate or drive local agents on a daemon.
 * Rejected by default on the daemon unless `allowRemoteControl` is explicitly enabled.
 */
export const REMOTE_CONTROL_HOST_COMMANDS: ReadonlySet<HostCommandName> = new Set<HostCommandName>([
  "approvePermission",
  "sendPrompt",
  "dispatchSession",
]);

export const hostToHubMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("host.auth"),
    password: z.string(),
    serverId: z.string().trim().min(1),
    hostLabel: z.string().trim().min(1),
  }),
  z.object({
    type: z.literal("host.sync"),
    agents: z.array(hubDiscoveredAgentSchema),
    sessions: z.array(liveSessionSchema),
    relayedHosts: z.array(hostInfoSchema).optional(),
  }),
  z.object({
    type: z.literal("host.event"),
    event: z.discriminatedUnion("kind", [
      z.object({
        kind: z.literal("subagent_discovered"),
        agentId: z.string().trim().min(1),
        workspaceId: z.string().nullable(),
        title: z.string().nullable(),
        provider: z.string(),
        parentSessionKey: z.string().trim().min(1),
        background: z.boolean(),
      }),
      z.object({
        kind: z.literal("turn_before"),
        agentId: z.string().trim().min(1),
        workspaceId: z.string().nullable(),
        title: z.string().nullable(),
        provider: z.string(),
        parentSessionKey: z.string().nullable(),
        background: z.boolean(),
      }),
      z.object({
        kind: z.literal("user_message_updated"),
        agentId: z.string().trim().min(1),
        text: z.string(),
      }),
      z.object({
        kind: z.literal("turn_after"),
        agentId: z.string().trim().min(1),
        workspaceId: z.string().nullable(),
        title: z.string().nullable(),
        provider: z.string(),
        parentSessionKey: z.string().nullable(),
        background: z.boolean(),
        outcome: z.enum(["completed", "failed", "canceled"]),
        summary: z.string().nullable().optional(),
        nativeHeartbeats: z.array(nativeHeartbeatSchema).optional(),
        nativeHeartbeatsObservedAt: z.string().optional(),
        backgroundWork: z.array(backgroundWorkItemSchema).optional(),
        backgroundWorkObservedAt: z.string().optional(),
      }),
      z.object({
        kind: z.literal("permission_before"),
        agentId: z.string().trim().min(1),
        requestId: z.string().trim().min(1),
        title: z.string().optional(),
        parentSessionKey: z.string().nullable().optional(),
        background: z.boolean().optional(),
      }),
      z.object({
        kind: z.literal("permission_after"),
        agentId: z.string().trim().min(1),
      }),
      z.object({
        kind: z.literal("session_closed"),
        agentId: z.string().trim().min(1),
        archived: z.boolean(),
      }),
    ]),
  }),
  z.object({
    type: z.literal("host.cmd_result"),
    requestId: z.string().trim().min(1),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
  }),
  z.object({
    type: z.literal("ping"),
    ts: z.number().optional(),
  }),
]);

export type HostToHubMessage = z.output<typeof hostToHubMessageSchema>;

export const hubToHostMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("host.auth_ok"),
    hubId: z.string(),
    serverId: z.string(),
  }),
  z.object({
    type: z.literal("host.auth_error"),
    error: z.string(),
  }),
  z.object({
    type: z.literal("host.cmd_request"),
    requestId: z.string().trim().min(1),
    command: hostCommandNameSchema,
    payload: z.record(z.string(), z.unknown()),
  }),
  z.object({
    type: z.literal("host.direct_hosts"),
    directHostIds: z.array(z.string()),
  }),
  z.object({
    type: z.literal("pong"),
    ts: z.number().optional(),
  }),
]);

export type HubToHostMessage = z.output<typeof hubToHostMessageSchema>;

// ============================================================================
// 5. Client <-> Hub WebSocket Protocol (/ws/client)
// ============================================================================

export const clientToHubMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("client.auth"),
    password: z.string(),
  }),
  z.object({
    type: z.literal("ping"),
    ts: z.number().optional(),
  }),
]);

export type ClientToHubMessage = z.output<typeof clientToHubMessageSchema>;

export const trackerDeltaSchema = z.object({
  revision: z.number().int().nonnegative(),
  selfHostId: z.string().optional(),
  selfHostLabel: z.string().optional(),
  hosts: z.array(hostInfoSchema).optional(),
  upsertedGoals: z.array(goalSchema).optional(),
  removedGoalIds: z.array(z.string()).optional(),
  goalOrder: z.array(z.string()).optional(),
  upsertedSessions: z.record(z.string(), liveSessionSchema).optional(),
  removedSessionKeys: z.array(z.string()).optional(),
  error: z.string().nullable().optional(),
});

export type TrackerDelta = z.output<typeof trackerDeltaSchema>;

export const hubToClientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("client.auth_ok"),
    hubId: z.string(),
  }),
  z.object({
    type: z.literal("client.auth_error"),
    error: z.string(),
  }),
  z.object({
    type: z.literal("client.snapshot"),
    revision: z.number().int().nonnegative().optional(),
    snapshot: trackerSnapshotSchema,
  }),
  z.object({
    type: z.literal("client.delta"),
    delta: trackerDeltaSchema,
  }),
  z.object({
    type: z.literal("pong"),
    ts: z.number().optional(),
  }),
]);

export type HubToClientMessage = z.output<typeof hubToClientMessageSchema>;

// ============================================================================
// 6. Incremental Snapshot Delta & Daemon Sync Pruning Helpers
// ============================================================================

export function computeTrackerDelta(
  prev: TrackerSnapshot,
  next: TrackerSnapshot,
  revision: number,
): TrackerDelta | null {
  const delta: TrackerDelta = { revision };
  let changed = false;

  if (prev.selfHostId !== next.selfHostId) {
    delta.selfHostId = next.selfHostId;
    changed = true;
  }
  if (prev.selfHostLabel !== next.selfHostLabel) {
    delta.selfHostLabel = next.selfHostLabel;
    changed = true;
  }
  if (prev.error !== next.error) {
    delta.error = next.error;
    changed = true;
  }
  if (JSON.stringify(prev.hosts) !== JSON.stringify(next.hosts)) {
    delta.hosts = next.hosts;
    changed = true;
  }

  // Diff goals
  const prevGoals = new Map<string, string>(prev.goals.map((g) => [g.id, JSON.stringify(g)]));
  const nextIds = new Set<string>();
  const upsertedGoals: Goal[] = [];
  for (const g of next.goals) {
    nextIds.add(g.id);
    if (prevGoals.get(g.id) !== JSON.stringify(g)) {
      upsertedGoals.push(g);
    }
  }
  const removedGoalIds: string[] = [];
  for (const id of prevGoals.keys()) {
    if (!nextIds.has(id)) removedGoalIds.push(id);
  }
  if (upsertedGoals.length > 0) {
    delta.upsertedGoals = upsertedGoals;
    changed = true;
  }
  if (removedGoalIds.length > 0) {
    delta.removedGoalIds = removedGoalIds;
    changed = true;
  }
  const prevOrder = prev.goals.map((g) => g.id);
  const nextOrder = next.goals.map((g) => g.id);
  if (prevOrder.length !== nextOrder.length || prevOrder.some((id, idx) => id !== nextOrder[idx])) {
    delta.goalOrder = nextOrder;
    changed = true;
  }

  // Diff liveSessions
  const upsertedSessions: Record<string, LiveSession> = {};
  let hasUpsertedSessions = false;
  for (const [key, session] of Object.entries(next.liveSessions)) {
    const oldSession = prev.liveSessions[key];
    if (!oldSession || JSON.stringify(oldSession) !== JSON.stringify(session)) {
      upsertedSessions[key] = session;
      hasUpsertedSessions = true;
    }
  }
  const removedSessionKeys: string[] = [];
  for (const key of Object.keys(prev.liveSessions)) {
    if (!(key in next.liveSessions)) removedSessionKeys.push(key);
  }
  if (hasUpsertedSessions) {
    delta.upsertedSessions = upsertedSessions;
    changed = true;
  }
  if (removedSessionKeys.length > 0) {
    delta.removedSessionKeys = removedSessionKeys;
    changed = true;
  }

  return changed ? delta : null;
}

export function applyTrackerDelta(base: TrackerSnapshot, delta: TrackerDelta): TrackerSnapshot {
  const goalMap = new Map<string, Goal>(base.goals.map((g) => [g.id, g]));
  if (delta.removedGoalIds) {
    for (const id of delta.removedGoalIds) goalMap.delete(id);
  }
  if (delta.upsertedGoals) {
    for (const g of delta.upsertedGoals) goalMap.set(g.id, g);
  }

  let goals: Goal[];
  if (delta.goalOrder) {
    const ordered: Goal[] = [];
    const seen = new Set<string>();
    for (const id of delta.goalOrder) {
      const g = goalMap.get(id);
      if (g) {
        ordered.push(g);
        seen.add(id);
      }
    }
    for (const [id, g] of goalMap) {
      if (!seen.has(id)) ordered.push(g);
    }
    goals = ordered;
  } else {
    goals = Array.from(goalMap.values());
  }

  let liveSessions = base.liveSessions;
  if (delta.removedSessionKeys || delta.upsertedSessions) {
    const nextSessions: Record<string, LiveSession> = { ...base.liveSessions };
    if (delta.removedSessionKeys) {
      for (const key of delta.removedSessionKeys) delete nextSessions[key];
    }
    if (delta.upsertedSessions) {
      for (const [key, session] of Object.entries(delta.upsertedSessions)) {
        nextSessions[key] = session;
      }
    }
    liveSessions = nextSessions;
  }

  return {
    selfHostId: delta.selfHostId ?? base.selfHostId,
    selfHostLabel: delta.selfHostLabel ?? base.selfHostLabel,
    hosts: delta.hosts ?? base.hosts,
    goals,
    liveSessions,
    error: delta.error !== undefined ? delta.error : base.error,
  };
}

const RELEVANT_LABEL_KEYS = new Set(["paseo.parent-agent-id", "paseo.parent-server-id"]);
const STALE_CLOSED_AGENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;

function isRelevantMetadataKey(key: string): boolean {
  return key.startsWith("paseo-goal.") || key.startsWith("paseo-issue.");
}

export function pruneDiscoveredAgentForHub(agent: HubDiscoveredAgent): HubDiscoveredAgent {
  const metadata: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(agent.metadata ?? {})) {
    if (isRelevantMetadataKey(k)) metadata[k] = v;
  }
  const labels: Record<string, string> = {};
  for (const [k, v] of Object.entries(agent.labels ?? {})) {
    if (RELEVANT_LABEL_KEYS.has(k)) labels[k] = v;
  }
  return { ...agent, metadata, labels };
}

export function filterAndPruneAgentsForHubSync(
  agents: readonly HubDiscoveredAgent[],
  sessions: readonly LiveSession[],
  nowMs = Date.now(),
): { agents: HubDiscoveredAgent[]; sessions: LiveSession[] } {
  const keptAgents: HubDiscoveredAgent[] = [];
  const keptAgentIds = new Set<string>();

  for (const raw of agents) {
    const pruned = pruneDiscoveredAgentForHub(raw);
    if (pruned.status === "closed") {
      const hasBindingMeta = Object.keys(pruned.metadata).length > 0;
      const lastTs = pruned.lastActivityAt ? Date.parse(pruned.lastActivityAt) : NaN;
      const isRecent = Number.isFinite(lastTs) && nowMs - lastTs <= STALE_CLOSED_AGENT_MAX_AGE_MS;
      if (!hasBindingMeta && !isRecent) continue;
    }
    keptAgents.push(pruned);
    keptAgentIds.add(pruned.agentId);
  }

  const keptSessions = sessions.filter((s) => s.status !== "closed" || keptAgentIds.has(s.agentId));
  return { agents: keptAgents, sessions: keptSessions };
}

// Re-export commonly used schemas for convenience
export { goalInputSchema, goalPatchSchema, goalTimelineEntrySchema, goalTimelineListOutputSchema };
