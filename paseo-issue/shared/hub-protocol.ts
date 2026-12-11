import { z } from "zod";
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
    snapshot: trackerSnapshotSchema,
  }),
  z.object({
    type: z.literal("pong"),
    ts: z.number().optional(),
  }),
]);

export type HubToClientMessage = z.output<typeof hubToClientMessageSchema>;

// Re-export commonly used schemas for convenience
export { goalInputSchema, goalPatchSchema, goalTimelineEntrySchema, goalTimelineListOutputSchema };
