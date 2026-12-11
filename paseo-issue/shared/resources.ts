import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import type { Goal, GoalPriority } from "./contracts.ts";
import { getIssuePriority } from "./priority.ts";

// ============================================================================
// 1. Resource Registry, Probe SPI & Lease Data Model (M1 + M2)
// ============================================================================

export const resourceKindSchema = z.enum(["capacity", "quota", "stock", "human"]);
export type ResourceKind = z.infer<typeof resourceKindSchema>;

export const resourceProbeTypeSchema = z.enum([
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
  name: z.string().trim().min(1).max(120),
  scope: z.string().trim().min(1).max(120).default("global"),
  kind: resourceKindSchema,
  unit: z.string().trim().min(1).max(24),
  capacity: z.number().finite().min(0),
  safetyMargin: z.number().finite().min(0).default(0),
  spillTarget: z.string().trim().max(1024).nullable().default(null),
  probe: resourceProbeConfigSchema.default({ type: "builtin:manual", timeoutMs: 8_000 }),
  driver: leaseDriverConfigSchema.optional(),
  enabled: z.boolean().default(true),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ResourceDefinition = z.infer<typeof resourceDefinitionSchema>;

export const resourceInputSchema = z.object({
  id: z.string().trim().min(1).max(80).optional(),
  name: z.string().trim().min(1).max(120),
  scope: z.string().trim().min(1).max(120).default("global"),
  kind: resourceKindSchema,
  unit: z.string().trim().min(1).max(24),
  capacity: z.number().finite().min(0),
  safetyMargin: z.number().finite().min(0).default(0),
  spillTarget: z.string().trim().max(1024).nullable().optional(),
  probe: resourceProbeConfigSchema.partial().optional(),
  driver: leaseDriverConfigSchema.optional(),
  enabled: z.boolean().optional(),
});
export type ResourceInput = z.infer<typeof resourceInputSchema>;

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

export const resourceLeaseSchema = z.object({
  id: z.string().trim().min(1).max(80),
  issueId: z.string().trim().min(1).max(120),
  ownerType: leaseOwnerTypeSchema,
  ownerId: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(200),
  resourceId: z.string().trim().min(1).max(80),
  amount: z.number().finite().min(0),
  status: leaseStatusSchema,
  yieldMode: leaseYieldModeSchema.default("none"),
  yieldHint: leaseYieldHintSchema.nullable().default(null),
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
  metadata: z.record(z.string(), z.string()).optional(),
});
export type LeaseRequestInput = z.infer<typeof leaseRequestInputSchema>;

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

export const resourceSnapshotSchema = z.object({
  resources: z.array(resourceDefinitionSchema),
  probes: z.record(z.string(), resourceProbeSnapshotSchema),
  leases: z.array(resourceLeaseSchema),
  queueOrder: z.record(z.string(), z.array(queuedLeaseEntrySchema)),
  samples: z.array(resourceSampleSchema),
  updatedAt: z.string(),
});
export type ResourceSnapshot = z.infer<typeof resourceSnapshotSchema>;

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
    return { total, available, managedUsed, externalUsed, admittable };
  }

  // Fallback / manual calculation
  const total = Math.max(0, resource.capacity);
  const available = Math.max(0, total - managedUsed);
  const admittable = Math.max(0, available - resource.safetyMargin);
  return { total, available, managedUsed, externalUsed: 0, admittable };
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
): QueuedLeaseEntry[] {
  const cap = computeResourceCapacityView(resource, probe, leases);
  const queued = leases.filter((l) => l.resourceId === resource.id && l.status === "queued");

  const enriched = queued.map((lease) => {
    const eff = computeEffectiveIssuePriority(lease.issueId, goalsById);
    return { lease, eff };
  });

  enriched.sort((a, b) => {
    const rankDiff = prioritySortRank(a.eff.priority) - prioritySortRank(b.eff.priority);
    if (rankDiff !== 0) return rankDiff;
    const timeDiff = Date.parse(a.lease.createdAt) - Date.parse(b.lease.createdAt);
    if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
    return a.lease.id.localeCompare(b.lease.id);
  });

  let remainingAdmittable = cap.admittable;
  return enriched.map(({ lease, eff }, index) => {
    const position = index + 1;
    const canAdmitNow = lease.amount <= remainingAdmittable && (resource.enabled ?? true);
    if (canAdmitNow) {
      remainingAdmittable = Math.max(0, remainingAdmittable - lease.amount);
    }

    let reason: string;
    if (canAdmitNow) {
      reason = `资源充足，可立即分配 ${resource.name}`;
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
