import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

// ============================================================================
// 1. Core Unified Primitives: Access Modes, Approvals, Lifetimes, Context
// ============================================================================

export const accessModeSchema = z.enum(["shared", "exclusive"]);
export const approvalPolicySchema = z.enum(["auto", "manual"]);
export const writeApprovalSchema = z.enum(["auto", "manual", "disabled"]);
export const lifetimeSchema = z.enum(["transient", "persistent"]);

export const grantContextSchema = z.object({
  workspaceId: z.string().optional(),
  cwd: z.string().optional(),
  env: z.record(z.string(), z.string()).optional(),
  promptHints: z.array(z.string()).optional(),
});

export const resourcePolicySchema = z.object({
  allowedModes: z.array(accessModeSchema).min(1).default(["shared", "exclusive"]),
  defaultMode: accessModeSchema.default("exclusive"),
  defaultLifetime: lifetimeSchema.default("transient"),
  defaultAcquire: z.boolean().default(false),
  approval: z.object({
    shared: approvalPolicySchema.default("auto"),
    exclusive: approvalPolicySchema.default("auto"),
    write: writeApprovalSchema.default("disabled"),
  }).default({ shared: "auto", exclusive: "auto", write: "disabled" }),
});

export const resourceItemInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).default(""),
  config: z.record(z.string(), z.unknown()).optional(),
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().max(4096)).optional(),
});

export const resourceItemSchema = resourceItemInputSchema.extend({ id: z.string() });

export const resourceInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  driverType: z.string().trim().min(1).max(80).default("generic"),
  name: z.string().trim().min(1).max(160),
  description: z.string().trim().max(2000).default(""),
  config: z.record(z.string(), z.unknown()).default({}),
  policy: resourcePolicySchema.optional(),
  items: z.array(resourceItemInputSchema).max(100).default([]),
});

export const resourceSchema = z.object({
  id: z.string(),
  driverType: z.string(),
  name: z.string(),
  description: z.string(),
  config: z.record(z.string(), z.unknown()),
  policy: resourcePolicySchema,
  items: z.array(resourceItemSchema),
  createdAt: z.string(),
});

// ============================================================================
// 2. Unified Operation Ticket (Acquire & Write in one table)
// ============================================================================

export const operationKindSchema = z.enum(["acquire", "write"]);
export const operationStatusSchema = z.enum(["pending", "active", "applied", "rejected", "released"]);

export const resourceOperationSchema = z.object({
  id: z.string(),
  kind: operationKindSchema,
  resourceId: z.string(),
  itemId: z.string().nullable(),
  ownerId: z.string(),
  ownerLabel: z.string().default(""),
  ownerAgentId: z.string().nullable().default(null),
  reason: z.string().max(2000).default(""),
  status: operationStatusSchema,

  // Acquire fields
  mode: accessModeSchema.optional(),
  lifetime: lifetimeSchema.optional(),
  grantState: z.record(z.string(), z.unknown()).optional(),
  grantContext: grantContextSchema.optional(),

  // Write fields (deliverable / admission)
  sourceHandleId: z.string().nullable().optional(),
  writePayload: z.record(z.string(), z.unknown()).optional(),
  writeResult: z.record(z.string(), z.unknown()).optional(),

  decidedBy: z.enum(["auto", "agent", "human"]).optional(),
  note: z.string().max(2000).optional(),
  createdAt: z.string(),
  decidedAt: z.string().optional(),
  releasedAt: z.string().optional(),
});

export const writePreviewSchema = z.object({
  opId: z.string(),
  driverType: z.string(),
  summary: z.string(),
  details: z.record(z.string(), z.unknown()).default({}),
  warnings: z.array(z.string()).default([]),
  canApply: z.boolean().default(true),
});

// ============================================================================
// 3. Flat Goal (Pure, Durable Intent Anchor)
// ============================================================================

export const desiredBindingSchema = z.object({
  resourceId: z.string(),
  itemId: z.string().nullable().default(null),
  mode: accessModeSchema.optional(),
  lifetime: lifetimeSchema.optional(),
});

export const goalStatusSchema = z.enum(["queued", "active", "blocked", "review", "done", "canceled"]);

export const blockReasonSchema = z.object({
  kind: z.enum(["permission", "escalation", "guardrail"]),
  summary: z.string().max(4000),
  options: z.array(z.string().max(300)).max(8).default([]),
  recommendation: z.string().max(1000).optional(),
  createdAt: z.string(),
});

export const goalInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  title: z.string().trim().min(1).max(200),
  intent: z.string().trim().max(20_000).default(""),
  priority: z.number().int().min(0).max(3).default(2),
  dependencies: z.array(z.string()).max(100).default([]),
  bindings: z.array(desiredBindingSchema).max(100).default([]),
  // Optional convenience shortcuts: auto-creates or reuses matching git-branch / agent-session resources
  quickGit: z.object({
    repoPath: z.string().trim().min(1).max(4096),
    targetBranch: z.string().trim().min(1).max(200).default("HEAD"),
  }).optional(),
  quickSession: z.object({
    provider: z.string().trim().min(1).max(200).default("codex"),
    cwd: z.string().trim().max(4096).optional(),
  }).optional(),
});

export const goalSchema = z.object({
  id: z.string(),
  title: z.string(),
  intent: z.string(),
  priority: z.number().int().min(0).max(3),
  dependencies: z.array(z.string()),
  bindings: z.array(desiredBindingSchema),
  status: goalStatusSchema,
  attempts: z.number().int().nonnegative().default(0),
  feedback: z.string().max(4000).optional(),
  blockReason: blockReasonSchema.nullable().default(null),
  summary: z.string().max(8000).nullable().default(null),
  checks: z.string().max(4000).nullable().default(null),
  archivedAt: z.string().nullable().default(null),
  createdAt: z.string(),
  updatedAt: z.string(),
});

// ============================================================================
// 4. Settings, Driver Catalog, Inbox & Snapshot
// ============================================================================

export const driverInfoSchema = z.object({
  type: z.string(),
  label: z.string(),
  description: z.string(),
  external: z.boolean().default(false),
  defaultPolicy: resourcePolicySchema,
});

export const kernelSettingsSchema = z.object({
  version: z.literal(4).default(4),
  autoApproveMissionTools: z.boolean().default(true),
});

export const inboxItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["acquire", "write", "blocked", "review"]),
  goalId: z.string().nullable().default(null),
  opId: z.string().nullable().default(null),
  resourceId: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  title: z.string(),
  summary: z.string(),
  createdAt: z.string(),
});

export const snapshotSchema = z.object({
  settings: kernelSettingsSchema,
  drivers: z.array(driverInfoSchema),
  goals: z.array(goalSchema),
  resources: z.array(resourceSchema),
  operations: z.array(resourceOperationSchema),
  inbox: z.array(inboxItemSchema),
  error: z.string().nullable(),
});

export type AccessMode = z.infer<typeof accessModeSchema>;
export type ApprovalPolicy = z.infer<typeof approvalPolicySchema>;
export type WriteApproval = z.infer<typeof writeApprovalSchema>;
export type Lifetime = z.infer<typeof lifetimeSchema>;
export type GrantContext = z.infer<typeof grantContextSchema>;
export type ResourcePolicy = z.infer<typeof resourcePolicySchema>;
export type ResourceItemInput = z.infer<typeof resourceItemInputSchema>;
export type ResourceItem = z.infer<typeof resourceItemSchema>;
export type ResourceInput = z.infer<typeof resourceInputSchema>;
export type Resource = z.infer<typeof resourceSchema>;
export type OperationKind = z.infer<typeof operationKindSchema>;
export type OperationStatus = z.infer<typeof operationStatusSchema>;
export type ResourceOperation = z.infer<typeof resourceOperationSchema>;
export type WritePreview = z.infer<typeof writePreviewSchema>;
export type DesiredBinding = z.infer<typeof desiredBindingSchema>;
export type GoalStatus = z.infer<typeof goalStatusSchema>;
export type BlockReason = z.infer<typeof blockReasonSchema>;
export type GoalInput = z.infer<typeof goalInputSchema>;
export type Goal = z.infer<typeof goalSchema>;
export type DriverInfo = z.infer<typeof driverInfoSchema>;
export type KernelSettings = z.infer<typeof kernelSettingsSchema>;
export type InboxItem = z.infer<typeof inboxItemSchema>;
export type MissionSnapshot = z.infer<typeof snapshotSchema>;

// ============================================================================
// 5. Minimal v4 RPCs (12 RPCs + 1 Subscription)
// ============================================================================

export const getSnapshot = defineRpc({
  name: "mission.snapshot",
  input: z.object({}),
  output: snapshotSchema,
});

export const subscribeMission = defineSubscription({
  name: "mission.subscribe",
  input: z.object({}),
  event: snapshotSchema,
});

export const updateSettings = defineRpc({
  name: "mission.settings.update",
  input: z.object({ autoApproveMissionTools: z.boolean().optional() }),
  output: snapshotSchema,
});

// Goals
export const saveGoal = defineRpc({
  name: "mission.goal.save",
  input: goalInputSchema,
  output: snapshotSchema,
});

export const actOnGoal = defineRpc({
  name: "mission.goal.act",
  input: z.object({
    id: z.string(),
    action: z.enum(["resume", "relay", "complete", "cancel", "archive", "unarchive"]),
    feedback: z.string().trim().max(4000).optional(),
  }),
  output: snapshotSchema,
});

export const archiveFinishedGoals = defineRpc({
  name: "mission.goal.archive_finished",
  input: z.object({}),
  output: snapshotSchema,
});

export const removeGoal = defineRpc({
  name: "mission.goal.remove",
  input: z.object({ id: z.string() }),
  output: snapshotSchema,
});

export const openStudioSession = defineRpc({
  name: "mission.studio.open",
  input: z.object({
    kind: z.enum(["goal", "resource"]),
    provider: z.string().trim().min(1).max(200).optional(),
  }),
  output: z.object({
    workspaceId: z.string(),
    agentId: z.string(),
  }),
});

// Resources
export const saveResource = defineRpc({
  name: "mission.resource.save",
  input: resourceInputSchema,
  output: snapshotSchema,
});

export const removeResource = defineRpc({
  name: "mission.resource.remove",
  input: z.object({ id: z.string() }),
  output: snapshotSchema,
});

// Unified Operations (Acquire / Write / Decide / Release / Preview / Handle Action)
export const submitOperation = defineRpc({
  name: "mission.op.submit",
  input: z.object({
    kind: operationKindSchema,
    resourceId: z.string(),
    itemId: z.string().nullable().default(null),
    ownerId: z.string(),
    ownerLabel: z.string().default(""),
    ownerAgentId: z.string().nullable().default(null),
    mode: accessModeSchema.optional(),
    lifetime: lifetimeSchema.optional(),
    reason: z.string().trim().max(2000).default(""),
    sourceHandleId: z.string().nullable().optional(),
    writePayload: z.record(z.string(), z.unknown()).optional(),
  }),
  output: snapshotSchema,
});

export const decideOperation = defineRpc({
  name: "mission.op.decide",
  input: z.object({
    opId: z.string(),
    decision: z.enum(["approve", "reject"]),
    itemId: z.string().optional(),
    payloadPatch: z.record(z.string(), z.unknown()).optional(),
    note: z.string().trim().max(2000).optional(),
  }),
  output: snapshotSchema,
});

export const releaseOperation = defineRpc({
  name: "mission.op.release",
  input: z.object({
    opId: z.string(),
    note: z.string().trim().max(2000).optional(),
  }),
  output: snapshotSchema,
});

export const previewWriteOperation = defineRpc({
  name: "mission.op.preview_write",
  input: z.object({ opId: z.string() }),
  output: writePreviewSchema,
});

export const handleDriverAction = defineRpc({
  name: "mission.op.driver_action",
  input: z.object({
    opId: z.string(),
    action: z.string().trim().min(1).max(80),
    payload: z.record(z.string(), z.unknown()).optional(),
  }),
  output: snapshotSchema,
});
