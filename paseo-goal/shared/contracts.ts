import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { isValidDeadline } from "./deadline.ts";

// ============================================================================
// 1. Core Goal Data Model (Pure Hierarchy Tree + Dependency DAG + Cross-Host Sessions)
// ============================================================================

export const goalStatusSchema = z.enum(["todo", "in_progress", "in_review", "done"]);
export const goalPrioritySchema = z.enum(["P0", "P1", "P2", "P3"]);

const dueAtInputSchema = z.string().trim().min(1).max(64)
  .refine(isValidDeadline, "Use YYYY-MM-DD or an ISO timestamp with timezone")
  .nullable();

// Key results measure outcomes independently of the goal's execution tree.
export const keyResultSchema = z.object({
  id: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(200),
  kind: z.enum(["metric", "boolean"]).default("boolean"),
  currentValue: z.number().finite().default(0),
  targetValue: z.number().finite().default(1),
  comparison: z.enum(["gte", "lte"]).default("gte"),
  unit: z.string().trim().max(40).default(""),
  completed: z.boolean().default(false),
  completedAt: z.string().nullable().default(null),
  dueAt: z.string().nullable().default(null),
});

export const keyResultInputSchema = z.object({
  id: keyResultSchema.shape.id.optional(),
  title: keyResultSchema.shape.title,
  kind: z.enum(["metric", "boolean"]).optional(),
  currentValue: z.number().finite().optional(),
  targetValue: z.number().finite().optional(),
  comparison: z.enum(["gte", "lte"]).optional(),
  unit: z.string().trim().max(40).optional(),
  completed: z.boolean().optional(),
  dueAt: dueAtInputSchema.optional(),
});

export const keyResultsInputSchema = z.array(keyResultInputSchema).max(100).refine(
  (results) => {
    const ids = results.flatMap((result) => result.id ? [result.id] : []);
    return new Set(ids).size === ids.length;
  },
  { message: "KR IDs must be unique within a goal." },
);

export const recoveryModeSchema = z.enum(["notify_only", "retry_errors", "auto_continue"]);

export const computationStatusSchema = z.enum(["running", "stalled", "completed", "failed", "canceled"]);

// Written atomically by an external observer or the computation itself.
export const computationReportSchema = z.object({
  taskId: z.string().trim().min(1).max(80).optional(),
  status: z.enum(["running", "stalled", "completed", "failed", "canceled"]),
  progress: z.number().finite().min(0).max(100).nullable().default(null),
  message: z.string().max(2000).default(""),
  startedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  estimatedCompletionAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

export const computationRegistrationSchema = z.object({
  goalId: z.string().trim().min(1),
  id: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(200),
  progressPath: z.string().trim().min(1).max(4096),
  pid: z.number().int().positive().nullable().default(null),
  staleAfterMs: z.number().int().min(30_000).max(604_800_000).default(600_000),
});

export const computationTaskSchema = z.object({
  id: z.string(),
  serverId: z.string(),
  agentId: z.string(),
  title: z.string(),
  progressPath: z.string(),
  pid: z.number().int().positive().nullable(),
  staleAfterMs: z.number().int().positive(),
  status: computationStatusSchema,
  progress: z.number().min(0).max(100).nullable(),
  message: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  startedAt: z.string().nullable().default(null),
  estimatedCompletionAt: z.string().nullable().default(null),
  lastHeartbeatAt: z.string().nullable(),
  attentionAt: z.string().nullable(),
  handledAt: z.string().nullable(),
  acknowledgedAt: z.string().nullable(),
  lastAgentTurnAt: z.string().nullable().default(null),
});

export const boundSessionRoleSchema = z.enum(["primary", "handoff", "helper"]);

export const boundSessionSchema = z.object({
  serverId: z.string().trim().min(1),
  hostLabel: z.string().default(""),
  agentId: z.string().trim().min(1),
  workspaceId: z.string().nullable().default(null),
  workspaceName: z.string().nullable().default(null),
  title: z.string().default(""),
  provider: z.string().default(""),
  role: boundSessionRoleSchema.default("primary"),
  boundAt: z.string(),
});

export const goalOriginSchema = z.object({
  kind: z.enum(["manual", "handoff", "agent_tool"]).default("manual"),
  sourceSessionKey: z.string().optional(),
  createdBySessionKey: z.string().optional(),
});

export const goalPendingCheckSchema = z.object({
  reason: z.enum(["session_completed_unfinished", "session_failed", "session_closed", "awaiting_review"]),
  sessionKey: z.string(),
  sessionTitle: z.string().default(""),
  summary: z.string().default(""),
  at: z.string(),
});

export const goalRecoverySchema = z.object({
  mode: recoveryModeSchema.default("retry_errors"),
  maxAttempts: z.number().int().min(0).max(5).default(2),
  attempts: z.number().int().min(0).default(0),
  lastAttemptAt: z.string().nullable().default(null),
  pendingCheck: goalPendingCheckSchema.nullable().default(null),
});

export const goalSchema = z.object({
  id: z.string(),
  title: z.string().min(1),
  description: z.string().default(""),
  status: goalStatusSchema.default("todo"),
  priority: goalPrioritySchema.default("P2"),
  // Leaf progress (0-100); parents recursively roll up from active children
  progress: z.number().min(0).max(100).nullable().default(null),
  keyResults: z.array(keyResultSchema).default([]),

  // Two orthogonal relationships between goals:
  // 1) Unlimited arbitrary parent-child nesting
  parentId: z.string().nullable().default(null),
  // 2) Acyclic DAG prerequisite goal IDs
  dependencies: z.array(z.string()).default([]),

  // Cross-host bound Paseo Agent sessions
  sessions: z.array(boundSessionSchema).default([]),
  tasks: z.array(computationTaskSchema).default([]),
  // Separate user consent; intentionally absent from Agent goal_save input.
  taskAutoNudge: z.boolean().default(false),

  // Schedule & duration ledger
  startAt: z.string().nullable().default(null),
  dueAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
  startedAt: z.string().nullable().default(null),
  completedAt: z.string().nullable().default(null),
  activeMs: z.number().nonnegative().default(0),
  archivedAt: z.string().nullable().default(null),

  // Handoff provenance & idempotency
  origin: goalOriginSchema.default({ kind: "manual" }),

  // Unfinished session auto-recovery & human notification state
  recovery: goalRecoverySchema.default({
    mode: "retry_errors",
    maxAttempts: 2,
    attempts: 0,
    lastAttemptAt: null,
    pendingCheck: null,
  }),
});

export const goalInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20_000).default(""),
  status: goalStatusSchema.optional(),
  priority: goalPrioritySchema.optional(),
  progress: z.number().min(0).max(100).nullable().optional(),
  keyResults: keyResultsInputSchema.optional(),
  parentId: z.string().trim().min(1).nullable().optional(),
  dependencies: z.array(z.string().trim().min(1)).max(100).optional(),
  startAt: z.string().trim().min(1).max(64).nullable().optional(),
  dueAt: dueAtInputSchema.optional(),
  recoveryMode: recoveryModeSchema.optional(),
});

export const goalPatchSchema = z.object({
  id: z.string().trim().min(1),
  title: z.string().trim().min(1).max(200).optional(),
  description: z.string().max(20_000).optional(),
  status: goalStatusSchema.optional(),
  priority: goalPrioritySchema.optional(),
  progress: z.number().min(0).max(100).nullable().optional(),
  keyResults: keyResultsInputSchema.optional(),
  parentId: z.string().trim().min(1).nullable().optional(),
  dependencies: z.array(z.string().trim().min(1)).max(100).optional(),
  startAt: z.string().trim().min(1).max(64).nullable().optional(),
  dueAt: dueAtInputSchema.optional(),
  recoveryMode: recoveryModeSchema.optional(),
  clearPendingCheck: z.boolean().optional(),
  taskAutoNudge: z.boolean().optional(),
  removeTaskId: z.string().trim().min(1).optional(),
  dismissTaskId: z.string().trim().min(1).optional(),
});

// ============================================================================
// 2. Multi-Host Fleet & Live Paseo Session Telemetry (ephemeral, synced live)
// ============================================================================

export const hostInfoSchema = z.object({
  serverId: z.string(),
  label: z.string(),
  self: z.boolean().default(false),
  status: z.enum(["online", "offline", "connecting", "error", "disabled"]).default("online"),
});

export const liveSessionStatusSchema = z.enum(["initializing", "idle", "running", "error", "closed"]);

export const liveSessionSchema = z.object({
  key: z.string(), // `${serverId}:${agentId}`
  serverId: z.string(),
  hostLabel: z.string().default(""),
  hostOnline: z.boolean().default(true),
  agentId: z.string(),
  workspaceId: z.string().nullable().default(null),
  workspaceName: z.string().nullable().default(null),
  title: z.string().default(""),
  provider: z.string().default(""),
  status: liveSessionStatusSchema,
  requiresAttention: z.boolean().default(false),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().default(null),
  pendingPermissionId: z.string().nullable().default(null),
  pendingPermissionTitle: z.string().nullable().default(null),
  turnStartedAt: z.string().nullable().default(null),
  lastActivityAt: z.string().nullable().default(null),
  lastSummary: z.string().nullable().default(null),
  parentSessionKey: z.string().nullable().default(null),
  background: z.boolean().default(false),
  computationActive: z.boolean().optional(),
});

export const trackerSnapshotSchema = z.object({
  selfHostId: z.string().default("local"),
  selfHostLabel: z.string().default("本机"),
  hosts: z.array(hostInfoSchema).default([]),
  goals: z.array(goalSchema),
  liveSessions: z.record(z.string(), liveSessionSchema),
  error: z.string().nullable().default(null),
});

export type GoalStatus = z.infer<typeof goalStatusSchema>;
export type ComputationTask = z.infer<typeof computationTaskSchema>;
export type ComputationRegistration = z.infer<typeof computationRegistrationSchema>;
export type GoalPriority = z.infer<typeof goalPrioritySchema>;
export type KeyResult = z.infer<typeof keyResultSchema>;
export type KeyResultInput = z.infer<typeof keyResultInputSchema>;
export type RecoveryMode = z.infer<typeof recoveryModeSchema>;
export type BoundSessionRole = z.infer<typeof boundSessionRoleSchema>;
export type BoundSession = z.infer<typeof boundSessionSchema>;
export type GoalOrigin = z.infer<typeof goalOriginSchema>;
export type GoalPendingCheck = z.infer<typeof goalPendingCheckSchema>;
export type GoalRecovery = z.infer<typeof goalRecoverySchema>;
export type Goal = z.infer<typeof goalSchema>;
export type GoalInput = z.infer<typeof goalInputSchema>;
export type GoalPatch = z.infer<typeof goalPatchSchema>;
export type HostInfo = z.infer<typeof hostInfoSchema>;
export type LiveSessionStatus = z.infer<typeof liveSessionStatusSchema>;
export type LiveSession = z.infer<typeof liveSessionSchema>;
export type TrackerSnapshot = z.infer<typeof trackerSnapshotSchema>;

// ============================================================================
// 3. RPC & Subscription Contracts
// ============================================================================

export const getSnapshot = defineRpc({
  name: "goal.snapshot",
  input: z.object({}),
  output: trackerSnapshotSchema,
});

export const subscribeTracker = defineSubscription({
  name: "goal.subscribe",
  input: z.object({}),
  event: trackerSnapshotSchema,
});

export const saveGoal = defineRpc({
  name: "goal.save",
  input: goalInputSchema,
  output: trackerSnapshotSchema,
});

export const patchGoal = defineRpc({
  name: "goal.patch",
  input: goalPatchSchema,
  output: trackerSnapshotSchema,
});

export const archiveGoal = defineRpc({
  name: "goal.archive",
  input: z.object({
    id: z.string().trim().min(1),
    archived: z.boolean(),
  }),
  output: trackerSnapshotSchema,
});

export const removeGoal = defineRpc({
  name: "goal.remove",
  input: z.object({
    id: z.string().trim().min(1),
    cascade: z.boolean().default(false),
  }),
  output: trackerSnapshotSchema,
});

export const bindSession = defineRpc({
  name: "goal.session.bind",
  input: z.object({
    goalId: z.string().trim().min(1),
    serverId: z.string().trim().min(1).optional(),
    hostLabel: z.string().optional(),
    agentId: z.string().trim().min(1),
    workspaceId: z.string().nullable().optional(),
    workspaceName: z.string().nullable().optional(),
    title: z.string().optional(),
    provider: z.string().optional(),
    role: boundSessionRoleSchema.optional(),
  }),
  output: trackerSnapshotSchema,
});

export const unbindSession = defineRpc({
  name: "goal.session.unbind",
  input: z.object({
    goalId: z.string().trim().min(1),
    serverId: z.string().trim().min(1).optional(),
    agentId: z.string().trim().min(1),
  }),
  output: trackerSnapshotSchema,
});

export const approveSessionPermission = defineRpc({
  name: "goal.session.approve",
  input: z.object({
    serverId: z.string().trim().min(1),
    agentId: z.string().trim().min(1),
    requestId: z.string().trim().min(1).optional(),
  }),
  output: trackerSnapshotSchema,
});

export const resumeGoalSession = defineRpc({
  name: "goal.session.resume",
  input: z.object({
    goalId: z.string().trim().min(1),
    serverId: z.string().trim().min(1),
    agentId: z.string().trim().min(1),
    prompt: z.string().trim().max(4000).optional(),
  }),
  output: trackerSnapshotSchema,
});

export const dispatchGoalSession = defineRpc({
  name: "goal.session.dispatch",
  input: z.object({
    goalId: z.string().trim().min(1),
    serverId: z.string().trim().min(1).optional(),
    workspaceId: z.string().trim().min(1).optional(),
    provider: z.string().trim().min(1).optional(),
    prompt: z.string().trim().max(4000).optional(),
  }),
  output: trackerSnapshotSchema,
});

export const refreshSessions = defineRpc({
  name: "goal.sessions.refresh",
  input: z.object({}),
  output: trackerSnapshotSchema,
});
