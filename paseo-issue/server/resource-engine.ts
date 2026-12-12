import { randomUUID } from "node:crypto";
import type { Goal } from "../shared/contracts.ts";
import {
  computeResourceCapacityView,
  detectResourceProposals,
  evaluateResourceQueue,
  leaseRequestInputSchema,
  parseResourceNumber,
  resolveResourceHostId,
  resourceInputSchema,
  speculativeBranchStartInputSchema,
  type HostResourceTelemetry,
  type LeaseRequestInput,
  type QueuedLeaseEntry,
  type ResourceActivityEntry,
  type ResourceActivityKind,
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
  builtinPaseoHostProbe,
  builtinPaseoInboxProbe,
  commandProbeProvider,
  createCommandLeaseDriver,
  type LeaseDriver,
  type ResourceProbeProvider,
} from "./resource-probes.ts";
import type { SqliteIssueStore } from "./sqlite-store.ts";

const SAMPLE_INTERVAL_MS = 5 * 60_000;
const DEFAULT_PROBE_INTERVAL_MS = 30_000;
const REMOTE_TELEMETRY_STALE_MS = 10 * 60_000;
const SAMPLE_RETENTION_DAYS = 30;
const SNAPSHOT_HISTORY_DAYS = 7;
const PROPOSAL_DISMISS_COOLDOWN_MS = 30 * 60_000;

export interface ResourceFederationBridge {
  getSelfHostId: () => string;
  getSelfHostLabel: () => string;
  fetchHostAvailableProviders: (serverId?: string) => Promise<string[]>;
  publishLocalHostTelemetry: (telemetry: HostResourceTelemetry) => Promise<boolean>;
  fetchRemoteHostTelemetry: (serverId: string) => Promise<{
    online: boolean;
    hostLabel: string;
    providers: string[];
    telemetry: HostResourceTelemetry | null;
  }>;
}

export interface ResourceEngineOptions {
  store: SqliteIssueStore;
  getGoals: () => readonly Goal[];
  getOpenInboxCount?: () => number;
  federation?: ResourceFederationBridge;
  now?: () => number;
  driver?: LeaseDriver;
  seedDefaults?: boolean;
}

export class ResourceManagerEngine {
  private readonly store: SqliteIssueStore;
  private readonly getGoals: () => readonly Goal[];
  private readonly getOpenInboxCount: () => number;
  private readonly federation?: ResourceFederationBridge;
  private readonly now: () => number;
  private readonly driver: LeaseDriver;
  private readonly seedDefaults: boolean;

  private readonly resourceLocks = new Map<string, Promise<void>>();
  private readonly probes = new Map<string, ResourceProbeProvider>();
  private readonly probeSnapshots = new Map<string, ResourceProbeSnapshot>();
  private readonly lastProbeRunMs = new Map<string, number>();
  private readonly lastSampledMs = new Map<string, number>();
  private readonly listeners = new Set<(snap: ResourceSnapshot) => void>();

  private resources: ResourceDefinition[] = [];
  private leases: ResourceLease[] = [];
  private proposals: ResourceProposal[] = [];
  private branches: SpeculativeBranch[] = [];
  private activities: ResourceActivityEntry[] = [];
  private nextResourceNumber = 1;

  constructor(options: ResourceEngineOptions) {
    this.store = options.store;
    this.getGoals = options.getGoals;
    this.getOpenInboxCount = options.getOpenInboxCount ?? (() => 0);
    this.federation = options.federation;
    this.now = options.now ?? (() => Date.now());
    this.driver = options.driver ?? createCommandLeaseDriver();
    this.seedDefaults = options.seedDefaults ?? true;

    this.registerProbe("builtin:paseo-host", builtinPaseoHostProbe);
    this.registerProbe("builtin:disk", builtinDiskProbe);
    this.registerProbe("builtin:local-gpu", builtinLocalGpuProbe);
    this.registerProbe("builtin:manual", builtinManualProbe);
    this.registerProbe("builtin:paseo-inbox", builtinPaseoInboxProbe);
    this.registerProbe("command", commandProbeProvider);
  }

  private allocateResourceIdentifier(): string {
    const num = this.nextResourceNumber;
    this.nextResourceNumber += 1;
    this.store.setMeta("nextResourceNumber", String(this.nextResourceNumber));
    return `R-${num}`;
  }

  private resolveResourceId(reference: string): string {
    const found = this.resources.find(
      (r) => r.id === reference || (r.identifier && r.identifier.toLowerCase() === reference.trim().toLowerCase()),
    );
    return found ? found.id : reference;
  }

  private recordActivity(input: {
    resourceId: string;
    kind: ResourceActivityKind;
    summary: string;
    issueId?: string | null;
    leaseId?: string | null;
    ownerType?: ResourceLease["ownerType"] | null;
    ownerId?: string | null;
    actorLabel?: string;
  }): void {
    const entry: ResourceActivityEntry = {
      id: `ract-${randomUUID().slice(0, 8)}`,
      resourceId: input.resourceId,
      at: new Date(this.now()).toISOString(),
      kind: input.kind,
      issueId: input.issueId ?? null,
      leaseId: input.leaseId ?? null,
      ownerType: input.ownerType ?? null,
      ownerId: input.ownerId ?? null,
      summary: input.summary,
      actorLabel: input.actorLabel ?? "系统",
    };
    this.activities.unshift(entry);
    if (this.activities.length > 300) this.activities.length = 300;
    this.store.appendResourceActivity(entry);
  }

  private async withResourceLock<T>(resourceId: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.resourceLocks.get(resourceId) ?? Promise.resolve();
    let unlock!: () => void;
    const gate = new Promise<void>((resolve) => { unlock = resolve; });
    const tail = previous.then(() => gate);
    this.resourceLocks.set(resourceId, tail);
    await previous;
    try {
      return await fn();
    } finally {
      unlock();
      if (this.resourceLocks.get(resourceId) === tail) this.resourceLocks.delete(resourceId);
    }
  }

  private resolveIssueId(reference: string): string {
    const goals = this.getGoals();
    const goal = goals.find((g) => g.id === reference || g.identifier?.toLowerCase() === reference.toLowerCase());
    if (goal) return goal.id;
    if (goals.length > 0) throw new Error(`未找到 Issue：${reference}`);
    return reference;
  }

  private stockAmountGb(resource: ResourceDefinition, amount: number): number {
    const factor = ({ gb: 1, gib: 1, mb: 1 / 1024, mib: 1 / 1024, kb: 1 / 1024 ** 2,
      kib: 1 / 1024 ** 2, b: 1 / 1024 ** 3, bytes: 1 / 1024 ** 3, tb: 1024, tib: 1024 } as Record<string, number>)[resource.unit.toLowerCase()];
    if (factor === undefined) throw new Error(`磁盘预算无法换算单位 ${resource.unit}，请使用 GB、MB 或其他标准存储单位`);
    return amount * factor;
  }

  private diskBudgetExceeded(lease: ResourceLease): boolean {
    const limit = lease.budgetCap?.maxDiskGb;
    if (limit === undefined) return false;
    let totalGb = 0;
    for (const owned of this.leases) {
      if (owned.ownerType !== lease.ownerType || owned.ownerId !== lease.ownerId ||
          (owned.status !== "active" && owned.status !== "queued")) continue;
      const resource = this.resources.find((r) => r.id === owned.resourceId);
      if (resource?.kind === "stock") {
        try { totalGb += this.stockAmountGb(resource, owned.amount); } catch { return true; }
      }
    }
    return totalGb > limit;
  }

  private branchBudgetExceeded(branch: SpeculativeBranch): boolean {
    if (this.now() - Date.parse(branch.createdAt) >= branch.budgetCap.maxDurationMin * 60_000) return true;
    if (branch.budgetCap.maxDiskGb === undefined) return false;
    let totalGb = 0;
    for (const lease of this.leases) {
      if (!branch.leaseIds.includes(lease.id) || (lease.status !== "active" && lease.status !== "queued")) continue;
      const resource = this.resources.find((r) => r.id === lease.resourceId);
      if (resource?.kind === "stock") {
        try { totalGb += this.stockAmountGb(resource, lease.amount); } catch { return true; }
      }
    }
    return totalGb > branch.budgetCap.maxDiskGb;
  }

  private leaseBudgetExceeded(lease: ResourceLease): boolean {
    const branch = this.branches.find((b) => b.leaseIds.includes(lease.id));
    if (branch && this.branchBudgetExceeded(branch)) return true;
    if (this.diskBudgetExceeded(lease)) return true;
    return Boolean(lease.speculative && lease.startedAt && lease.budgetCap?.maxDurationMin &&
      this.now() - Date.parse(lease.startedAt) >= lease.budgetCap.maxDurationMin * 60_000);
  }

  private activationBlockReason(lease: ResourceLease): string | null {
    const parent = this.branches.find((b) => b.leaseIds.includes(lease.id));
    if (parent && parent.status !== "running" && parent.status !== "paused") return "探索分支已结束，不再分配租约";
    if (this.leaseBudgetExceeded(lease)) return "探索预算已用尽，无法分配租约";
    if (parent?.status === "paused" && (lease.pendingActivation ?? "acquire") === "acquire" &&
        this.leases.some((l) => parent.leaseIds.includes(l.id) && (l.status === "suspended" || l.status === "spilled"))) {
      return "探索已暂停，请先恢复已有租约";
    }
    return null;
  }

  private syncBranchStatus(lease: ResourceLease, status: "running" | "paused"): void {
    for (const branch of this.branches) {
      if (!branch.leaseIds.includes(lease.id) || (branch.status !== "running" && branch.status !== "paused")) continue;
      branch.status = status;
      branch.updatedAt = new Date(this.now()).toISOString();
      this.store.upsertSpeculativeBranch(branch);
    }
  }

  registerProbe(type: ResourceProbeType | string, provider: ResourceProbeProvider): void {
    this.probes.set(type, provider);
  }

  initialize(): void {
    this.resources = this.store.listResources();
    this.leases = this.store.listResourceLeases();
    this.proposals = this.store.listResourceProposals();
    this.branches = this.store.listSpeculativeBranches();
    this.activities = this.store.listResourceActivities(300);

    const persistedNext = Number(this.store.getMeta("nextResourceNumber") ?? "1");
    let maxNum = Number.isFinite(persistedNext) && persistedNext >= 1 ? persistedNext - 1 : 0;
    for (const res of this.resources) {
      const n = parseResourceNumber(res.identifier);
      if (n > maxNum) maxNum = n;
    }
    this.nextResourceNumber = maxNum + 1;

    // Backfill R-N identifiers for any legacy resources
    for (const res of this.resources) {
      if (!res.identifier) {
        res.identifier = this.allocateResourceIdentifier();
        this.store.upsertResource(res);
      }
    }

    if (this.seedDefaults && this.resources.length === 0 && !this.store.getMeta("resourcesSeeded")) {
      const nowIso = new Date(this.now()).toISOString();
      const defaults: ResourceDefinition[] = [
        {
          id: "local-host",
          identifier: this.allocateResourceIdentifier(),
          name: "本机 Paseo Host",
          scope: "host:local",
          kind: "paseo_host",
          unit: "GB",
          capacity: 200,
          safetyMargin: 20,
          spillTarget: null,
          hostId: "local",
          agentProviders: [],
          resetAt: null,
          probe: { type: "builtin:paseo-host", path: "/", timeoutMs: 8_000 },
          enabled: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: "human-inbox",
          identifier: this.allocateResourceIdentifier(),
          name: "人类注意力 (Inbox)",
          scope: "global",
          kind: "human",
          unit: "项",
          capacity: 1,
          safetyMargin: 0,
          spillTarget: null,
          hostId: null,
          agentProviders: [],
          resetAt: null,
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
      queueOrder[res.id] = evaluateResourceQueue(res, p, this.leases, goalsById, (lease) => this.activationBlockReason(lease));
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
      activities: [...this.activities],
      updatedAt: new Date(this.now()).toISOString(),
    };
  }

  saveResource(rawInput: ResourceInput): ResourceSnapshot {
    const input = resourceInputSchema.parse(rawInput);
    const nowIso = new Date(this.now()).toISOString();
    const resolvedId = input.id ? this.resolveResourceId(input.id) : null;
    const existingIdx = resolvedId ? this.resources.findIndex((r) => r.id === resolvedId) : -1;
    const existing = existingIdx >= 0 ? this.resources[existingIdx] : null;

    const id = existing?.id ?? input.id ?? `res-${randomUUID().slice(0, 8)}`;
    const identifier = existing?.identifier || input.identifier?.trim() || this.allocateResourceIdentifier();
    const defaultProbeType: ResourceProbeType =
      input.kind === "paseo_host"
        ? "builtin:paseo-host"
        : input.kind === "api_quota" && input.probe?.command
          ? "command"
          : "builtin:manual";

    const next: ResourceDefinition = {
      id,
      identifier,
      name: input.name,
      scope: input.scope,
      kind: input.kind,
      unit: input.unit,
      capacity: input.capacity,
      safetyMargin: input.safetyMargin,
      spillTarget: input.spillTarget ?? existing?.spillTarget ?? null,
      hostId: input.hostId !== undefined ? input.hostId : existing?.hostId ?? null,
      agentProviders: input.agentProviders ?? existing?.agentProviders ?? [],
      resetAt: input.resetAt !== undefined ? input.resetAt : existing?.resetAt ?? null,
      probe: {
        type: input.probe?.type ?? existing?.probe.type ?? defaultProbeType,
        path: input.probe?.path ?? existing?.probe.path,
        command: input.probe?.command ?? existing?.probe.command,
        timeoutMs: input.probe?.timeoutMs ?? existing?.probe.timeoutMs ?? 8_000,
        intervalMs: input.probe?.intervalMs ?? existing?.probe.intervalMs,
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
    this.recordActivity({
      resourceId: next.id,
      kind: "resource_saved",
      summary: existing
        ? `更新资源配置 ${next.identifier} (${next.name})`
        : `注册资源 ${next.identifier} (${next.name} · ${next.capacity}${next.unit})`,
    });
    this.emit();
    return this.snapshot();
  }

  async removeResource(idOrIdentifier: string): Promise<ResourceSnapshot> {
    const id = this.resolveResourceId(idOrIdentifier);
    return this.withResourceLock(id, async () => {
      const resource = this.resources.find((r) => r.id === id);
      if (!resource) return this.snapshot();
      try {
        for (const lease of this.leases.filter((l) => l.resourceId === id && l.status === "active")) {
          await this.driver.release?.(lease, resource);
          lease.status = "released";
          this.syncBranchStatus(lease, "paused");
          lease.releasedAt = new Date(this.now()).toISOString();
          lease.updatedAt = lease.releasedAt;
          delete lease.pendingActivation;
          this.store.upsertResourceLease(lease);
          this.adjustManualOrCachedProbe(resource, lease.amount);
        }
        this.store.deleteResource(id);
        this.resources = this.resources.filter((r) => r.id !== id);
        this.leases = this.leases.filter((l) => l.resourceId !== id);
        this.activities = this.activities.filter((a) => a.resourceId !== id);
        this.probeSnapshots.delete(id);
        this.lastProbeRunMs.delete(id);
        this.lastSampledMs.delete(id);
      } finally {
        this.refreshProposals();
        this.emit();
      }
      return this.snapshot();
    });
  }

  async requestLease(rawInput: LeaseRequestInput): Promise<{ lease: ResourceLease; snapshot: ResourceSnapshot }> {
    const input = leaseRequestInputSchema.parse(rawInput);
    input.resourceId = this.resolveResourceId(input.resourceId);
    return this.withResourceLock(input.resourceId, () => this.requestLeaseUnlocked(input));
  }

  private async requestLeaseUnlocked(input: ReturnType<typeof leaseRequestInputSchema.parse>): Promise<{ lease: ResourceLease; snapshot: ResourceSnapshot }> {
    input.issueId = this.resolveIssueId(input.issueId);
    const resource = this.resources.find((r) => r.id === input.resourceId);
    if (!resource) {
      throw new Error(`未找到已注册的资源：${input.resourceId}`);
    }

    if (input.id && this.leases.some((l) => l.id === input.id)) throw new Error(`租约已存在：${input.id}`);
    const parentBranch = input.ownerType === "job" ? this.branches.find((b) => b.id === input.ownerId) : undefined;
    if (parentBranch) {
      if (parentBranch.status !== "running" && parentBranch.status !== "paused") throw new Error("探索分支已结束，无法申请租约");
      if (parentBranch.issueId !== input.issueId) throw new Error("探索租约必须关联同一 Issue");
      if (this.branchBudgetExceeded(parentBranch)) throw new Error("探索预算已用尽，无法申请租约");
      input.budgetCap = parentBranch.budgetCap;
      input.speculative = true;
    }
    if (resource.kind === "stock" && input.budgetCap?.maxDiskGb !== undefined) {
      const ownedGb = this.leases.filter((l) => l.ownerType === input.ownerType && l.ownerId === input.ownerId &&
        (l.status === "active" || l.status === "queued")).reduce((sum, l) => {
          const ownedResource = this.resources.find((r) => r.id === l.resourceId);
          return sum + (ownedResource?.kind === "stock" ? this.stockAmountGb(ownedResource, l.amount) : 0);
        }, 0);
      if (ownedGb + this.stockAmountGb(resource, input.amount) > input.budgetCap.maxDiskGb) {
        throw new Error(`申请量超过磁盘预算上限 ${input.budgetCap.maxDiskGb}GB`);
      }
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
      pendingActivation: "acquire",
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
    this.recordActivity({
      resourceId: resource.id,
      kind: "lease_requested",
      issueId: lease.issueId,
      leaseId: lease.id,
      ownerType: lease.ownerType,
      ownerId: lease.ownerId,
      summary: `申请占用 ${lease.amount}${resource.unit} · ${lease.title}`,
    });
    if (parentBranch) {
      parentBranch.leaseIds.push(lease.id);
      parentBranch.updatedAt = nowIso;
      this.store.upsertSpeculativeBranch(parentBranch);
    }

    // If a formal lease needs capacity held by speculative leases, preempt speculative leases first
    if (!isSpeculative) {
      await this.preemptSpeculativeFor(resource, lease.amount);
    }

    await this.drainQueueUnlocked(resource.id);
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
    return this.withResourceLock(lease.resourceId, () => this.transitionLeaseUnlocked(input));
  }

  private async transitionLeaseUnlocked(input: {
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
        const prevStatus = lease.status;
        if (prevStatus === "active") await this.driver.release?.(lease, resource);
        lease.status = "released";
        delete lease.pendingActivation;
        lease.releasedAt = nowIso;
        lease.updatedAt = nowIso;
        this.store.upsertResourceLease(lease);
        this.recordActivity({
          resourceId: resource.id,
          kind: "lease_released",
          issueId: lease.issueId,
          leaseId: lease.id,
          ownerType: lease.ownerType,
          ownerId: lease.ownerId,
          summary: prevStatus === "queued" ? `取消排队 · ${lease.title}` : `释放占用 ${lease.amount}${resource.unit} · ${lease.title}`,
        });
        if (prevStatus === "active") this.adjustManualOrCachedProbe(resource, lease.amount);
        await this.drainQueueUnlocked(resource.id);
      }
    } else if (input.action === "pause") {
      if (lease.status !== "active") {
        throw new Error(`只有运行中的租约才能休眠暂停（当前状态：${lease.status}）`);
      }
      await this.driver.pause?.(lease, resource);
      lease.status = "suspended";
      this.syncBranchStatus(lease, "paused");
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      this.recordActivity({
        resourceId: resource.id,
        kind: "lease_paused",
        issueId: lease.issueId,
        leaseId: lease.id,
        ownerType: lease.ownerType,
        ownerId: lease.ownerId,
        summary: `休眠让行 ${lease.amount}${resource.unit} · ${lease.title}`,
      });
      this.adjustManualOrCachedProbe(resource, lease.amount);
      await this.drainQueueUnlocked(resource.id);
    } else if (input.action === "resume") {
      if (lease.status !== "suspended") {
        throw new Error(`只有已休眠的租约才能恢复（当前状态：${lease.status}）`);
      }
      if (this.leaseBudgetExceeded(lease)) throw new Error("探索预算已用尽，无法恢复租约");
      lease.pendingActivation = "resume";
      lease.status = "queued";
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      this.recordActivity({
        resourceId: resource.id,
        kind: "lease_resumed",
        issueId: lease.issueId,
        leaseId: lease.id,
        ownerType: lease.ownerType,
        ownerId: lease.ownerId,
        summary: `恢复排队 · ${lease.title}`,
      });
      await this.drainQueueUnlocked(resource.id);
    } else if (input.action === "spill") {
      if (lease.status !== "active") {
        throw new Error(`只有活跃租约才能转存腾挪（当前状态：${lease.status}）`);
      }
      const target = (input.target ?? lease.yieldHint?.target ?? resource.spillTarget ?? "").trim();
      if (!target) throw new Error("未配置慢盘转存目标路径，无法执行转存");
      await this.driver.spill?.(lease, resource, target);
      lease.status = "spilled";
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      this.recordActivity({
        resourceId: resource.id,
        kind: "lease_spilled",
        issueId: lease.issueId,
        leaseId: lease.id,
        ownerType: lease.ownerType,
        ownerId: lease.ownerId,
        summary: `转存至 ${target} (${lease.amount}${resource.unit}) · ${lease.title}`,
      });
      this.adjustManualOrCachedProbe(resource, lease.amount);
      await this.drainQueueUnlocked(resource.id);
    } else if (input.action === "restore") {
      if (lease.status !== "spilled") {
        throw new Error(`只有已转存的租约才能迁回（当前状态：${lease.status}）`);
      }
      if (this.leaseBudgetExceeded(lease)) throw new Error("探索预算已用尽，无法迁回租约");
      lease.pendingActivation = "restore";
      lease.status = "queued";
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      this.recordActivity({
        resourceId: resource.id,
        kind: "lease_restored",
        issueId: lease.issueId,
        leaseId: lease.id,
        ownerType: lease.ownerType,
        ownerId: lease.ownerId,
        summary: `迁回排队 · ${lease.title}`,
      });
      await this.drainQueueUnlocked(resource.id);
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
      queueOrder[res.id] = evaluateResourceQueue(res, p, this.leases, goalsById, (lease) => this.activationBlockReason(lease));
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
      const existing = this.proposals.find((p) => p.dedupeKey === cand.dedupeKey && p.status === "open");
      if (existing) {
        existing.title = cand.title;
        existing.summary = cand.summary;
        existing.options = cand.options;
        existing.severity = cand.severity;
        existing.updatedAt = nowIso;
        this.store.upsertResourceProposal(existing);
        continue;
      }
      const dismissed = this.proposals.find((p) => p.dedupeKey === cand.dedupeKey &&
        p.status === "dismissed" && p.resolution !== "条件已自动解除" &&
        this.now() - Date.parse(p.updatedAt) < PROPOSAL_DISMISS_COOLDOWN_MS);
      if (dismissed) continue;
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
    if (prop.resourceId) {
      this.recordActivity({
        resourceId: prop.resourceId,
        kind: "proposal_resolved",
        issueId: prop.issueId,
        summary: `处理预警「${prop.title}」→ ${option.label}`,
      });
    }
    this.refreshProposals();
    this.emit();
    return this.snapshot();
  }

  /**
   * Registers a read-only exploration plan and optional preemptible lease.
   * Worktrees and execution are managed by the caller, not created by this engine.
   */
  async startSpeculativeBranch(
    rawInput: SpeculativeBranchStartInput,
  ): Promise<{ branch: SpeculativeBranch; snapshot: ResourceSnapshot }> {
    const input = speculativeBranchStartInputSchema.parse(rawInput);
    input.issueId = this.resolveIssueId(input.issueId);
    if (input.resourceId) {
      return this.withResourceLock(input.resourceId, () => this.startSpeculativeBranchUnlocked(input));
    }
    return this.startSpeculativeBranchUnlocked(input);
  }

  private async startSpeculativeBranchUnlocked(
    input: ReturnType<typeof speculativeBranchStartInputSchema.parse>,
  ): Promise<{ branch: SpeculativeBranch; snapshot: ResourceSnapshot }> {
    if (input.id && this.branches.some((b) => b.id === input.id)) throw new Error(`探索分支已存在：${input.id}`);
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
      const { lease } = await this.requestLeaseUnlocked(leaseRequestInputSchema.parse({
        issueId: input.issueId,
        ownerType: "job",
        ownerId: id,
        title: `[分支探索] ${input.title}`,
        resourceId: input.resourceId,
        amount: input.resourceAmount ?? 1,
        yieldMode: "pause",
        speculative: true,
        budgetCap,
      }));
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
    return this.withResourceLock(resourceId, () => this.drainQueueUnlocked(resourceId));
  }

  private async drainQueueUnlocked(resourceId: string): Promise<ResourceLease[]> {
    const resource = this.resources.find((r) => r.id === resourceId);
    if (!resource || !resource.enabled) return [];

    const goalsById = this.buildGoalsById();
    const probe = this.probeSnapshots.get(resource.id);
    const ordered = evaluateResourceQueue(resource, probe, this.leases, goalsById, (lease) => this.activationBlockReason(lease));
    const promoted: ResourceLease[] = [];

    for (const entry of ordered) {
      if (!entry.canAdmitNow) continue;
      const lease = this.leases.find((l) => l.id === entry.leaseId);
      if (!lease || lease.status !== "queued" || this.activationBlockReason(lease)) continue;

      const nowIso = new Date(this.now()).toISOString();
      const activation = lease.pendingActivation ?? "acquire";
      await this.driver[activation]?.(lease, resource);
      delete lease.pendingActivation;
      lease.status = "active";
      this.syncBranchStatus(lease, "running");
      lease.startedAt = lease.startedAt ?? nowIso;
      lease.updatedAt = nowIso;
      this.store.upsertResourceLease(lease);
      this.recordActivity({
        resourceId: resource.id,
        kind: "lease_activated",
        issueId: lease.issueId,
        leaseId: lease.id,
        ownerType: lease.ownerType,
        ownerId: lease.ownerId,
        summary: `开始占用 ${lease.amount}${resource.unit} (${activation}) · ${lease.title}`,
      });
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

    // Mark the parent before pausing leases: a pause may drain a sibling queue.
    const exceededBranches = new Set<string>();
    for (const branch of this.branches) {
      if (branch.status !== "running" || !this.branchBudgetExceeded(branch)) continue;
      exceededBranches.add(branch.id);
      branch.status = "paused";
      branch.updatedAt = nowIso;
      this.store.upsertSpeculativeBranch(branch);
    }
    const shouldPause = (lease: ResourceLease) => this.leaseBudgetExceeded(lease) ||
      this.branches.some((b) => exceededBranches.has(b.id) && b.leaseIds.includes(lease.id));
    for (const lease of [...this.leases]) {
      if (lease.status === "active" && shouldPause(lease)) {
        await this.withResourceLock(lease.resourceId, async () => {
          if (lease.status === "active" && shouldPause(lease)) {
            await this.transitionLeaseUnlocked({ leaseId: lease.id, action: "pause" });
          }
        });
      }
    }

    await Promise.all(
      this.resources
        .filter((r) => r.enabled)
        .map((listedResource) => this.withResourceLock(listedResource.id, async () => {
          const resource = this.resources.find((r) => r.id === listedResource.id);
          if (!resource || !resource.enabled) return;
          const isZeroCostProbe =
            resource.probe.type === "builtin:paseo-inbox" || resource.probe.type === "builtin:manual";
          const intervalMs = resource.probe.intervalMs ?? (isZeroCostProbe ? 0 : DEFAULT_PROBE_INTERVAL_MS);
          const lastProbeMs = this.lastProbeRunMs.get(resource.id) ?? 0;
          const shouldProbe = forceSample || intervalMs === 0 || lastProbeMs === 0 || nowMs - lastProbeMs >= intervalMs;

          if (shouldProbe) {
            const managedUsed = this.leases
              .filter((l) => l.resourceId === resource.id && l.status === "active")
              .reduce((sum, l) => sum + l.amount, 0);

            try {
              const snap = await this.executeResourceProbe(resource, managedUsed, openInboxCount, nowMs, nowIso);
              if (this.resources.find((r) => r.id === resource.id) !== resource) return;
              this.probeSnapshots.set(resource.id, snap);
              this.lastProbeRunMs.set(resource.id, nowMs);
            } catch (err) {
              if (this.resources.find((r) => r.id === resource.id) !== resource) return;
              const prev = this.probeSnapshots.get(resource.id);
              this.probeSnapshots.set(resource.id, {
                total: prev?.total ?? resource.capacity,
                available: prev?.available ?? Math.max(0, resource.capacity - managedUsed),
                externalUsed: prev?.externalUsed,
                resetAt: prev?.resetAt ?? null,
                sampledAt: nowIso,
                error: err instanceof Error ? err.message.slice(0, 240) : String(err).slice(0, 240),
              });
              this.lastProbeRunMs.set(resource.id, nowMs);
            }
          }

          await this.drainQueueUnlocked(resource.id);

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
        })),
    );

    const pruneBefore = new Date(nowMs - SAMPLE_RETENTION_DAYS * 24 * 3600_000).toISOString();
    this.store.pruneResourceSamples(pruneBefore);

    this.refreshProposals();
    this.emit();
    return this.snapshot();
  }

  /**
   * Executes a single-shot resource probe either locally or via Paseo federation
   * when the resource targets a remote child host.
   */
  private async executeResourceProbe(
    resource: ResourceDefinition,
    managedUsed: number,
    openInboxCount: number,
    nowMs: number,
    nowIso: string,
  ): Promise<ResourceProbeSnapshot> {
    const selfHostId = this.federation?.getSelfHostId() ?? "local";
    const targetHostId = resolveResourceHostId(resource, selfHostId);
    const isRemoteHost = Boolean(
      this.federation &&
      targetHostId &&
      targetHostId !== "local" &&
      targetHostId !== selfHostId,
    );

    const isFederatedBuiltin =
      resource.probe.type === "builtin:paseo-host" ||
      resource.probe.type === "builtin:disk" ||
      resource.probe.type === "builtin:local-gpu";

    if (isRemoteHost && isFederatedBuiltin && this.federation && targetHostId) {
      const remote = await this.federation.fetchRemoteHostTelemetry(targetHostId);
      if (!remote.online) {
        throw new Error(`远端主机 ${remote.hostLabel} 当前离线`);
      }
      if (!remote.telemetry) {
        const provHint = remote.providers.length > 0 ? `（已发现 Providers: ${remote.providers.join(", ")}）` : "";
        throw new Error(`远端主机 ${remote.hostLabel} 在线${provHint}，尚未收到硬件遥测；请在子主机启用 paseo-issue 插件`);
      }
      const ageMs = nowMs - Date.parse(remote.telemetry.sampledAt);
      if (Number.isFinite(ageMs) && ageMs > REMOTE_TELEMETRY_STALE_MS) {
        throw new Error(`远端主机 ${remote.hostLabel} 硬件遥测已过期（超过 ${Math.round(REMOTE_TELEMETRY_STALE_MS / 60_000)} 分钟未更新）`);
      }

      const hm = remote.telemetry.hostMetrics;
      const mergedProviders = Array.from(
        new Set([...(resource.agentProviders ?? []), ...(hm.agentProviders ?? []), ...remote.providers]),
      );
      const hostMetrics = {
        ...hm,
        ...(mergedProviders.length > 0 ? { agentProviders: mergedProviders } : {}),
      };

      let total = 100;
      let available = 100;
      if (resource.probe.type === "builtin:disk" || (resource.probe.type === "builtin:paseo-host" && resource.unit === "GB")) {
        total = hostMetrics.diskTotalGb;
        available = hostMetrics.diskFreeGb;
      } else if (resource.probe.type === "builtin:local-gpu" || (resource.probe.type === "builtin:paseo-host" && resource.unit === "卡")) {
        if (typeof hostMetrics.gpuTotal !== "number") {
          throw new Error(`远端主机 ${remote.hostLabel} 未检测到 NVIDIA GPU`);
        }
        total = hostMetrics.gpuTotal;
        available = hostMetrics.gpuAvailable ?? 0;
      } else {
        const memUsedPct = hostMetrics.memTotalGb > 0
          ? Math.round(((hostMetrics.memTotalGb - hostMetrics.memFreeGb) / hostMetrics.memTotalGb) * 100)
          : 0;
        const diskUsedPct = hostMetrics.diskTotalGb > 0
          ? Math.round(((hostMetrics.diskTotalGb - hostMetrics.diskFreeGb) / hostMetrics.diskTotalGb) * 100)
          : 0;
        const pressurePct = Math.min(100, Math.max(hostMetrics.cpuLoadPct, memUsedPct, diskUsedPct));
        total = 100;
        available = Math.max(0, 100 - pressurePct);
      }

      const externalUsed = Math.max(0, Math.round((total - available - managedUsed) * 10) / 10);
      return {
        total,
        available,
        externalUsed,
        sampledAt: remote.telemetry.sampledAt,
        hostMetrics,
        meta: {
          source: "federated",
          hostLabel: remote.hostLabel,
        },
      };
    }

    // Local probe execution
    const agentProviders =
      resource.probe.type === "builtin:paseo-host" && this.federation
        ? await this.federation.fetchHostAvailableProviders(selfHostId).catch(() => [])
        : undefined;

    const provider = this.probes.get(resource.probe.type) ?? builtinManualProbe;
    const snap = await provider.sample(resource, {
      managedUsed,
      openInboxCount,
      nowIso,
      agentProviders,
    });

    // Publish local host hardware telemetry so parent Hub nodes can aggregate it via Paseo federation
    if (resource.probe.type === "builtin:paseo-host" && snap.hostMetrics && this.federation) {
      void this.federation
        .publishLocalHostTelemetry({
          serverId: selfHostId,
          hostLabel: this.federation.getSelfHostLabel(),
          sampledAt: snap.sampledAt,
          hostMetrics: snap.hostMetrics,
        })
        .catch(() => undefined);
    }

    return snap;
  }
}
