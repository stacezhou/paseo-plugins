import { randomUUID } from "node:crypto";
import type { Goal } from "../shared/contracts.ts";
import {
  computeResourceCapacityView,
  detectResourceProposals,
  evaluateResourceQueue,
  leaseRequestInputSchema,
  resourceInputSchema,
  speculativeBranchStartInputSchema,
  type LeaseRequestInput,
  type QueuedLeaseEntry,
  type ResourceDefinition,
  type ResourceInput,
  type ResourceLease,
  type ResourceProbeSnapshot,
  type ResourceProbeType,
  type ResourceProposal,
  type ResourceSample,
  type ResourceSnapshot,
  type SpeculativeBranch,
  type SpeculativeBranchStartInput,
  type SpeculativeBranchStatus,
} from "../shared/resources.ts";
import {
  builtinDiskProbe,
  builtinLocalGpuProbe,
  builtinManualProbe,
  builtinPaseoInboxProbe,
  commandProbeProvider,
  createCommandLeaseDriver,
  type LeaseDriver,
  type ResourceProbeProvider,
} from "./resource-probes.ts";
import type { SqliteIssueStore } from "./sqlite-store.ts";

const SAMPLE_INTERVAL_MS = 5 * 60_000;
const SAMPLE_RETENTION_DAYS = 30;
const SNAPSHOT_HISTORY_DAYS = 7;

export interface ResourceEngineOptions {
  store: SqliteIssueStore;
  getGoals: () => readonly Goal[];
  getOpenInboxCount?: () => number;
  now?: () => number;
  driver?: LeaseDriver;
  seedDefaults?: boolean;
}

export class ResourceManagerEngine {
  private readonly store: SqliteIssueStore;
  private readonly getGoals: () => readonly Goal[];
  private readonly getOpenInboxCount: () => number;
  private readonly now: () => number;
  private readonly driver: LeaseDriver;
  private readonly seedDefaults: boolean;

  private readonly probes = new Map<string, ResourceProbeProvider>();
  private readonly probeSnapshots = new Map<string, ResourceProbeSnapshot>();
  private readonly lastSampledMs = new Map<string, number>();
  private readonly listeners = new Set<(snap: ResourceSnapshot) => void>();

  private resources: ResourceDefinition[] = [];
  private leases: ResourceLease[] = [];
  private proposals: ResourceProposal[] = [];
  private branches: SpeculativeBranch[] = [];

  constructor(options: ResourceEngineOptions) {
    this.store = options.store;
    this.getGoals = options.getGoals;
    this.getOpenInboxCount = options.getOpenInboxCount ?? (() => 0);
    this.now = options.now ?? (() => Date.now());
    this.driver = options.driver ?? createCommandLeaseDriver();
    this.seedDefaults = options.seedDefaults ?? true;

    this.registerProbe("builtin:disk", builtinDiskProbe);
    this.registerProbe("builtin:local-gpu", builtinLocalGpuProbe);
    this.registerProbe("builtin:manual", builtinManualProbe);
    this.registerProbe("builtin:paseo-inbox", builtinPaseoInboxProbe);
    this.registerProbe("command", commandProbeProvider);
  }

  registerProbe(type: ResourceProbeType | string, provider: ResourceProbeProvider): void {
    this.probes.set(type, provider);
  }

  initialize(): void {
    this.resources = this.store.listResources();
    this.leases = this.store.listResourceLeases();
    this.proposals = this.store.listResourceProposals();
    this.branches = this.store.listSpeculativeBranches();

    if (this.seedDefaults && this.resources.length === 0 && !this.store.getMeta("resourcesSeeded")) {
      const nowIso = new Date(this.now()).toISOString();
      const defaults: ResourceDefinition[] = [
        {
          id: "local-disk",
          name: "本机磁盘空间",
          scope: "host:local",
          kind: "stock",
          unit: "GB",
          capacity: 200,
          safetyMargin: 20,
          spillTarget: null,
          probe: { type: "builtin:disk", path: "/", timeoutMs: 8_000 },
          enabled: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: "human-inbox",
          name: "人类注意力 (Inbox)",
          scope: "global",
          kind: "human",
          unit: "项",
          capacity: 1,
          safetyMargin: 0,
          spillTarget: null,
          probe: { type: "builtin:paseo-inbox", timeoutMs: 5_000 },
          enabled: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      ];
      for (const def of defaults) {
        this.store.upsertResource(def);
        this.resources.push(def);
      }
      this.store.setMeta("resourcesSeeded", nowIso);
    }
  }

  subscribe(listener: (snap: ResourceSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    if (this.listeners.size === 0) return;
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }

  private buildGoalsById(): Map<string, Goal> {
    const map = new Map<string, Goal>();
    for (const g of this.getGoals()) {
      map.set(g.id, g);
    }
    return map;
  }

  snapshot(): ResourceSnapshot {
    const goalsById = this.buildGoalsById();
    const probesObj: Record<string, ResourceProbeSnapshot> = {};
    const queueOrder: Record<string, QueuedLeaseEntry[]> = {};

    for (const res of this.resources) {
      const p = this.probeSnapshots.get(res.id);
      if (p) probesObj[res.id] = p;
      queueOrder[res.id] = evaluateResourceQueue(res, p, this.leases, goalsById);
    }

    const sinceIso = new Date(this.now() - SNAPSHOT_HISTORY_DAYS * 24 * 3600_000).toISOString();
    const samples = this.store.listResourceSamples(sinceIso, 2000);

    return {
      resources: [...this.resources],
      probes: probesObj,
      leases: [...this.leases],
      queueOrder,
      samples,
      proposals: [...this.proposals],
      speculativeBranches: [...this.branches],
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  saveResource(rawInput: ResourceInput): ResourceSnapshot {
    const input = resourceInputSchema.parse(rawInput);
    const nowIso = new Date(this.now()).toISOString();
    const existingIdx = input.id ? this.resources.findIndex((r) => r.id === input.id) : -1;
    const existing = existingIdx >= 0 ? this.resources[existingIdx] : null;

    const id = input.id ?? `res-${randomUUID().slice(0, 8)}`;
    const next: ResourceDefinition = {
      id,
      name: input.name,
      scope: input.scope,
      kind: input.kind,
      unit: input.unit,
      capacity: input.capacity,
      safetyMargin: input.safetyMargin,
      spillTarget: input.spillTarget ?? existing?.spillTarget ?? null,
      probe: {
        type: input.probe?.type ?? existing?.probe.type ?? "builtin:manual",
        path: input.probe?.path ?? existing?.probe.path,
        command: input.probe?.command ?? existing?.probe.command,
        timeoutMs: input.probe?.timeoutMs ?? existing?.probe.timeoutMs ?? 8_000,
      },
      driver: input.driver ?? existing?.driver,
      enabled: input.enabled ?? existing?.enabled ?? true,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };

    this.store.upsertResource(next);
    if (existingIdx >= 0) {
      this.resources[existingIdx] = next;
    } else {
      this.resources.push(next);
    }
    this.emit();
    return this.snapshot();
  }

  removeResource(id: string): ResourceSnapshot {
    this.store.deleteResource(id);
    this.resources = this.resources.filter((r) => r.id !== id);
    this.leases = this.leases.filter((l) => l.resourceId !== id);
    this.probeSnapshots.delete(id);
    this.lastSampledMs.delete(id);
    this.emit();
    return this.snapshot();
  }

  async requestLease(rawInput: LeaseRequestInput): Promise<{ lease: ResourceLease; snapshot: ResourceSnapshot }> {
    const input = leaseRequestInputSchema.parse(rawInput);
    const resource = this.resources.find((r) => r.id === input.resourceId);
    if (!resource) {
      throw new Error(`未找到已注册的资源：${input.resourceId}`);
    }

    const nowIso = new Date(this.now()).toISOString();
    const id = input.id ?? `lease-${randomUUID().slice(0, 8)}`;

    const isSpeculative = Boolean(input.speculative);
    const lease: ResourceLease = {
      id,
      issueId: input.issueId,
      ownerType: input.ownerType,
      ownerId: input.ownerId,
      title: input.title,
      resourceId: input.resourceId,
      amount: input.amount,
      status: "queued",
      // Speculative exploration leases are always preemptible so they never block formal work
      yieldMode: isSpeculative ? "pause" : input.yieldMode,
      yieldHint: input.yieldHint ?? null,
      speculative: isSpeculative,
      budgetCap: input.budgetCap ?? (isSpeculative ? { maxDurationMin: 30 } : null),
      metadata: input.metadata,
      createdAt: nowIso,
      startedAt: null,
      releasedAt: null,
      updatedAt: nowIso,
    };

    this.leases.push(lease);
    this.store.upsertResourceLease(lease);

    // If a formal lease needs capacity held by speculative leases, preempt speculative leases first
    if (!isSpeculative) {
      await this.preemptSpeculativeFor(resource, lease.amount);
    }

    await this.drainQueue(resource.id);
    this.refreshProposals();
    const updated = this.leases.find((l) => l.id === id) ?? lease;
    this.emit();
    return { lease: updated, snapshot: this.snapshot() };
  }

  async transitionLease(input: {
    leaseId: string;
    action: "release" | "pause" | "resume" | "spill" | "restore";
    target?: string;
  }): Promise<ResourceSnapshot> {
    const lease = this.leases.find((l) => l.id === input.leaseId);
    if (!lease) throw new Error(`未找到租约：${input.leaseId}`);
    const resource = this.resources.find((r) => r.id === lease.resourceId);
    if (!resource) throw new Error(`未找到租约所属资源：${lease.resourceId}`);

    const nowIso = new Date(this.now()).toISOString();

    if (input.action === "release") {
      if (lease.status !== "released") {
        await this.driver.release?.(lease, resource);
        lease.status = "released";
        lease.releasedAt = nowIso;
        lease.updatedAt = nowIso;
        this.store.upsertResourceLease(lease);
        this.adjustManualOrCachedProbe(resource, lease.amount);
        await this.drainQueue(resource.id);
      }
    } else if (input.action === "pause") {
      if (lease.status !== "active") {
        throw new Error(`只有运行中的租约才能休眠暂停（当前状态：${lease.status}）`);
      }
      await this.driver.pause?.(lease, resource);
      lease.status = "suspended";
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      this.adjustManualOrCachedProbe(resource, lease.amount);
      await this.drainQueue(resource.id);
    } else if (input.action === "resume") {
      if (lease.status !== "suspended") {
        throw new Error(`只有已休眠的租约才能恢复（当前状态：${lease.status}）`);
      }
      lease.status = "queued";
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      const promoted = await this.drainQueue(resource.id);
      if (promoted.some((p) => p.id === lease.id)) {
        await this.driver.resume?.(lease, resource);
      }
    } else if (input.action === "spill") {
      if (lease.status !== "active") {
        throw new Error(`只有活跃租约才能转存腾挪（当前状态：${lease.status}）`);
      }
      const target = input.target ?? lease.yieldHint?.target ?? resource.spillTarget ?? "";
      if (target) {
        await this.driver.spill?.(lease, resource, target);
      }
      lease.status = "spilled";
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      this.adjustManualOrCachedProbe(resource, lease.amount);
      await this.drainQueue(resource.id);
    } else if (input.action === "restore") {
      if (lease.status !== "spilled") {
        throw new Error(`只有已转存的租约才能迁回（当前状态：${lease.status}）`);
      }
      lease.status = "queued";
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      const promoted = await this.drainQueue(resource.id);
      if (promoted.some((p) => p.id === lease.id)) {
        await this.driver.restore?.(lease, resource);
      }
    }

    this.refreshProposals();
    this.emit();
    return this.snapshot();
  }

  /**
   * Automatically pauses active speculative leases on a resource when formal work arrives
   * and needs capacity, enforcing zero-impact speculative execution.
   */
  private async preemptSpeculativeFor(resource: ResourceDefinition, neededAmount: number): Promise<void> {
    const cap = computeResourceCapacityView(resource, this.probeSnapshots.get(resource.id), this.leases);
    if (cap.admittable >= neededAmount) return;

    let freed = 0;
    const needed = neededAmount - cap.admittable;
    const specActive = this.leases.filter(
      (l) => l.resourceId === resource.id && l.status === "active" && l.speculative,
    );
    const nowIso = new Date(this.now()).toISOString();

    for (const spec of specActive) {
      if (freed >= needed) break;
      await this.driver.pause?.(spec, resource);
      spec.status = "suspended";
      spec.updatedAt = nowIso;
      this.store.upsertResourceLease(spec);
      this.adjustManualOrCachedProbe(resource, spec.amount);
      freed += spec.amount;

      for (const br of this.branches) {
        if (br.status === "running" && br.leaseIds.includes(spec.id)) {
          br.status = "paused";
          br.updatedAt = nowIso;
          this.store.upsertSpeculativeBranch(br);
        }
      }
    }
  }

  /**
   * Evaluates M3 exception rules and syncs open ResourceProposals with dedupe & auto-close.
   */
  refreshProposals(): void {
    const goalsById = this.buildGoalsById();
    const probesObj: Record<string, ResourceProbeSnapshot> = {};
    const queueOrder: Record<string, QueuedLeaseEntry[]> = {};
    for (const res of this.resources) {
      const p = this.probeSnapshots.get(res.id);
      if (p) probesObj[res.id] = p;
      queueOrder[res.id] = evaluateResourceQueue(res, p, this.leases, goalsById);
    }

    const candidates = detectResourceProposals(
      this.resources,
      probesObj,
      this.leases,
      queueOrder,
      goalsById,
      this.branches,
      this.now(),
    );

    const activeKeys = new Set(candidates.map((c) => c.dedupeKey));
    const nowIso = new Date(this.now()).toISOString();

    for (const prop of this.proposals) {
      if (prop.status === "open" && !activeKeys.has(prop.dedupeKey)) {
        prop.status = "dismissed";
        prop.resolution = "条件已自动解除";
        prop.updatedAt = nowIso;
        this.store.upsertResourceProposal(prop);
      }
    }

    for (const cand of candidates) {
      const existing = this.proposals.find((p) => p.dedupeKey === cand.dedupeKey);
      if (existing) {
        if (existing.status === "open") {
          existing.title = cand.title;
          existing.summary = cand.summary;
          existing.options = cand.options;
          existing.severity = cand.severity;
          existing.updatedAt = nowIso;
          this.store.upsertResourceProposal(existing);
        }
        continue;
      }
      const next: ResourceProposal = {
        id: `prop-${randomUUID().slice(0, 8)}`,
        type: cand.type,
        severity: cand.severity,
        resourceId: cand.resourceId,
        issueId: cand.issueId,
        title: cand.title,
        summary: cand.summary,
        options: cand.options,
        status: "open",
        resolution: null,
        dedupeKey: cand.dedupeKey,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.proposals.unshift(next);
      this.store.upsertResourceProposal(next);
    }
  }

  async resolveProposal(input: { proposalId: string; optionId: string }): Promise<ResourceSnapshot> {
    const prop = this.proposals.find((p) => p.id === input.proposalId);
    if (!prop) throw new Error(`未找到提案：${input.proposalId}`);
    const option = prop.options.find((o) => o.id === input.optionId);
    if (!option) throw new Error(`未找到提案选项：${input.optionId}`);

    const nowIso = new Date(this.now()).toISOString();

    if (option.action === "pause_lease" && option.targetLeaseId) {
      await this.transitionLease({ leaseId: option.targetLeaseId, action: "pause" });
      prop.status = "accepted";
      prop.resolution = option.label;
    } else if (option.action === "spill_lease" && option.targetLeaseId) {
      await this.transitionLease({
        leaseId: option.targetLeaseId,
        action: "spill",
        target: option.spillTarget,
      });
      prop.status = "accepted";
      prop.resolution = option.label;
    } else if (option.action === "release_lease" && option.targetLeaseId) {
      await this.transitionLease({ leaseId: option.targetLeaseId, action: "release" });
      prop.status = "accepted";
      prop.resolution = option.label;
    } else if (option.action === "adopt_branch" && option.targetBranchId) {
      await this.updateSpeculativeBranch({ branchId: option.targetBranchId, status: "adopted" });
      prop.status = "accepted";
      prop.resolution = option.label;
    } else if (option.action === "discard_branch" && option.targetBranchId) {
      await this.updateSpeculativeBranch({ branchId: option.targetBranchId, status: "discarded" });
      prop.status = "dismissed";
      prop.resolution = option.label;
    } else {
      prop.status = "dismissed";
      prop.resolution = option.label;
    }

    prop.updatedAt = nowIso;
    this.store.upsertResourceProposal(prop);
    this.refreshProposals();
    this.emit();
    return this.snapshot();
  }

  /**
   * Starts an isolated, read-only Speculative Branch Exploration while an issue waits on human decision.
   * Enforces noExternalSideEffects=true, speculative=true (lowest priority), and yieldMode='pause'.
   */
  async startSpeculativeBranch(
    rawInput: SpeculativeBranchStartInput,
  ): Promise<{ branch: SpeculativeBranch; snapshot: ResourceSnapshot }> {
    const input = speculativeBranchStartInputSchema.parse(rawInput);
    const nowIso = new Date(this.now()).toISOString();
    const id = input.id ?? `spec-${randomUUID().slice(0, 8)}`;
    const branchName = input.branchName ?? `speculative/${input.issueId.toLowerCase()}-${id.slice(-4)}`;
    const budgetCap = {
      maxDurationMin: input.budgetCap?.maxDurationMin ?? 30,
      maxDiskGb: input.budgetCap?.maxDiskGb,
    };

    const leaseIds: string[] = [];
    let initialStatus: SpeculativeBranchStatus = "running";

    if (input.resourceId) {
      const { lease } = await this.requestLease({
        issueId: input.issueId,
        ownerType: "job",
        ownerId: id,
        title: `[分支探索] ${input.title}`,
        resourceId: input.resourceId,
        amount: input.resourceAmount ?? 1,
        yieldMode: "pause",
        speculative: true,
        budgetCap,
      });
      leaseIds.push(lease.id);
      if (lease.status !== "active") {
        initialStatus = "paused";
      }
    }

    const branch: SpeculativeBranch = {
      id,
      issueId: input.issueId,
      title: input.title,
      hypothesis: input.hypothesis,
      branchName,
      worktreePath: input.worktreePath ?? null,
      leaseIds,
      status: initialStatus,
      evidenceSummary: "",
      budgetCap,
      noExternalSideEffects: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.branches.unshift(branch);
    this.store.upsertSpeculativeBranch(branch);
    this.refreshProposals();
    this.emit();
    return { branch, snapshot: this.snapshot() };
  }

  async updateSpeculativeBranch(input: {
    branchId: string;
    status?: SpeculativeBranchStatus;
    evidenceSummary?: string;
  }): Promise<ResourceSnapshot> {
    const br = this.branches.find((b) => b.id === input.branchId);
    if (!br) throw new Error(`未找到探索分支：${input.branchId}`);

    const nowIso = new Date(this.now()).toISOString();
    if (typeof input.evidenceSummary === "string") {
      br.evidenceSummary = input.evidenceSummary;
    }
    if (input.status) {
      br.status = input.status;
    }
    br.updatedAt = nowIso;
    this.store.upsertSpeculativeBranch(br);

    if (br.status === "ready" || br.status === "adopted" || br.status === "discarded") {
      for (const lid of br.leaseIds) {
        const lease = this.leases.find((l) => l.id === lid);
        if (lease && lease.status !== "released") {
          await this.transitionLease({ leaseId: lid, action: "release" });
        }
      }
    }

    this.refreshProposals();
    this.emit();
    return this.snapshot();
  }

  /**
   * Optimistically updates the cached probe snapshot when a lease is acquired or freed
   * between polling ticks so immediate queue drain stays accurate.
   */
  private adjustManualOrCachedProbe(resource: ResourceDefinition, deltaAvailable: number): void {
    const cached = this.probeSnapshots.get(resource.id);
    if (!cached || cached.error) return;
    cached.available = Math.max(0, Math.min(cached.total, cached.available + deltaAvailable));
  }

  /**
   * Promotes the highest-priority queued leases that fit within current admittable capacity.
   */
  async drainQueue(resourceId: string): Promise<ResourceLease[]> {
    const resource = this.resources.find((r) => r.id === resourceId);
    if (!resource || !resource.enabled) return [];

    const goalsById = this.buildGoalsById();
    const probe = this.probeSnapshots.get(resource.id);
    const ordered = evaluateResourceQueue(resource, probe, this.leases, goalsById);
    const promoted: ResourceLease[] = [];

    for (const entry of ordered) {
      if (!entry.canAdmitNow) continue;
      const lease = this.leases.find((l) => l.id === entry.leaseId);
      if (!lease || lease.status !== "queued") continue;

      const nowIso = new Date(this.now()).toISOString();
      await this.driver.acquire?.(lease, resource);
      lease.status = "active";
      lease.startedAt = lease.startedAt ?? nowIso;
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      this.adjustManualOrCachedProbe(resource, -lease.amount);
      promoted.push(lease);
    }

    return promoted;
  }

  /**
   * Samples all enabled probes in parallel, drains queues if capacity opened up,
   * and appends periodic history samples to SQLite.
   */
  async pollProbesAndSample(forceSample = false): Promise<ResourceSnapshot> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const openInboxCount = this.getOpenInboxCount();

    await Promise.all(
      this.resources
        .filter((r) => r.enabled)
        .map(async (resource) => {
          const managedUsed = this.leases
            .filter((l) => l.resourceId === resource.id && l.status === "active")
            .reduce((sum, l) => sum + l.amount, 0);

          const provider = this.probes.get(resource.probe.type) ?? builtinManualProbe;
          try {
            const snap = await provider.sample(resource, {
              managedUsed,
              openInboxCount,
              nowIso,
            });
            this.probeSnapshots.set(resource.id, snap);
          } catch (err) {
            const prev = this.probeSnapshots.get(resource.id);
            this.probeSnapshots.set(resource.id, {
              total: prev?.total ?? resource.capacity,
              available: prev?.available ?? Math.max(0, resource.capacity - managedUsed),
              externalUsed: prev?.externalUsed,
              resetAt: prev?.resetAt ?? null,
              sampledAt: nowIso,
              error: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
            });
          }

          await this.drainQueue(resource.id);

          const lastMs = this.lastSampledMs.get(resource.id) ?? 0;
          if (forceSample || lastMs === 0 || nowMs - lastMs >= SAMPLE_INTERVAL_MS) {
            const cap = computeResourceCapacityView(resource, this.probeSnapshots.get(resource.id), this.leases);
            const activeLeaseIds = this.leases
              .filter((l) => l.resourceId === resource.id && l.status === "active")
              .map((l) => l.id);
            const queuedCount = this.leases.filter(
              (l) => l.resourceId === resource.id && l.status === "queued",
            ).length;

            const sample: ResourceSample = {
              resourceId: resource.id,
              ts: nowIso,
              total: cap.total,
              available: cap.available,
              managedUsed: cap.managedUsed,
              externalUsed: cap.externalUsed,
              activeLeaseIds,
              queuedCount,
            };
            this.store.appendResourceSample(sample);
            this.lastSampledMs.set(resource.id, nowMs);
          }
        }),
    );

    const pruneBefore = new Date(nowMs - SAMPLE_RETENTION_DAYS * 24 * 3600_000).toISOString();
    this.store.pruneResourceSamples(pruneBefore);

    // Enforce budgetCap timeouts on active speculative leases
    for (const lease of this.leases) {
      if (!lease.speculative || lease.status !== "active" || !lease.startedAt || !lease.budgetCap?.maxDurationMin) {
        continue;
      }
      const elapsedMin = (nowMs - Date.parse(lease.startedAt)) / 60_000;
      if (Number.isFinite(elapsedMin) && elapsedMin >= lease.budgetCap.maxDurationMin) {
        await this.transitionLease({ leaseId: lease.id, action: "pause" }).catch(() => undefined);
      }
    }

    this.refreshProposals();
    this.emit();
    return this.snapshot();
  }
}
