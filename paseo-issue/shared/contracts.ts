import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import { isValidDeadline } from "./deadline.ts";

// ============================================================================
// 1. Core Goal Data Model (Pure Hierarchy Tree + Dependency DAG + Cross-Host Sessions)
// ============================================================================

export const goalStatusSchema = z.enum(["todo", "in_progress", "in_review", "done"]);
export const goalPrioritySchema = z.number().int().min(0).max(4);
export const goalLabelSchema = z.string().trim().min(1).max(32);
export const goalLabelsSchema = z.array(goalLabelSchema).max(20);

export const timelineActorSchema = z.object({
  kind: z.enum(["human", "agent", "system"]),
  label: z.string().trim().min(1).max(120),
  serverId: z.string().trim().min(1).optional(),
  agentId: z.string().trim().min(1).optional(),
  provider: z.string().max(64).optional(),
});

export const commentPreviewSchema = z.object({
  authorLabel: z.string(),
  snippet: z.string(),
  at: z.string(),
});

export const commentAttentionKindSchema = z.enum(["question", "review", "permission", "session_stopped"]);
export const commentAttentionStatusSchema = z.enum(["open", "resolved", "dismissed"]);

export const commentAttentionSchema = z.object({
  kind: commentAttentionKindSchema.default("question"),
  status: commentAttentionStatusSchema.default("open"),
  requestId: z.string().nullable().optional(),
  resolution: z.string().nullable().optional(),
  resolvedAt: z.string().nullable().optional(),
  resolvedByCommentId: z.string().nullable().optional(),
});

export const openAttentionSummarySchema = z.object({
  commentId: z.string(),
  kind: commentAttentionKindSchema,
  author: timelineActorSchema,
  snippet: z.string(),
  createdAt: z.string(),
});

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
export const computationStalledReasonSchema = z.enum([
  "heartbeat_timeout",
  "progress_timeout",
  "process_exited",
  "reported",
]);

// Written atomically by an external observer or the computation itself.
export const computationReportSchema = z.object({
  taskId: z.string().trim().min(1).max(80).optional(),
  status: z.enum(["running", "stalled", "completed", "failed", "canceled"]),
  progress: z.number().finite().min(0).max(100).nullable().default(null),
  message: z.string().max(2000).default(""),
  startedAt: z.iso.datetime({ offset: true }).nullable().optional(),
  estimatedCompletionAt: z.iso.datetime({ offset: true }).nullable().optional(),
  progressUpdatedAt: z.iso.datetime({ offset: true }).nullable().optional(),
});

export const computationRegistrationSchema = z.object({
  goalId: z.string().trim().min(1),
  id: z.string().trim().min(1).max(80),
  title: z.string().trim().min(1).max(200),
  progressPath: z.string().trim().min(1).max(4096),
  pid: z.number().int().positive().nullable().default(null),
  staleAfterMs: z.number().int().min(30_000).max(604_800_000).default(600_000),
  progressStaleAfterMs: z.number().int().min(30_000).max(604_800_000).nullable().default(null),
});

export const computationTaskSchema = z.object({
  id: z.string(),
  serverId: z.string(),
  agentId: z.string(),
  title: z.string(),
  progressPath: z.string(),
  pid: z.number().int().positive().nullable(),
  staleAfterMs: z.number().int().positive(),
  progressStaleAfterMs: z.number().int().positive().nullable().default(null),
  status: computationStatusSchema,
  stalledReason: computationStalledReasonSchema.nullable().default(null),
  progress: z.number().min(0).max(100).nullable(),
  message: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  startedAt: z.string().nullable().default(null),
  estimatedCompletionAt: z.string().nullable().default(null),
  lastHeartbeatAt: z.string().nullable(),
  lastProgressAt: z.string().nullable().default(null),
  attentionAt: z.string().nullable(),
  handledAt: z.string().nullable(),
  acknowledgedAt: z.string().nullable(),
  lastAgentTurnAt: z.string().nullable().default(null),
  observedByRemote: z.boolean().default(false),
});

export const remoteObservedComputationSchema = computationTaskSchema.extend({
  goalId: z.string().trim().min(1),
  hubServerId: z.string().trim().min(1),
});

export const boundSessionRoleSchema = z.enum(["primary", "handoff", "helper", "subagent"]);

export const boundSessionSchema = z.object({
  serverId: z.string().trim().min(1),
  hostLabel: z.string().default(""),
  agentId: z.string().trim().min(1),
  workspaceId: z.string().nullable().default(null),
  workspaceName: z.string().nullable().default(null),
  title: z.string().default(""),
  provider: z.string().default(""),
  role: boundSessionRoleSchema.default("primary"),
  parentSessionKey: z.string().nullable().optional(),
  boundAt: z.string(),
});

export const goalOriginSchema = z.object({
  kind: z.enum(["manual", "handoff", "agent_tool"]).default("manual"),
  sourceSessionKey: z.string().optional(),
  createdBySessionKey: z.string().optional(),
});

export const goalPendingCheckReasonSchema = z.enum([
  "session_completed_unfinished",
  "session_failed",
  "session_closed",
  "host_offline",
  "subagent_stalled",
  "subagent_failed",
  "partial_session_failed",
  "partial_host_offline",
  "awaiting_review",
]);

export const goalPendingCheckSchema = z.object({
  reason: goalPendingCheckReasonSchema,
  scope: z.enum(["goal", "partial"]).optional(),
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
  dismissedErrors: z.record(z.string(), z.string()).default({}),
});

export const goalActivityEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("created"),
    origin: z.enum(["manual", "handoff", "agent_tool"]),
  }),
  z.object({
    type: z.literal("status_changed"),
    from: goalStatusSchema,
    to: goalStatusSchema,
  }),
  z.object({
    type: z.literal("labels_changed"),
    added: z.array(z.string()),
    removed: z.array(z.string()),
  }),
  z.object({
    type: z.literal("priority_changed"),
    from: goalPrioritySchema,
    to: goalPrioritySchema,
  }),
  z.object({
    type: z.literal("due_changed"),
    from: z.string().nullable(),
    to: z.string().nullable(),
  }),
  z.object({
    type: z.literal("parent_changed"),
    fromId: z.string().nullable(),
    fromLabel: z.string().nullable(),
    toId: z.string().nullable(),
    toLabel: z.string().nullable(),
  }),
  z.object({
    type: z.literal("deps_changed"),
    added: z.array(z.string()),
    removed: z.array(z.string()),
  }),
  z.object({
    type: z.literal("kr_changed"),
    summary: z.string(),
  }),
  z.object({
    type: z.literal("session_bound"),
    serverId: z.string(),
    agentId: z.string(),
    sessionTitle: z.string(),
    role: boundSessionRoleSchema,
  }),
  z.object({
    type: z.literal("session_unbound"),
    serverId: z.string(),
    agentId: z.string(),
    sessionTitle: z.string(),
  }),
  z.object({
    type: z.literal("recovery_event"),
    reason: z.string(),
    summary: z.string(),
  }),
  z.object({
    type: z.literal("computation_event"),
    taskId: z.string(),
    taskTitle: z.string(),
    status: computationStatusSchema,
    progress: z.number().min(0).max(100).nullable(),
    message: z.string(),
  }),
  z.object({
    type: z.literal("archived"),
    archived: z.boolean(),
  }),
]);

export const goalCommentEntrySchema = z.object({
  id: z.string(),
  goalId: z.string(),
  kind: z.literal("comment"),
  createdAt: z.string(),
  updatedAt: z.string().nullable().default(null),
  author: timelineActorSchema,
  body: z.string(),
  replyToId: z.string().nullable().optional(),
  attention: commentAttentionSchema.nullable().optional(),
});

export const goalActivityEntrySchema = z.object({
  id: z.string(),
  goalId: z.string(),
  kind: z.literal("activity"),
  createdAt: z.string(),
  actor: timelineActorSchema,
  event: goalActivityEventSchema,
});

export const goalTimelineEntrySchema = z.discriminatedUnion("kind", [
  goalCommentEntrySchema,
  goalActivityEntrySchema,
]);

export const goalTimelineListOutputSchema = z.object({
  entries: z.array(goalTimelineEntrySchema),
  total: z.number().int().nonnegative(),
});

export const goalSchema = z.object({
  id: z.string(),
  identifier: z.string().trim().max(32).default(""),
  title: z.string().min(1),
  description: z.string().default(""),
  status: goalStatusSchema.default("todo"),
  priority: goalPrioritySchema.default(0),
  labels: goalLabelsSchema.default([]),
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
  // Subagent session keys explicitly unbound by the user so auto-binding respects opt-out
  excludedSessions: z.array(z.string()).default([]),
  tasks: z.array(computationTaskSchema).default([]),
  // Separate user consent; intentionally absent from Agent goal_save input.
  taskAutoNudge: z.boolean().default(false),

  // Lightweight timeline summary (full entries live in per-goal JSONL timeline store)
  commentCount: z.number().int().nonnegative().default(0),
  lastActivityAt: z.string().nullable().default(null),
  lastCommentPreview: commentPreviewSchema.nullable().default(null),
  openAttentions: z.array(openAttentionSummarySchema).default([]),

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
    dismissedErrors: {},
  }),
});

export const goalInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(200),
  description: z.string().max(20_000).default(""),
  status: goalStatusSchema.optional(),
  priority: goalPrioritySchema.optional(),
  labels: goalLabelsSchema.optional(),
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
  labels: goalLabelsSchema.optional(),
  progress: z.number().min(0).max(100).nullable().optional(),
  keyResults: keyResultsInputSchema.optional(),
  parentId: z.string().trim().min(1).nullable().optional(),
  dependencies: z.array(z.string().trim().min(1)).max(100).optional(),
  startAt: z.string().trim().min(1).max(64).nullable().optional(),
  dueAt: dueAtInputSchema.optional(),
  recoveryMode: recoveryModeSchema.optional(),
  clearPendingCheck: z.boolean().optional(),
  dismissErrorSessionKey: z.string().trim().min(1).optional(),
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

export const nativeHeartbeatSchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  startedAt: z.string(),
  lastWakeAt: z.string().nullable(),
  lastRunId: z.string().nullable(),
  lastTurnId: z.string().nullable(),
  lastOutcome: z.enum(["unknown", "running", "completed", "failed", "canceled"]),
});
export type NativeHeartbeat = z.infer<typeof nativeHeartbeatSchema>;

export const backgroundWorkItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  description: z.string().nullable().default(null),
  command: z.string().nullable().optional(),
  startedAt: z.string(),
});
export type BackgroundWorkItem = z.infer<typeof backgroundWorkItemSchema>;

export const liveSessionSchema = z.object({
  key: z.string(), // `${serverId}:${agentId}`
  serverId: z.string(),
  hostLabel: z.string().default(""),
  hostOnline: z.boolean().default(true),
  agentId: z.string(),
  workspaceId: z.string().nullable().default(null),
  workspaceName: z.string().nullable().default(null),
  workspaceTitle: z.string().nullable().default(null),
  agentTitle: z.string().nullable().default(null),
  branch: z.string().nullable().default(null),
  title: z.string().default(""),
  provider: z.string().default(""),
  status: liveSessionStatusSchema,
  requiresAttention: z.boolean().default(false),
  attentionReason: z.enum(["finished", "error", "permission"]).nullable().default(null),
  attentionTimestamp: z.string().nullable().default(null),
  pendingPermissionId: z.string().nullable().default(null),
  pendingPermissionTitle: z.string().nullable().default(null),
  turnStartedAt: z.string().nullable().default(null),
  lastActivityAt: z.string().nullable().default(null),
  lastError: z.string().nullable().default(null),
  lastUserMessage: z.string().nullable().default(null),
  lastUserMessageAt: z.string().nullable().default(null),
  lastSummary: z.string().nullable().default(null),
  parentSessionKey: z.string().nullable().default(null),
  background: z.boolean().default(false),
  computationActive: z.boolean().optional(),
  nativeHeartbeats: z.array(nativeHeartbeatSchema).optional(),
  nativeHeartbeatsObservedAt: z.string().nullable().optional(),
  backgroundWork: z.array(backgroundWorkItemSchema).optional(),
  backgroundWorkObservedAt: z.string().nullable().optional(),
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
export type GoalPriority = z.infer<typeof goalPrioritySchema>;
export type ComputationStatus = z.infer<typeof computationStatusSchema>;
export type ComputationStalledReason = z.infer<typeof computationStalledReasonSchema>;
export type ComputationTask = z.infer<typeof computationTaskSchema>;
export type ComputationRegistration = z.infer<typeof computationRegistrationSchema>;
export type RemoteObservedComputation = z.infer<typeof remoteObservedComputationSchema>;
export type GoalPendingCheckReason = z.infer<typeof goalPendingCheckReasonSchema>;
export type TimelineActor = z.infer<typeof timelineActorSchema>;
export type CommentPreview = z.infer<typeof commentPreviewSchema>;
export type CommentAttentionKind = z.infer<typeof commentAttentionKindSchema>;
export type CommentAttentionStatus = z.infer<typeof commentAttentionStatusSchema>;
export type CommentAttention = z.infer<typeof commentAttentionSchema>;
export type OpenAttentionSummary = z.infer<typeof openAttentionSummarySchema>;
export type GoalActivityEvent = z.infer<typeof goalActivityEventSchema>;
export type GoalCommentEntry = z.infer<typeof goalCommentEntrySchema>;
export type GoalActivityEntry = z.infer<typeof goalActivityEntrySchema>;
export type GoalTimelineEntry = z.infer<typeof goalTimelineEntrySchema>;
export type GoalTimelineListOutput = z.infer<typeof goalTimelineListOutputSchema>;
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

export const listGoalTimeline = defineRpc({
  name: "goal.timeline.list",
  input: z.object({
    goalId: z.string().trim().min(1),
    limit: z.number().int().min(1).max(500).optional(),
    kind: z.enum(["all", "comment", "activity"]).optional(),
  }),
  output: goalTimelineListOutputSchema,
});

export const addGoalComment = defineRpc({
  name: "goal.comment.add",
  input: z.object({
    goalId: z.string().trim().min(1),
    body: z.string().max(20_000).refine((s) => s.trim().length > 0, "评论内容不能为空"),
    nextStatus: goalStatusSchema.optional(),
    needsHuman: z.boolean().optional(),
    attentionKind: commentAttentionKindSchema.optional(),
    replyToId: z.string().trim().min(1).optional(),
    resolveAttentionId: z.string().trim().min(1).optional(),
    notifyAgent: z.boolean().optional(),
  }),
  output: z.object({
    snapshot: trackerSnapshotSchema,
    entry: goalCommentEntrySchema,
  }),
});

export const resolveGoalAttention = defineRpc({
  name: "goal.comment.resolve",
  input: z.object({
    goalId: z.string().trim().min(1),
    entryId: z.string().trim().min(1),
    action: z.enum(["resolve", "dismiss"]).default("resolve"),
    resolution: z.string().trim().max(120).optional(),
  }),
  output: trackerSnapshotSchema,
});

export const deleteGoalComment = defineRpc({
  name: "goal.comment.delete",
  input: z.object({
    goalId: z.string().trim().min(1),
    entryId: z.string().trim().min(1),
  }),
  output: trackerSnapshotSchema,
});
