import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import type { Goal, GoalPriority } from "./contracts.ts";
import { getIssuePriority } from "./priority.ts";

// ============================================================================
// 1. Resource Registry, Probe SPI & Lease Data Model (M1 + M2)
// ============================================================================

export const resourceKindSchema = z.enum([
  "paseo_host",
  "api_quota",
  "capacity",
  "quota",
  "stock",
  "human",
]);
export type ResourceKind = z.infer<typeof resourceKindSchema>;

export const resourceProbeTypeSchema = z.enum([
  "builtin:paseo-host",
  "builtin:disk",
  "builtin:local-gpu",
  "builtin:manual",
  "builtin:paseo-inbox",
  "command",
]);
export type ResourceProbeType = z.infer<typeof resourceProbeTypeSchema>;

export const resourceProbeConfigSchema = z.object({
  type: resourceProbeTypeSchema.default("builtin:manual"),
  path: z.string().trim().max(4096).optional(),
  command: z.string().trim().max(2000).optional(),
  timeoutMs: z.number().int().min(500).max(60_000).default(8_000),
  intervalMs: z.number().int().min(5_000).max(86_400_000).optional(),
});
export type ResourceProbeConfig = z.infer<typeof resourceProbeConfigSchema>;

export const leaseDriverConfigSchema = z.object({
  acquireCmd: z.string().trim().max(2000).optional(),
  releaseCmd: z.string().trim().max(2000).optional(),
  pauseCmd: z.string().trim().max(2000).optional(),
  resumeCmd: z.string().trim().max(2000).optional(),
  spillCmd: z.string().trim().max(2000).optional(),
  restoreCmd: z.string().trim().max(2000).optional(),
});
export type LeaseDriverConfig = z.infer<typeof leaseDriverConfigSchema>;

export const resourceDefinitionSchema = z.object({
  id: z.string().trim().min(1).max(80),
  identifier: z.string().trim().max(32).default(""),
  name: z.string().trim().min(1).max(120),
  scope: z.string().trim().min(1).max(120).default("global"),
  kind: resourceKindSchema,
  unit: z.string().trim().min(1).max(24),
  capacity: z.number().finite().min(0),
  safetyMargin: z.number().finite().min(0).default(0),
  spillTarget: z.string().trim().max(1024).nullable().default(null),
  hostId: z.string().trim().max(120).nullable().optional(),
  agentProviders: z.array(z.string().trim().min(1).max(64)).default([]),
  resetAt: z.string().nullable().optional(),
  probe: resourceProbeConfigSchema.default({ type: "builtin:manual", timeoutMs: 8_000 }),
  driver: leaseDriverConfigSchema.optional(),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResourceDefinition = z.infer<typeof resourceDefinitionSchema>;

export const resourceInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  identifier: z.string().trim().max(32).optional(),
  name: z.string().trim().min(1).max(120),
  scope: z.string().trim().min(1).max(120).default("global"),
  kind: resourceKindSchema,
  unit: z.string().trim().min(1).max(24),
  capacity: z.number().finite().min(0),
  safetyMargin: z.number().finite().min(0).default(0),
  spillTarget: z.string().trim().max(1024).nullable().optional(),
  hostId: z.string().trim().max(120).nullable().optional(),
  agentProviders: z.array(z.string().trim().min(1).max(64)).optional(),
  resetAt: z.string().nullable().optional(),
  probe: resourceProbeConfigSchema.partial().optional(),
  driver: leaseDriverConfigSchema.optional(),
  enabled: z.boolean().optional(),
});
export type ResourceInput = z.input<typeof resourceInputSchema>;

export const hostMetricsSchema = z.object({
  cpuCores: z.number().int().min(1),
  cpuLoadPct: z.number().finite().min(0).max(100),
  memTotalGb: z.number().finite().min(0),
  memFreeGb: z.number().finite().min(0),
  diskTotalGb: z.number().finite().min(0),
  diskFreeGb: z.number().finite().min(0),
  gpuTotal: z.number().int().min(0).optional(),
  gpuAvailable: z.number().int().min(0).optional(),
  agentProviders: z.array(z.string()).optional(),
});
export type HostMetrics = z.infer<typeof hostMetricsSchema>;

export const HOST_RESOURCE_TELEMETRY_METADATA_KEY = "paseo-issue.hostTelemetry";

export const hostResourceTelemetrySchema = z.object({
  serverId: z.string().trim().min(1),
  hostLabel: z.string().default(""),
  sampledAt: z.string(),
  hostMetrics: hostMetricsSchema,
});
export type HostResourceTelemetry = z.infer<typeof hostResourceTelemetrySchema>;

export function parseHostResourceTelemetry(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): HostResourceTelemetry | null {
  if (!metadata || typeof metadata !== "object") return null;
  const raw = metadata[HOST_RESOURCE_TELEMETRY_METADATA_KEY];
  if (!raw || typeof raw !== "object") return null;
  const parsed = hostResourceTelemetrySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function formatProbeIntervalLabel(intervalMs: number | undefined | null): string {
  const ms = typeof intervalMs === "number" && Number.isFinite(intervalMs) ? intervalMs : 30_000;
  if (ms < 60_000) return `每 ${Math.round(ms / 1000)}s 采样`;
  const min = Math.round(ms / 60_000);
  if (min < 60) return `每 ${min}m 采样`;
  const hours = Math.round((min / 60) * 10) / 10;
  return `每 ${hours}h 采样`;
}

/**
 * Standard SPI output for any ResourceProbe (built-in or user command).
 * Supports multi-tenant / dynamic-capacity clusters via `externalUsed` and live `total`.
 */
export const resourceProbeSnapshotSchema = z.object({
  total: z.number().finite().min(0),
  available: z.number().finite().min(0),
  externalUsed: z.number().finite().min(0).optional(),
  resetAt: z.string().nullable().optional(),
  sampledAt: z.string(),
  error: z.string().nullable().optional(),
  hostMetrics: hostMetricsSchema.optional(),
  meta: z.record(z.string(), z.string()).optional(),
});
export type ResourceProbeSnapshot = z.infer<typeof resourceProbeSnapshotSchema>;

export const leaseOwnerTypeSchema = z.enum(["session", "job", "inbox", "artifact"]);
export type LeaseOwnerType = z.infer<typeof leaseOwnerTypeSchema>;

export const leaseStatusSchema = z.enum(["queued", "active", "suspended", "spilled", "released"]);
export type LeaseStatus = z.infer<typeof leaseStatusSchema>;

export const leaseYieldModeSchema = z.enum(["none", "pause", "spill"]);
export type LeaseYieldMode = z.infer<typeof leaseYieldModeSchema>;

export const leaseYieldHintSchema = z.object({
  costMin: z.number().finite().min(0).default(0),
  target: z.string().trim().max(1024).optional(),
  note: z.string().trim().max(300).optional(),
});
export type LeaseYieldHint = z.infer<typeof leaseYieldHintSchema>;

export const leaseBudgetCapSchema = z.object({
  maxDurationMin: z.number().finite().min(1).max(1440).default(30),
  maxDiskGb: z.number().finite().min(0).optional(),
});
export type LeaseBudgetCap = z.infer<typeof leaseBudgetCapSchema>;

export const resourceLeaseSchema = z.object({
  id: z.string().trim().min(1).max(80),
  issueId: z.string().trim().min(1).max(120),
  ownerType: leaseOwnerTypeSchema,
  ownerId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  resourceId: z.string().trim().min(1).max(80),
  amount: z.number().finite().min(0),
  status: leaseStatusSchema,
  pendingActivation: z.enum(["acquire", "resume", "restore"]).optional(),
  yieldMode: leaseYieldModeSchema.default("none"),
  yieldHint: leaseYieldHintSchema.nullable().default(null),
  speculative: z.boolean().default(false),
  budgetCap: leaseBudgetCapSchema.nullable().default(null),
  metadata: z.record(z.string(), z.string()).optional(),
  createdAt: z.string(),
  startedAt: z.string().nullable().default(null),
  releasedAt: z.string().nullable().default(null),
  updatedAt: z.string(),
});
export type ResourceLease = z.infer<typeof resourceLeaseSchema>;

export const leaseRequestInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  issueId: z.string().trim().min(1).max(120),
  ownerType: leaseOwnerTypeSchema.default("job"),
  ownerId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  resourceId: z.string().trim().min(1).max(80),
  amount: z.number().finite().min(0).default(1),
  yieldMode: leaseYieldModeSchema.default("none"),
  yieldHint: leaseYieldHintSchema.nullable().optional(),
  speculative: z.boolean().default(false),
  budgetCap: leaseBudgetCapSchema.nullable().optional(),
  metadata: z.record(z.string(), z.string()).optional(),
});
export type LeaseRequestInput = z.input<typeof leaseRequestInputSchema>;

// ---- M3: Speculative Branch Exploration & Exception Proposals ----

export const speculativeBranchStatusSchema = z.enum(["running", "paused", "ready", "adopted", "discarded"]);
export type SpeculativeBranchStatus = z.infer<typeof speculativeBranchStatusSchema>;

export const speculativeBranchSchema = z.object({
  id: z.string().trim().min(1).max(80),
  issueId: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(200),
  hypothesis: z.string().trim().min(1).max(500),
  branchName: z.string().trim().min(1).max(160),
  worktreePath: z.string().trim().max(1024).nullable().default(null),
  leaseIds: z.array(z.string()).default([]),
  status: speculativeBranchStatusSchema.default("running"),
  evidenceSummary: z.string().max(2000).default(""),
  budgetCap: leaseBudgetCapSchema.default({ maxDurationMin: 30 }),
  noExternalSideEffects: z.literal(true).default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type SpeculativeBranch = z.infer<typeof speculativeBranchSchema>;

export const speculativeBranchStartInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  issueId: z.string().trim().min(1).max(120),
  title: z.string().trim().min(1).max(200),
  hypothesis: z.string().trim().min(1).max(500),
  branchName: z.string().trim().min(1).max(160).optional(),
  worktreePath: z.string().trim().max(1024).nullable().optional(),
  resourceId: z.string().trim().min(1).max(80).optional(),
  resourceAmount: z.number().finite().min(0).optional(),
  budgetCap: leaseBudgetCapSchema.partial().optional(),
});
export type SpeculativeBranchStartInput = z.input<typeof speculativeBranchStartInputSchema>;

export const proposalTypeSchema = z.enum([
  "disk_warning",
  "yield_suggestion",
  "idle_hold",
  "speculative_ready",
]);
export type ProposalType = z.infer<typeof proposalTypeSchema>;

export const proposalActionKindSchema = z.enum([
  "pause_lease",
  "spill_lease",
  "release_lease",
  "adopt_branch",
  "discard_branch",
  "dismiss",
]);
export type ProposalActionKind = z.infer<typeof proposalActionKindSchema>;

export const proposalOptionSchema = z.object({
  id: z.string().trim().min(1),
  label: z.string().trim().min(1),
  action: proposalActionKindSchema,
  targetLeaseId: z.string().optional(),
  targetBranchId: z.string().optional(),
  spillTarget: z.string().optional(),
  costMin: z.number().finite().min(0).optional(),
});
export type ProposalOption = z.infer<typeof proposalOptionSchema>;

export const resourceProposalSchema = z.object({
  id: z.string().trim().min(1).max(80),
  type: proposalTypeSchema,
  severity: z.enum(["info", "warning", "critical"]).default("warning"),
  resourceId: z.string().trim().min(1).max(80).nullable().default(null),
  issueId: z.string().trim().min(1).max(120).nullable().default(null),
  title: z.string().trim().min(1).max(200),
  summary: z.string().trim().min(1).max(1000),
  options: z.array(proposalOptionSchema).min(1),
  status: z.enum(["open", "accepted", "dismissed"]).default("open"),
  resolution: z.string().nullable().default(null),
  dedupeKey: z.string().trim().min(1),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResourceProposal = z.infer<typeof resourceProposalSchema>;

export const resourceSampleSchema = z.object({
  resourceId: z.string().trim().min(1),
  ts: z.string(),
  total: z.number().finite().min(0),
  available: z.number().finite().min(0),
  managedUsed: z.number().finite().min(0),
  externalUsed: z.number().finite().min(0),
  activeLeaseIds: z.array(z.string()).default([]),
  queuedCount: z.number().int().min(0).default(0),
});
export type ResourceSample = z.infer<typeof resourceSampleSchema>;

export const queuedLeaseEntrySchema = z.object({
  leaseId: z.string(),
  issueId: z.string(),
  resourceId: z.string(),
  position: z.number().int().min(1),
  effectivePriority: z.number().int().min(0).max(4),
  inheritedFromId: z.string().nullable(),
  canAdmitNow: z.boolean(),
  reason: z.string(),
});
export type QueuedLeaseEntry = z.infer<typeof queuedLeaseEntrySchema>;

export const resourceActivityKindSchema = z.enum([
  "resource_saved",
  "lease_requested",
  "lease_activated",
  "lease_paused",
  "lease_resumed",
  "lease_spilled",
  "lease_restored",
  "lease_released",
  "proposal_resolved",
  "probe_error",
  "probe_recovered",
]);
export type ResourceActivityKind = z.infer<typeof resourceActivityKindSchema>;

export const resourceActivityEntrySchema = z.object({
  id: z.string().trim().min(1).max(80),
  resourceId: z.string().trim().min(1).max(80),
  at: z.string(),
  kind: resourceActivityKindSchema,
  issueId: z.string().nullable().default(null),
  leaseId: z.string().nullable().default(null),
  ownerType: leaseOwnerTypeSchema.nullable().default(null),
  ownerId: z.string().nullable().default(null),
  summary: z.string().max(500),
  actorLabel: z.string().max(120).default("系统"),
});
export type ResourceActivityEntry = z.infer<typeof resourceActivityEntrySchema>;

export const resourceSnapshotSchema = z.object({
  resources: z.array(resourceDefinitionSchema),
  probes: z.record(z.string(), resourceProbeSnapshotSchema),
  leases: z.array(resourceLeaseSchema),
  queueOrder: z.record(z.string(), z.array(queuedLeaseEntrySchema)),
  samples: z.array(resourceSampleSchema),
  proposals: z.array(resourceProposalSchema).default([]),
  speculativeBranches: z.array(speculativeBranchSchema).default([]),
  activities: z.array(resourceActivityEntrySchema).default([]),
  updatedAt: z.string(),
});
export type ResourceSnapshot = z.infer<typeof resourceSnapshotSchema>;

export function parseResourceNumber(identifier: string | undefined | null): number {
  if (!identifier) return 0;
  const match = /^R-(\d+)$/i.exec(identifier.trim());
  return match ? Number(match[1]) : 0;
}

/**
 * Resolves the canonical Paseo serverId associated with a resource (from `hostId` or `scope: "host:<id>"`).
 * Returns null if the resource is not bound to a specific host (fail-closed).
 */
export function resolveResourceHostId(
  res: Pick<ResourceDefinition, "hostId" | "scope">,
  selfHostId?: string | null,
): string | null {
  const raw =
    res.hostId?.trim() ||
    (res.scope.startsWith("host:") ? res.scope.slice("host:".length).trim() : "");
  if (!raw) return null;
  if (raw === "local") return selfHostId?.trim() || "local";
  return raw;
}

/**
 * Checks whether a live session or background computation running on `targetServerId`
 * belongs to the given `paseo_host` resource. Fail-closed when host identity is missing.
 */
export function matchesResourceHost(
  res: Pick<ResourceDefinition, "kind" | "hostId" | "scope">,
  targetServerId: string | null | undefined,
  selfHostId?: string | null,
): boolean {
  if (res.kind !== "paseo_host") return false;
  const expected = resolveResourceHostId(res, selfHostId);
  const rawActual = targetServerId?.trim();
  if (!expected || !rawActual) return false;
  const actual = rawActual === "local" ? selfHostId?.trim() || "local" : rawActual;
  return expected === actual;
}

export function formatQuotaResetLabel(resetAt: string | null | undefined, nowMs = Date.now()): string | null {
  if (!resetAt) return null;
  const ts = Date.parse(resetAt);
  if (!Number.isFinite(ts)) return resetAt;
  const diffMin = Math.round((ts - nowMs) / 60_000);
  if (diffMin <= 0) return "即将重置";
  if (diffMin < 60) return `${diffMin}m 后重置`;
  const hours = Math.floor(diffMin / 60);
  const mins = diffMin % 60;
  if (hours < 24) return mins > 0 ? `${hours}h${mins}m 后重置` : `${hours}h 后重置`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d${remHours}h 后重置` : `${days}d 后重置`;
}

// ============================================================================
// 2. Pure Priority Queue, Inheritance & History Aggregation
// ============================================================================

/** Maps GoalPriority (1=urgent..4=low, 0=unset) to ascending sort rank (1 is highest, 5 is unset). */
export function prioritySortRank(priority: GoalPriority | number | undefined): number {
  if (priority === 1 || priority === 2 || priority === 3 || priority === 4) return priority;
  return 5;
}

export interface EffectivePriorityResult {
  priority: GoalPriority;
  inheritedFromId: string | null;
  inheritedFromLabel: string | null;
}

/**
 * Computes an issue's effective priority by inheriting any higher-priority ancestor
 * or downstream dependent issue that it blocks. Guards against cycles.
 */
export function computeEffectiveIssuePriority(
  issueId: string,
  goalsById: ReadonlyMap<string, Pick<Goal, "id" | "identifier" | "parentId" | "priority" | "dependencies">>,
): EffectivePriorityResult {
  const self = goalsById.get(issueId);
  if (!self) return { priority: 0, inheritedFromId: null, inheritedFromLabel: null };

  let bestPriority: GoalPriority = self.priority ?? 0;
  let bestRank = prioritySortRank(bestPriority);
  let inheritedFromId: string | null = null;
  let inheritedFromLabel: string | null = null;

  // 1. Walk parent chain
  const visited = new Set<string>([self.id]);
  let cursor = self.parentId ? goalsById.get(self.parentId) : undefined;
  while (cursor && !visited.has(cursor.id)) {
    visited.add(cursor.id);
    const rank = prioritySortRank(cursor.priority);
    if (rank < bestRank) {
      bestRank = rank;
      bestPriority = cursor.priority ?? 0;
      inheritedFromId = cursor.id;
      inheritedFromLabel = cursor.identifier || cursor.id;
    }
    cursor = cursor.parentId ? goalsById.get(cursor.parentId) : undefined;
  }

  // 2. Check direct dependents (issues whose `dependencies` includes `issueId`)
  for (const candidate of goalsById.values()) {
    if (candidate.id === self.id) continue;
    if (candidate.dependencies?.includes(self.id)) {
      const rank = prioritySortRank(candidate.priority);
      if (rank < bestRank) {
        bestRank = rank;
        bestPriority = candidate.priority ?? 0;
        inheritedFromId = candidate.id;
        inheritedFromLabel = candidate.identifier || candidate.id;
      }
    }
  }

  return { priority: bestPriority, inheritedFromId, inheritedFromLabel };
}

export interface ResourceCapacityView {
  probeHealthy: boolean;
  total: number;
  available: number;
  managedUsed: number;
  externalUsed: number;
  admittable: number;
}

/**
 * Resolves live capacity numbers for a resource by combining probe observation
 * with active leases. Safely handles shared/multi-tenant resources.
 */
export function computeResourceCapacityView(
  resource: ResourceDefinition,
  probe: ResourceProbeSnapshot | undefined,
  leases: readonly ResourceLease[],
): ResourceCapacityView {
  const managedUsed = leases
    .filter((l) => l.resourceId === resource.id && l.status === "active")
    .reduce((sum, l) => sum + l.amount, 0);

  if (probe && !probe.error) {
    const total = Math.max(0, probe.total);
    const available = Math.max(0, probe.available);
    const externalUsed =
      typeof probe.externalUsed === "number"
        ? Math.max(0, probe.externalUsed)
        : Math.max(0, total - available - managedUsed);
    const admittable = Math.max(0, available - resource.safetyMargin);
    return { total, available, managedUsed, externalUsed, admittable, probeHealthy: true };
  }

  if (probe?.error && resource.probe.type !== "builtin:manual") {
    return {
      total: Math.max(0, probe.total),
      available: Math.max(0, probe.available),
      managedUsed,
      externalUsed: Math.max(0, probe.externalUsed ?? probe.total - probe.available - managedUsed),
      admittable: 0,
      probeHealthy: false,
    };
  }

  // Fallback / manual calculation
  const total = Math.max(0, resource.capacity);
  const available = Math.max(0, total - managedUsed);
  const admittable = Math.max(0, available - resource.safetyMargin);
  return { total, available, managedUsed, externalUsed: 0, admittable, probeHealthy: true };
}

/**
 * Pure white-box priority queue evaluator for a single resource.
 * Order: Effective Priority (urgent -> low -> unset) -> FIFO (createdAt).
 */
export function evaluateResourceQueue(
  resource: ResourceDefinition,
  probe: ResourceProbeSnapshot | undefined,
  leases: readonly ResourceLease[],
  goalsById: ReadonlyMap<string, Pick<Goal, "id" | "identifier" | "parentId" | "priority" | "dependencies">>,
  activationBlockReason?: (lease: ResourceLease) => string | null,
): QueuedLeaseEntry[] {
  const cap = computeResourceCapacityView(resource, probe, leases);
  const queued = leases.filter((l) => l.resourceId === resource.id && l.status === "queued");

  const enriched = queued.map((lease) => {
    const eff = computeEffectiveIssuePriority(lease.issueId, goalsById);
    return { lease, eff };
  });

  enriched.sort((a, b) => {
    // Speculative exploration leases always yield to formal work
    const specDiff = Number(Boolean(a.lease.speculative)) - Number(Boolean(b.lease.speculative));
    if (specDiff !== 0) return specDiff;
    const rankDiff = prioritySortRank(a.eff.priority) - prioritySortRank(b.eff.priority);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = Date.parse(a.lease.createdAt) - Date.parse(b.lease.createdAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.lease.id.localeCompare(b.lease.id);
  });

  let remainingAdmittable = cap.admittable;
  return enriched.map(({ lease, eff }, index) => {
    const position = index + 1;
    const blockedReason = activationBlockReason?.(lease);
    const canAdmitNow = !blockedReason && cap.probeHealthy && lease.amount <= remainingAdmittable && (resource.enabled ?? true);
    if (canAdmitNow) {
      remainingAdmittable = Math.max(0, remainingAdmittable - lease.amount);
    }

    let reason: string;
    if (blockedReason) {
      reason = blockedReason;
    } else if (!cap.probeHealthy) {
      reason = "探针异常 · 容量未知，等待探针恢复后分配";
    } else if (canAdmitNow) {
      reason = lease.speculative
        ? `资源空闲，可立即运行分支探索 (${resource.name})`
        : `资源充足，可立即分配 ${resource.name}`;
    } else if (lease.speculative) {
      reason = `分支探索自动让路正式任务 · 等待 ${resource.name} 空闲 (排第 ${position} 位)`;
    } else if (eff.inheritedFromLabel) {
      const pLabel = getIssuePriority(eff.priority).label;
      reason = `为${pLabel}目标 ${eff.inheritedFromLabel} 提权 · 等待 ${resource.name} 排第 ${position} 位`;
    } else if (cap.available < resource.safetyMargin + lease.amount && resource.safetyMargin > 0) {
      reason = `需 ${lease.amount}${resource.unit}，当前安全余量 ${Math.round(cap.admittable * 10) / 10}${resource.unit} · 排第 ${position} 位`;
    } else {
      reason = `等待 ${resource.name} 释放 · 排第 ${position} 位`;
    }

    return {
      leaseId: lease.id,
      issueId: lease.issueId,
      resourceId: resource.id,
      position,
      effectivePriority: eff.priority,
      inheritedFromId: eff.inheritedFromId,
      canAdmitNow,
      reason,
    };
  });
}

export interface HistoryBucket {
  label: string;
  tsStart: number;
  managedPct: number;
  externalPct: number;
  idlePct: number;
  avgQueued: number;
  sampleCount: number;
}

/**
 * Aggregates raw ResourceSamples into fixed buckets for 24h or 7d utilization review.
 */
export function buildResourceHistoryBuckets(
  resourceId: string,
  samples: readonly ResourceSample[],
  range: "24h" | "7d",
  nowMs = Date.now(),
): HistoryBucket[] {
  const bucketCount = range === "24h" ? 6 : 7;
  const totalWindowMs = range === "24h" ? 24 * 3600_000 : 7 * 24 * 3600_000;
  const bucketMs = totalWindowMs / bucketCount;
  const startMs = nowMs - totalWindowMs;

  const relevant = samples.filter((s) => s.resourceId === resourceId);
  const buckets: HistoryBucket[] = [];

  for (let i = 0; i < bucketCount; i++) {
    const bStart = startMs + i * bucketMs;
    const bEnd = bStart + bucketMs;
    const inBucket = relevant.filter((s) => {
      const t = Date.parse(s.ts);
      return Number.isFinite(t) && t >= bStart && (i === bucketCount - 1 ? t <= bEnd : t < bEnd);
    });

    const d = new Date(bStart);
    const label =
      range === "24h"
        ? `${String(d.getHours()).padStart(2, "0")}:00`
        : `${d.getMonth() + 1}/${d.getDate()}`;

    if (inBucket.length === 0) {
      buckets.push({
        label,
        tsStart: bStart,
        managedPct: 0,
        externalPct: 0,
        idlePct: 100,
        avgQueued: 0,
        sampleCount: 0,
      });
      continue;
    }

    let managedSum = 0;
    let externalSum = 0;
    let queuedSum = 0;
    for (const s of inBucket) {
      const denom = s.total > 0 ? s.total : 1;
      const m = Math.min(100, Math.max(0, (s.managedUsed / denom) * 100));
      const e = Math.min(100 - m, Math.max(0, (s.externalUsed / denom) * 100));
      managedSum += m;
      externalSum += e;
      queuedSum += s.queuedCount;
    }

    const managedPct = Math.round(managedSum / inBucket.length);
    const externalPct = Math.round(externalSum / inBucket.length);
    const idlePct = Math.max(0, 100 - managedPct - externalPct);
    buckets.push({
      label,
      tsStart: bStart,
      managedPct,
      externalPct,
      idlePct,
      avgQueued: Math.round((queuedSum / inBucket.length) * 10) / 10,
      sampleCount: inBucket.length,
    });
  }

  return buckets;
}

export interface DetectedProposalCandidate {
  type: ProposalType;
  severity: "info" | "warning" | "critical";
  resourceId: string | null;
  issueId: string | null;
  title: string;
  summary: string;
  options: ProposalOption[];
  dedupeKey: string;
}

const IDLE_HOLD_THRESHOLD_MS = 15 * 60_000;

/**
 * Pure M3 exception detector:
 * 1) Stock/Disk pressure below safetyMargin (proposes spill or artifact cleanup)
 * 2) High/Urgent queued lease blocked by lower-priority yieldable (pause/spill) lease
 * 3) Exclusive capacity lease held while its issue waits on human attention > 15m
 * 4) Speculative exploration branch ready for 1-click adopt or discard
 */
export function detectResourceProposals(
  resources: readonly ResourceDefinition[],
  probes: Readonly<Record<string, ResourceProbeSnapshot>>,
  leases: readonly ResourceLease[],
  queueOrder: Readonly<Record<string, readonly QueuedLeaseEntry[]>>,
  goalsById: ReadonlyMap<string, Pick<Goal, "id" | "identifier" | "title" | "parentId" | "priority" | "dependencies" | "openAttentions" | "status" | "archivedAt">>,
  branches: readonly SpeculativeBranch[],
  nowMs = Date.now(),
): DetectedProposalCandidate[] {
  const out: DetectedProposalCandidate[] = [];

  for (const res of resources) {
    if (!res.enabled) continue;
    const cap = computeResourceCapacityView(res, probes[res.id], leases);
    const activeLeases = leases.filter((l) => l.resourceId === res.id && l.status === "active");
    const queued = queueOrder[res.id] ?? [];

    // 1. Disk / Stock pressure below safetyMargin
    if (res.kind === "stock" && res.safetyMargin > 0 && cap.available < res.safetyMargin) {
      const options: ProposalOption[] = [];
      // Offer releasing artifacts belonging to done/archived issues first
      const doneArtifacts = activeLeases.filter((l) => {
        const g = goalsById.get(l.issueId);
        return l.ownerType === "artifact" && (g?.status === "done" || Boolean(g?.archivedAt));
      });
      for (const art of doneArtifacts.slice(0, 2)) {
        const g = goalsById.get(art.issueId);
        options.push({
          id: `rel-${art.id}`,
          label: `清理 ${g?.identifier ?? art.issueId} 产物 (${art.amount}${res.unit})`,
          action: "release_lease",
          targetLeaseId: art.id,
        });
      }
      // Offer spilling yieldable leases to slow storage
      const spillable = activeLeases.filter((l) => l.yieldMode === "spill");
      for (const sp of spillable.slice(0, 2)) {
        const g = goalsById.get(sp.issueId);
        const cost = sp.yieldHint?.costMin;
        options.push({
          id: `spill-${sp.id}`,
          label: `转存 ${g?.identifier ?? sp.issueId} 至慢盘 (${sp.amount}${res.unit}${cost ? ` · ~${cost}m` : ""})`,
          action: "spill_lease",
          targetLeaseId: sp.id,
          spillTarget: sp.yieldHint?.target ?? res.spillTarget ?? undefined,
          costMin: cost,
        });
      }
      options.push({ id: "dismiss", label: "暂时忽略", action: "dismiss" });

      out.push({
        type: "disk_warning",
        severity: "critical",
        resourceId: res.id,
        issueId: queued[0]?.issueId ?? null,
        title: `${res.name} 仅剩 ${cap.available}${res.unit}，已低于 ${res.safetyMargin}${res.unit} 红线`,
        summary:
          queued.length > 0
            ? `当前有 ${queued.length} 个任务因空间不足被拦截，建议清理已完成产物或将可转存缓存移至慢盘。`
            : `剩余空间已触及安全红线，建议及时清理已完成产物或转存大文件缓存。`,
        options,
        dedupeKey: `disk_warning:${res.id}`,
      });
    }

    // 2. High/Urgent queued lease blocked by lower-priority yieldable lease
    const topQueued = queued.find((q) => !q.canAdmitNow && (q.effectivePriority === 1 || q.effectivePriority === 2));
    if (topQueued) {
      const topLease = leases.find((l) => l.id === topQueued.leaseId);
      if (topLease && !topLease.speculative) {
        const yieldable = activeLeases.find((l) => {
          if (l.yieldMode === "none" || l.speculative) return false;
          const eff = computeEffectiveIssuePriority(l.issueId, goalsById);
          return prioritySortRank(eff.priority) > prioritySortRank(topQueued.effectivePriority);
        });
        if (yieldable) {
          const gTop = goalsById.get(topQueued.issueId);
          const gYield = goalsById.get(yieldable.issueId);
          const isSpill = yieldable.yieldMode === "spill";
          const cost = yieldable.yieldHint?.costMin;
          out.push({
            type: "yield_suggestion",
            severity: "warning",
            resourceId: res.id,
            issueId: topQueued.issueId,
            title: `${gTop?.identifier ?? topQueued.issueId} 正在等 ${res.name}，可让 ${gYield?.identifier ?? yieldable.issueId} 避让`,
            summary: `${gYield?.identifier ?? yieldable.issueId} 优先级更低且支持${isSpill ? "无损转存慢盘" : "轻量休眠"}${cost ? `（预计切换耗时 ~${cost} 分钟）` : "（几乎零切换开销）"}，避让后可立即放行高优任务。`,
            options: [
              {
                id: isSpill ? `spill-${yieldable.id}` : `pause-${yieldable.id}`,
                label: isSpill
                  ? `转存 ${gYield?.identifier ?? yieldable.issueId} 让行${cost ? ` (~${cost}m)` : ""}`
                  : `休眠 ${gYield?.identifier ?? yieldable.issueId} 让行`,
                action: isSpill ? "spill_lease" : "pause_lease",
                targetLeaseId: yieldable.id,
                spillTarget: yieldable.yieldHint?.target ?? res.spillTarget ?? undefined,
                costMin: cost,
              },
              { id: "dismiss", label: "维持现状，自然排队", action: "dismiss" },
            ],
            dedupeKey: `yield:${res.id}:${topQueued.leaseId}:${yieldable.id}`,
          });
        }
      }
    }

    // 3. Exclusive capacity held while issue waits on human > 15 min
    if (res.kind === "capacity" && queued.length > 0) {
      for (const act of activeLeases) {
        const g = goalsById.get(act.issueId);
        if (!g || g.openAttentions.length === 0) continue;
        const oldestAttentionMs = Math.min(
          ...g.openAttentions.map((a) => Date.parse(a.createdAt)).filter((n) => Number.isFinite(n)),
        );
        if (Number.isFinite(oldestAttentionMs) && nowMs - oldestAttentionMs >= IDLE_HOLD_THRESHOLD_MS) {
          const waitMin = Math.round((nowMs - oldestAttentionMs) / 60_000);
          out.push({
            type: "idle_hold",
            severity: "critical",
            resourceId: res.id,
            issueId: act.issueId,
            title: `${g.identifier || g.id} 占着 ${res.name} 等人审已 ${waitMin} 分钟`,
            summary: `队列后方还有 ${queued.length} 个任务在等待 ${res.name}，建议先暂停/释放该租约，等你回复后再恢复。`,
            options: [
              {
                id: act.yieldMode === "pause" ? `pause-${act.id}` : `rel-${act.id}`,
                label: act.yieldMode === "pause" ? `休眠并释放 ${res.name}` : `释放 ${res.name} 租约`,
                action: act.yieldMode === "pause" ? "pause_lease" : "release_lease",
                targetLeaseId: act.id,
              },
              { id: "dismiss", label: "继续保留", action: "dismiss" },
            ],
            dedupeKey: `idle_hold:${act.id}`,
          });
        }
      }
    }
  }

  // 4. Ready speculative exploration branches awaiting human adopt/discard
  for (const br of branches) {
    if (br.status !== "ready") continue;
    const g = goalsById.get(br.issueId);
    out.push({
      type: "speculative_ready",
      severity: "info",
      resourceId: null,
      issueId: br.issueId,
      title: `分支探索已完成：${g?.identifier ?? br.issueId} · ${br.title}`,
      summary: br.evidenceSummary.trim()
        ? `假设：${br.hypothesis}\n实测结论：${br.evidenceSummary}`
        : `隔离分支 ${br.branchName} 已完成只读探索（假设：${br.hypothesis}），可一键采纳或丢弃。`,
      options: [
        {
          id: `adopt-${br.id}`,
          label: `采纳分支 (${br.branchName})`,
          action: "adopt_branch",
          targetBranchId: br.id,
        },
        {
          id: `discard-${br.id}`,
          label: "丢弃探索分支",
          action: "discard_branch",
          targetBranchId: br.id,
        },
      ],
      dedupeKey: `speculative_ready:${br.id}`,
    });
  }

  return out;
}

// ============================================================================
// 3. RPC & Subscription Contracts
// ============================================================================

export const getResourceSnapshot = defineRpc({
  name: "goal.resources.snapshot",
  input: z.object({}),
  output: resourceSnapshotSchema,
});

export const subscribeResources = defineSubscription({
  name: "goal.resources.subscribe",
  input: z.object({}),
  event: resourceSnapshotSchema,
});

export const saveResource = defineRpc({
  name: "goal.resources.save",
  input: resourceInputSchema,
  output: resourceSnapshotSchema,
});

export const removeResource = defineRpc({
  name: "goal.resources.remove",
  input: z.object({ id: z.string().trim().min(1) }),
  output: resourceSnapshotSchema,
});

export const refreshResources = defineRpc({
  name: "goal.resources.refresh",
  input: z.object({}),
  output: resourceSnapshotSchema,
});

export const requestResourceLease = defineRpc({
  name: "goal.resources.lease.request",
  input: leaseRequestInputSchema,
  output: z.object({
    lease: resourceLeaseSchema,
    snapshot: resourceSnapshotSchema,
  }),
});

export const transitionResourceLease = defineRpc({
  name: "goal.resources.lease.transition",
  input: z.object({
    leaseId: z.string().trim().min(1),
    action: z.enum(["release", "pause", "resume", "spill", "restore"]),
    target: z.string().trim().max(1024).optional(),
  }),
  output: resourceSnapshotSchema,
});

export const resolveResourceProposal = defineRpc({
  name: "goal.resources.proposal.resolve",
  input: z.object({
    proposalId: z.string().trim().min(1),
    optionId: z.string().trim().min(1),
  }),
  output: resourceSnapshotSchema,
});

export const startSpeculativeBranch = defineRpc({
  name: "goal.resources.speculative.start",
  input: speculativeBranchStartInputSchema,
  output: z.object({
    branch: speculativeBranchSchema,
    snapshot: resourceSnapshotSchema,
  }),
});

export const updateSpeculativeBranch = defineRpc({
  name: "goal.resources.speculative.update",
  input: z.object({
    branchId: z.string().trim().min(1),
    status: speculativeBranchStatusSchema.optional(),
    evidenceSummary: z.string().max(2000).optional(),
  }),
  output: resourceSnapshotSchema,
});
