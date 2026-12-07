import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import {
  goalInputSchema,
  resourceInputSchema,
  type AccessMode,
  type BlockReason,
  type DesiredBinding,
  type DriverInfo,
  type Goal,
  type GoalInput,
  type GrantContext,
  type InboxItem,
  type KernelSettings,
  type Lifetime,
  type MissionSnapshot,
  type Resource,
  type ResourceInput,
  type ResourceItem,
  type ResourceOperation,
  type WritePreview,
} from "../shared/contracts.ts";
import { resolveRepoAndBranch } from "./drivers/git.ts";
import { DriverRegistry } from "./drivers/registry.ts";
import type { AgentLifecycleEvent, DriverRuntime } from "./drivers/types.ts";
import type { PaseoAgentAdapter } from "./paseo-client.ts";
import { defaultSettings, type KernelStores } from "./store.ts";

export interface NotificationEvent {
  key: string;
  title: string;
  body: string;
  agentId?: string | null;
}

export interface KernelOptions {
  stores: KernelStores;
  adapter: PaseoAgentAdapter;
  registry?: DriverRegistry;
  defaultWorkDir?: string;
  studioDir?: string;
  resolveGitTarget?: typeof resolveRepoAndBranch;
  now?: () => Date;
  id?: () => string;
  onNotify?: (event: NotificationEvent) => void;
}

const TERMINAL_GOALS = new Set<Goal["status"]>(["done", "canceled"]);

export function itemAvailability(
  resourceId: string,
  itemId: string,
  operations: readonly ResourceOperation[],
): { sharedCount: number; exclusiveCount: number; freeForShared: boolean; freeForExclusive: boolean } {
  let sharedCount = 0;
  let exclusiveCount = 0;
  for (const op of operations) {
    if (op.kind !== "acquire" || op.status !== "active") continue;
    if (op.resourceId !== resourceId || op.itemId !== itemId) continue;
    if (op.mode === "exclusive") exclusiveCount += 1;
    else sharedCount += 1;
  }
  return {
    sharedCount,
    exclusiveCount,
    freeForShared: exclusiveCount === 0,
    freeForExclusive: exclusiveCount === 0 && sharedCount === 0,
  };
}

export function availableItemsForMode(
  resource: Resource,
  mode: AccessMode,
  operations: readonly ResourceOperation[],
): ResourceItem[] {
  return resource.items.filter((item) => {
    const avail = itemAvailability(resource.id, item.id, operations);
    return mode === "exclusive" ? avail.freeForExclusive : avail.freeForShared;
  });
}

function mergeGrantContexts(contexts: readonly (GrantContext | undefined)[]): GrantContext {
  const env: Record<string, string> = {};
  const promptHints: string[] = [];
  let workspaceId: string | undefined;
  let cwd: string | undefined;
  for (const ctx of contexts) {
    if (!ctx) continue;
    if (ctx.workspaceId) workspaceId = ctx.workspaceId;
    if (ctx.cwd) cwd = ctx.cwd;
    if (ctx.env) {
      for (const [k, v] of Object.entries(ctx.env)) {
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && !k.startsWith("PASEO_") && !v.includes("\0")) {
          env[k] = v;
        }
      }
    }
    if (ctx.promptHints) promptHints.push(...ctx.promptHints);
  }
  return {
    ...(workspaceId ? { workspaceId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(Object.keys(env).length > 0 ? { env } : {}),
    ...(promptHints.length > 0 ? { promptHints } : {}),
  };
}

function assertNoGoalCycles(goals: readonly Goal[]) {
  const map = new Map(goals.map((g) => [g.id, g]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string) => {
    if (visited.has(id)) return;
    if (visiting.has(id)) throw new Error("目标依赖不能形成循环。");
    visiting.add(id);
    for (const dep of map.get(id)?.dependencies ?? []) visit(dep);
    visiting.delete(id);
    visited.add(id);
  };
  for (const g of goals) visit(g.id);
}

function dedupeBindings(bindings: readonly DesiredBinding[]): DesiredBinding[] {
  const seen = new Set<string>();
  const out: DesiredBinding[] = [];
  for (const b of bindings) {
    const key = `${b.resourceId}\0${b.itemId ?? "*"}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      resourceId: b.resourceId,
      itemId: b.itemId ?? null,
      ...(b.mode ? { mode: b.mode } : {}),
      ...(b.lifetime ? { lifetime: b.lifetime } : {}),
    });
  }
  return out;
}

export function formatResourcesReport(
  resources: readonly Resource[],
  operations: readonly ResourceOperation[],
  drivers: readonly DriverInfo[] = [],
): string {
  const lines: string[] = [];
  if (drivers.length > 0) {
    lines.push("# Available Resource Drivers");
    for (const d of drivers) {
      lines.push(`- ${d.type} (${d.label}${d.external ? ", external" : ""}): ${d.description}`);
    }
    lines.push("");
  }
  if (resources.length === 0) {
    lines.push("# Resources\n\nNo resources mounted yet.");
    return lines.join("\n");
  }
  lines.push("# Resources & Operations");
  for (const res of resources) {
    const activeAcq = operations.filter((o) => o.resourceId === res.id && o.kind === "acquire" && o.status === "active");
    const pendingAcq = operations.filter((o) => o.resourceId === res.id && o.kind === "acquire" && o.status === "pending");
    const pendingWrite = operations.filter((o) => o.resourceId === res.id && o.kind === "write" && o.status === "pending");
    const freeExcl = availableItemsForMode(res, "exclusive", operations);
    const freeShared = availableItemsForMode(res, "shared", operations);

    lines.push(
      `\n## ${res.name} (id: ${res.id}, driver: ${res.driverType}, defaultMode: ${res.policy.defaultMode}, approval: shared=${res.policy.approval.shared}/exclusive=${res.policy.approval.exclusive}/write=${res.policy.approval.write})`,
    );
    if (res.description) lines.push(`Notes: ${res.description}`);
    lines.push(`- Total (${res.items.length}): ${res.items.map((i) => `${i.name}[id=${i.id}]`).join(", ") || "none"}`);
    lines.push(`- Free (exclusive: ${freeExcl.length}, shared: ${freeShared.length}): ${freeShared.map((i) => `${i.name}[id=${i.id}]`).join(", ") || "none"}`);
    lines.push(
      `- Active Acquires (${activeAcq.length}): ${
        activeAcq
          .map((o) => {
            const itemName = res.items.find((i) => i.id === o.itemId)?.name ?? o.itemId;
            return `${itemName} [${o.mode ?? "shared"}/${o.lifetime ?? "transient"}] -> "${o.ownerLabel || o.ownerId}" (opId=${o.id})`;
          })
          .join("; ") || "none"
      }`,
    );
    lines.push(
      `- Pending Acquires (${pendingAcq.length}): ${
        pendingAcq
          .map((o) => `opId=${o.id} owner="${o.ownerLabel || o.ownerId}" mode=${o.mode ?? res.policy.defaultMode} item=${o.itemId ?? "any"} reason="${o.reason}"`)
          .join("; ") || "none"
      }`,
    );
    lines.push(
      `- Pending Writes (${pendingWrite.length}): ${
        pendingWrite
          .map((o) => `opId=${o.id} owner="${o.ownerLabel || o.ownerId}" item=${o.itemId ?? "any"} reason="${o.reason}"`)
          .join("; ") || "none"
      }`,
    );
  }
  return lines.join("\n");
}

/**
 * Minimal v4 Kernel: manages ONLY Goals, Mounted Resources (via ResourceDriver),
 * and Unified Operations (acquire / write / decide / release) with soft enforcement.
 */
export class MissionKernel {
  private settings: KernelSettings = defaultSettings();
  private goals: Goal[] = [];
  private resources: Resource[] = [];
  private operations: ResourceOperation[] = [];
  private error: string | null = null;
  private ready = false;
  private stopped = false;
  private pending: Promise<unknown> = Promise.resolve();
  private listeners = new Set<(snap: MissionSnapshot) => void>();

  readonly registry: DriverRegistry;
  private readonly stores: KernelStores;
  private readonly adapter: PaseoAgentAdapter;
  private readonly defaultWorkDir: string;
  private readonly studioDir: string;
  private readonly resolveGitTarget: typeof resolveRepoAndBranch;
  private readonly now: () => Date;
  private readonly id: () => string;
  private readonly onNotify?: (event: NotificationEvent) => void;

  constructor(options: KernelOptions) {
    this.stores = options.stores;
    this.adapter = options.adapter;
    this.registry = options.registry ?? new DriverRegistry();
    this.defaultWorkDir = options.defaultWorkDir ?? process.cwd();
    this.studioDir = options.studioDir ?? join(this.defaultWorkDir, "mission-studio");
    this.resolveGitTarget = options.resolveGitTarget ?? resolveRepoAndBranch;
    this.now = options.now ?? (() => new Date());
    this.id = options.id ?? randomUUID;
    this.onNotify = options.onNotify;
  }

  private serialize<T>(op: () => Promise<T>): Promise<T> {
    const result = this.pending.then(async () => {
      try {
        return await op();
      } catch (err) {
        this.error = err instanceof Error ? err.message : String(err);
        this.emit();
        throw err;
      }
    });
    this.pending = result.catch(() => undefined);
    return result;
  }

  private assertReady() {
    if (!this.ready || this.stopped) throw new Error("Mission Control 尚未启动。");
  }

  private emit() {
    if (!this.ready || this.listeners.size === 0) return;
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Ignore subscriber errors.
      }
    }
  }

  private notify(event: NotificationEvent) {
    try {
      this.onNotify?.(event);
    } catch {
      // Best-effort notification.
    }
  }

  private async persistAll(flags: { settings?: boolean; goals?: boolean; resources?: boolean; operations?: boolean }) {
    if (flags.settings) await this.stores.settings.write(this.settings);
    if (flags.goals) await this.stores.goals.write(this.goals);
    if (flags.resources) await this.stores.resources.write(this.resources);
    if (flags.operations) await this.stores.operations.write(this.operations);
    this.error = null;
    this.emit();
  }

  private driverRuntime(): DriverRuntime {
    return {
      adapter: this.adapter,
      defaultWorkDir: this.defaultWorkDir,
      now: this.now,
      id: this.id,
      getGoal: (ownerId) => {
        const g = this.goals.find((x) => x.id === ownerId);
        return g ? structuredClone(g) : null;
      },
      getAutoApprove: () => this.settings.autoApproveMissionTools,
      updateGrantState: async (opId, patch) => {
        const target = this.operations.find((o) => o.id === opId);
        if (!target) return;
        target.grantState = { ...(target.grantState ?? {}), ...patch };
        await this.persistAll({ operations: true });
      },
      blockOwner: async (ownerId, detail) => {
        await this.blockGoalLocked(ownerId, {
          kind: detail.kind,
          summary: detail.summary,
          options: detail.options ?? [],
        });
      },
      unblockPermission: async (ownerId) => {
        const goal = this.goals.find((g) => g.id === ownerId);
        if (!goal || goal.status !== "blocked" || goal.blockReason?.kind !== "permission") return;
        goal.status = "active";
        goal.blockReason = null;
        goal.updatedAt = this.now().toISOString();
        await this.persistAll({ goals: true });
      },
    };
  }

  // --- Lifecycle & Subscriptions ---

  initialize(): Promise<void> {
    return this.serialize(async () => {
      if (this.ready) return;
      const [settings, goals, resources, operations] = await Promise.all([
        this.stores.settings.read(),
        this.stores.goals.read(),
        this.stores.resources.read(),
        this.stores.operations.read(),
      ]);
      assertNoGoalCycles(goals);
      this.settings = settings;
      this.goals = goals;
      this.resources = resources;
      this.operations = operations;
      this.ready = true;
      this.error = null;
      this.emit();
    });
  }

  dispose(): Promise<void> {
    return this.serialize(async () => {
      this.stopped = true;
      this.listeners.clear();
    });
  }

  subscribe(listener: (snap: MissionSnapshot) => void): () => void {
    this.listeners.add(listener);
    if (this.ready) listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  snapshot(): MissionSnapshot {
    const resMap = new Map(this.resources.map((r) => [r.id, r]));
    const goalMap = new Map(this.goals.map((g) => [g.id, g]));
    const inbox: InboxItem[] = [];

    for (const op of this.operations) {
      if (op.status !== "pending") continue;
      const res = resMap.get(op.resourceId);
      if (!res) continue;
      const ownerGoal = goalMap.get(op.ownerId);
      if (ownerGoal?.archivedAt) continue;

      if (op.kind === "acquire") {
        const mode = op.mode ?? res.policy.defaultMode;
        if (res.policy.approval[mode] !== "manual") continue;
        const itemName = op.itemId ? res.items.find((i) => i.id === op.itemId)?.name ?? op.itemId : "任意可用项";
        inbox.push({
          id: `acq:${op.id}`,
          kind: "acquire",
          goalId: ownerGoal?.id ?? null,
          opId: op.id,
          resourceId: res.id,
          agentId: op.ownerAgentId,
          title: `申请资源：${res.name}（${itemName} · ${mode === "shared" ? "共享" : "独占"}）`,
          summary: `${op.ownerLabel || op.ownerId}：${op.reason || "申请使用"}`,
          createdAt: op.createdAt,
        });
      } else {
        const itemName = op.itemId ? res.items.find((i) => i.id === op.itemId)?.name ?? op.itemId : "";
        inbox.push({
          id: `wrt:${op.id}`,
          kind: "write",
          goalId: ownerGoal?.id ?? null,
          opId: op.id,
          resourceId: res.id,
          agentId: op.ownerAgentId,
          title: `写入准入：${res.name}${itemName ? ` · ${itemName}` : ""}`,
          summary: op.reason || `${op.ownerLabel || op.ownerId} 请求写入变更`,
          createdAt: op.createdAt,
        });
      }
    }

    for (const g of this.goals) {
      if (g.archivedAt) continue;
      if (g.status === "blocked" && g.blockReason) {
        inbox.push({
          id: `blk:${g.id}`,
          kind: "blocked",
          goalId: g.id,
          opId: null,
          resourceId: null,
          agentId: this.activeAgentIdForOwner(g.id),
          title: `需要处理：${g.title}`,
          summary: g.blockReason.summary,
          createdAt: g.blockReason.createdAt,
        });
      } else if (g.status === "review") {
        const hasPendingWrite = this.operations.some((o) => o.ownerId === g.id && o.kind === "write" && o.status === "pending");
        if (!hasPendingWrite) {
          inbox.push({
            id: `rev:${g.id}`,
            kind: "review",
            goalId: g.id,
            opId: null,
            resourceId: null,
            agentId: this.activeAgentIdForOwner(g.id),
            title: `待确认达成：${g.title}`,
            summary: g.summary || "目标已提交审阅，确认后标记达成。",
            createdAt: g.updatedAt,
          });
        }
      }
    }

    inbox.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

    return {
      settings: structuredClone(this.settings),
      drivers: this.registry.listInfo(),
      goals: structuredClone(this.goals),
      resources: structuredClone(this.resources),
      operations: structuredClone(this.operations),
      inbox,
      error: this.error,
    };
  }

  // --- Sync Lookups for Hooks ---

  inspectResourcesText(): string {
    return formatResourcesReport(this.resources, this.operations, this.registry.listInfo());
  }

  inspectGoalsText(): string {
    const active = this.goals.filter((g) => !g.archivedAt);
    if (active.length === 0) return "# Goals\n\nNo active goals yet.";
    const lines = ["# Goals"];
    for (const g of active) {
      const deps = g.dependencies.length > 0 ? ` deps=[${g.dependencies.join(", ")}]` : "";
      lines.push(`- [${g.status}] P${g.priority} ${g.title} (id: ${g.id})${deps}`);
    }
    return lines.join("\n");
  }

  async openStudioSession(
    input: { kind: "goal" | "resource"; provider?: string },
    paseo?: PaseoApi,
  ): Promise<{ workspaceId: string; agentId: string }> {
    this.assertReady();

    let hostProjects: string[] = [];
    let hostProviders: string[] = [];
    if (paseo) {
      const [projRes, provRes] = await Promise.allSettled([
        paseo.projects.list(),
        paseo.providers.listAvailable(),
      ]);
      if (projRes.status === "fulfilled") {
        hostProjects = projRes.value.projects
          .filter((p) => p.projectKind === "git")
          .map((p) => `- ${p.projectDisplayName}: ${p.projectRootPath}`);
      }
      if (provRes.status === "fulfilled") {
        hostProviders = provRes.value.providers
          .filter((p) => p.available)
          .map((p) => String(p.provider));
      }
    }

    const hostSection = [
      hostProjects.length > 0 ? `## 本机已注册 Git 项目\n${hostProjects.join("\n")}` : "",
      hostProviders.length > 0 ? `## 可用 Agent Providers\n${hostProviders.join(", ")}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");

    const systemPrompt =
      input.kind === "goal"
        ? [
            "你是 Paseo 目标台（Mission Control）的「目标创建助手」。",
            "你的职责是通过简洁、聚焦的中文问答帮用户明确想法，并在用户确认后调用 `goal_create` 创建具体目标（复杂任务可拆分为多个有 `dependencies` 依赖的扁平目标）。",
            "规则：",
            "1. 先参考已注入的本机 Git 项目、可用 Provider、现有目标与资源；需要最新状态时可调用 `goal_inspect` / `resource_inspect`。",
            "2. 开场直接给用户 1~3 个简短具体的问题（不要长篇讲原理）：想达成什么目标与验收标准？是否关联某个 Git 仓库/目标分支（或纯非 Git 任务）？是否需要分配 Agent 会话、前置依赖或其他资源？",
            "3. 信息足够后，先列出简洁的目标草案摘要（标题、说明/验收、优先级、绑定的 Git/会话/资源、前置依赖），征得用户确认后再调用 `goal_create`（用户明确说直接建时可直接调用）。",
            "4. Git 分支任务传 `quickGit: { repoPath, targetBranch }`，Agent 会话传 `quickSession: { provider }`，已有资源传 `bindings`。",
            hostSection,
          ]
            .filter(Boolean)
            .join("\n\n")
        : [
            "你是 Paseo 目标台（Mission Control）的「资源配置助手」。",
            "你的职责是通过简洁、聚焦的中文问答帮用户梳理并挂载资源，并在用户确认后调用 `resource_save` 完成创建。",
            "规则：",
            "1. 内置资源类型：`generic`（通用条目账本，可注入环境变量）、`git-branch`（自由创建分支与提交，仅合入目标分支走 write 审批）、`agent-session`（原生会话分配与自动续跑）。外部驱动可放在 `~/.paseo/mission/drivers/*.mjs`。",
            "2. 先参考已注入的可用驱动、本机项目与现有资源；需要刷新时可调用 `resource_inspect`。",
            "3. 开场直接问用户 1~3 个简短问题：想挂载哪类资源？默认偏向共享（不占限额可并发）还是独占？审批策略（自动/人工，及是否开启 write）与具体条目/仓库路径/Provider 是什么？",
            "4. 信息足够后，给出简洁配置草案，确认后调用 `resource_save` 挂载；如需自定义外部驱动也可帮用户编写 `.mjs`。",
            hostSection,
          ]
            .filter(Boolean)
            .join("\n\n");

    const prompt =
      input.kind === "goal"
        ? "用户刚刚点击了「新建目标」。请用中文简短自然地向用户打招呼并开始提问，帮他创建目标。"
        : "用户刚刚点击了「挂载资源」。请用中文简短自然地向用户打招呼并开始提问，帮他配置并挂载资源。";

    return this.adapter.openStudioSession(
      {
        studioDir: this.studioDir,
        workspaceTitle: "目标台 · 规划工作区",
        sessionTitle: input.kind === "goal" ? "创建目标" : "挂载资源",
        provider: input.provider,
        labels: { "mission.studio": input.kind },
        systemPrompt,
        prompt,
      },
      paseo,
    );
  }

  getSettings(): KernelSettings {
    return structuredClone(this.settings);
  }

  findGoalByAgentId(agentId: string): Goal | null {
    const activeOp = this.operations.find(
      (o) => o.kind === "acquire" && o.status === "active" && o.grantState?.agentId === agentId,
    );
    if (activeOp) {
      const g = this.goals.find((x) => x.id === activeOp.ownerId);
      if (g) return structuredClone(g);
    }
    return null;
  }

  findGoalByWorkspaceId(workspaceId: string): Goal | null {
    const op = this.operations.find(
      (o) =>
        o.kind === "acquire" &&
        o.status === "active" &&
        (o.grantContext?.workspaceId === workspaceId || o.grantState?.workspaceId === workspaceId),
    );
    if (!op) return null;
    const g = this.goals.find((x) => x.id === op.ownerId);
    return g ? structuredClone(g) : null;
  }

  activeAgentIdForOwner(ownerId: string): string | null {
    const op = this.operations.find(
      (o) => o.ownerId === ownerId && o.kind === "acquire" && o.status === "active" && typeof o.grantState?.agentId === "string",
    );
    return typeof op?.grantState?.agentId === "string" ? op.grantState.agentId : null;
  }

  mergedContextForOwner(ownerId: string): GrantContext {
    const active = this.operations.filter((o) => o.ownerId === ownerId && o.kind === "acquire" && o.status === "active");
    return mergeGrantContexts(active.map((o) => o.grantContext));
  }

  findActiveHandleForWrite(ownerId: string, resourceId: string): ResourceOperation | null {
    const found = this.operations.find(
      (o) => o.ownerId === ownerId && o.resourceId === resourceId && o.kind === "acquire" && o.status === "active",
    );
    return found ? structuredClone(found) : null;
  }

  // --- Settings ---

  updateSettings(patch: { autoApproveMissionTools?: boolean }): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      if (typeof patch.autoApproveMissionTools === "boolean") {
        this.settings = { ...this.settings, autoApproveMissionTools: patch.autoApproveMissionTools };
        await this.persistAll({ settings: true });
      }
      return this.snapshot();
    });
  }

  // --- Resources CRUD ---

  saveResource(input: ResourceInput): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const parsed = resourceInputSchema.parse(input);
      const driver = this.registry.require(parsed.driverType);
      const ts = this.now().toISOString();
      const items: ResourceItem[] = parsed.items.map((item) => ({ ...item, id: item.id || this.id() }));
      const policy = parsed.policy ?? structuredClone(driver.defaultPolicy);

      if (parsed.id) {
        const idx = this.resources.findIndex((r) => r.id === parsed.id);
        if (idx === -1) throw new Error("资源不存在。");
        this.resources[idx] = {
          ...this.resources[idx],
          driverType: parsed.driverType,
          name: parsed.name,
          description: parsed.description,
          config: parsed.config,
          policy,
          items,
        };
      } else {
        this.resources.push({
          id: this.id(),
          driverType: parsed.driverType,
          name: parsed.name,
          description: parsed.description,
          config: parsed.config,
          policy,
          items,
          createdAt: ts,
        });
      }

      await this.persistAll({ resources: true });
      return this.snapshot();
    });
  }

  removeResource(id: string): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const existing = this.resources.find((r) => r.id === id);
      if (!existing) throw new Error("资源不存在。");
      const driver = this.registry.get(existing.driverType);
      const ts = this.now().toISOString();

      for (const op of this.operations) {
        if (op.resourceId !== id) continue;
        if (op.status === "active") {
          const item = existing.items.find((i) => i.id === op.itemId) ?? null;
          await driver?.onRelease?.({ resource: existing, item, operation: op, runtime: this.driverRuntime() }).catch(() => undefined);
          op.status = "released";
          op.releasedAt = ts;
        } else if (op.status === "pending") {
          op.status = "rejected";
          op.decidedAt = ts;
          op.note = "资源已删除";
        }
      }

      this.resources = this.resources.filter((r) => r.id !== id);
      for (const g of this.goals) {
        g.bindings = g.bindings.filter((b) => b.resourceId !== id);
      }

      await this.persistAll({ resources: true, operations: true, goals: true });
      return this.snapshot();
    });
  }

  // --- Goals CRUD & Actions ---

  private async ensureQuickGitBindingLocked(repoPath: string, targetBranch: string): Promise<DesiredBinding> {
    const resolved = await this.resolveGitTarget(repoPath, targetBranch);
    const ts = this.now().toISOString();
    let res = this.resources.find((r) => r.driverType === "git-branch" && r.config.repoPath === resolved.repoPath);
    if (!res) {
      const repoName = resolved.repoPath.replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || resolved.repoPath;
      const driver = this.registry.require("git-branch");
      res = {
        id: this.id(),
        driverType: "git-branch",
        name: `Git · ${repoName}`,
        description: "",
        config: { repoPath: resolved.repoPath },
        policy: structuredClone(driver.defaultPolicy),
        items: [],
        createdAt: ts,
      };
      this.resources.push(res);
    }
    let item = res.items.find((i) => i.config?.targetBranch === resolved.targetBranch || i.name === resolved.targetBranch);
    if (!item) {
      item = {
        id: this.id(),
        name: resolved.targetBranch,
        description: `目标基线分支 ${resolved.targetBranch}`,
        config: { targetBranch: resolved.targetBranch },
      };
      res.items.push(item);
    }
    return { resourceId: res.id, itemId: item.id, mode: "shared", lifetime: "persistent" };
  }

  private ensureQuickSessionBindingLocked(provider: string, cwd?: string): DesiredBinding {
    const ts = this.now().toISOString();
    let res = this.resources.find((r) => r.driverType === "agent-session" && r.config.provider === provider);
    if (!res) {
      const driver = this.registry.require("agent-session");
      const itemId = this.id();
      res = {
        id: this.id(),
        driverType: "agent-session",
        name: `Agent 会话 · ${provider}`,
        description: "",
        config: { provider, maxNudges: 3, stallTimeoutMinutes: 30, ...(cwd ? { cwd } : {}) },
        policy: structuredClone(driver.defaultPolicy),
        items: [{ id: itemId, name: provider, description: "", config: { provider } }],
        createdAt: ts,
      };
      this.resources.push(res);
      return { resourceId: res.id, itemId, lifetime: "transient" };
    }
    if (res.items.length === 0) {
      const itemId = this.id();
      res.items.push({ id: itemId, name: provider, description: "", config: { provider } });
    }
    return { resourceId: res.id, itemId: res.items[0].id, lifetime: "transient" };
  }

  saveGoal(input: GoalInput): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const parsed = goalInputSchema.parse(input);
      const ts = this.now().toISOString();

      if (parsed.dependencies.some((dep) => dep === parsed.id || !this.goals.some((g) => g.id === dep))) {
        throw new Error("依赖目标无效。");
      }

      const bindings: DesiredBinding[] = [...parsed.bindings];
      let resourcesChanged = false;
      if (parsed.quickGit) {
        const gitBinding = await this.ensureQuickGitBindingLocked(parsed.quickGit.repoPath, parsed.quickGit.targetBranch);
        bindings.push(gitBinding);
        resourcesChanged = true;
      }
      if (parsed.quickSession) {
        const sessionBinding = this.ensureQuickSessionBindingLocked(parsed.quickSession.provider, parsed.quickSession.cwd);
        bindings.push(sessionBinding);
        resourcesChanged = true;
      }
      const dedupedBindings = dedupeBindings(bindings);

      if (parsed.id) {
        const target = this.goals.find((g) => g.id === parsed.id);
        if (!target) throw new Error("目标不存在。");
        if (target.archivedAt) throw new Error("请先取消归档再编辑。");
        Object.assign(target, {
          title: parsed.title,
          intent: parsed.intent,
          priority: parsed.priority,
          dependencies: [...new Set(parsed.dependencies)],
          bindings: dedupedBindings,
          updatedAt: ts,
        });
      } else {
        this.goals.push({
          id: this.id(),
          title: parsed.title,
          intent: parsed.intent,
          priority: parsed.priority,
          dependencies: [...new Set(parsed.dependencies)],
          bindings: dedupedBindings,
          status: "queued",
          attempts: 0,
          blockReason: null,
          summary: null,
          checks: null,
          archivedAt: null,
          createdAt: ts,
          updatedAt: ts,
        });
      }

      assertNoGoalCycles(this.goals);
      await this.persistAll({ goals: true, resources: resourcesChanged });
      return this.snapshot();
    });
  }

  private async releaseOwnerHandlesLocked(ownerId: string, scope: "transient" | "all", rejectPending: boolean) {
    const ts = this.now().toISOString();
    let changed = false;
    for (const op of this.operations) {
      if (op.ownerId !== ownerId) continue;
      if (op.kind === "acquire" && op.status === "active") {
        if (scope === "transient" && op.lifetime === "persistent") continue;
        const res = this.resources.find((r) => r.id === op.resourceId);
        const driver = res ? this.registry.get(res.driverType) : null;
        const item = res?.items.find((i) => i.id === op.itemId) ?? null;
        if (res && driver?.onRelease) {
          await driver.onRelease({ resource: res, item, operation: op, runtime: this.driverRuntime() }).catch(() => undefined);
        }
        op.status = "released";
        op.releasedAt = ts;
        changed = true;
      } else if (rejectPending && op.status === "pending") {
        op.status = "rejected";
        op.decidedAt = ts;
        op.note = "目标已结束或归档";
        changed = true;
      }
    }
    if (changed) await this.persistAll({ operations: true });
  }

  private async blockGoalLocked(goalId: string, detail: Omit<BlockReason, "createdAt">) {
    const goal = this.goals.find((g) => g.id === goalId);
    if (!goal || goal.archivedAt || TERMINAL_GOALS.has(goal.status)) return;
    const ts = this.now().toISOString();
    goal.status = "blocked";
    goal.blockReason = { ...detail, createdAt: ts };
    goal.updatedAt = ts;
    await this.persistAll({ goals: true });

    // Release transient handles (sessions/GPUs) on non-permission block, preserving persistent handles (git worktree)!
    if (detail.kind !== "permission") {
      await this.releaseOwnerHandlesLocked(goalId, "transient", false);
    }

    this.notify({
      key: `blk:${goalId}:${detail.kind}`,
      title: `需要处理：${goal.title}`,
      body: detail.summary,
      agentId: this.activeAgentIdForOwner(goalId),
    });
  }

  signalGoal(
    goalId: string,
    input: { action: "escalate" | "submit"; kind?: BlockReason["kind"]; summary: string; checks?: string; options?: string[]; recommendation?: string },
  ): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const goal = this.goals.find((g) => g.id === goalId);
      if (!goal || goal.archivedAt || TERMINAL_GOALS.has(goal.status)) return this.snapshot();

      if (input.action === "escalate") {
        await this.blockGoalLocked(goalId, {
          kind: input.kind ?? "escalation",
          summary: input.summary,
          options: input.options ?? [],
          recommendation: input.recommendation,
        });
        return this.snapshot();
      }

      const ts = this.now().toISOString();
      goal.status = "review";
      goal.blockReason = null;
      goal.summary = input.summary;
      goal.checks = input.checks ?? null;
      goal.updatedAt = ts;
      await this.persistAll({ goals: true });
      await this.releaseOwnerHandlesLocked(goalId, "transient", false);
      this.notify({
        key: `rev:${goalId}`,
        title: `目标待确认：${goal.title}`,
        body: input.summary,
      });
      return this.snapshot();
    });
  }

  actOnGoal(
    id: string,
    action: "resume" | "relay" | "complete" | "cancel" | "archive" | "unarchive",
    feedback?: string,
    paseo?: PaseoApi,
  ): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const goal = this.goals.find((g) => g.id === id);
      if (!goal) throw new Error("目标不存在。");
      const ts = this.now().toISOString();

      if (action === "archive") {
        if (goal.archivedAt) return this.snapshot();
        if (goal.status === "active") goal.status = "canceled";
        goal.archivedAt = ts;
        goal.updatedAt = ts;
        await this.persistAll({ goals: true });
        await this.releaseOwnerHandlesLocked(id, "all", true);
        return this.snapshot();
      }

      if (action === "unarchive") {
        if (!goal.archivedAt) return this.snapshot();
        goal.archivedAt = null;
        goal.updatedAt = ts;
        await this.persistAll({ goals: true });
        return this.snapshot();
      }

      if (goal.archivedAt) throw new Error("请先取消归档再操作该目标。");

      if (action === "complete") {
        goal.status = "done";
        goal.blockReason = null;
        goal.updatedAt = ts;
        await this.persistAll({ goals: true });
        await this.releaseOwnerHandlesLocked(id, "all", true);
        return this.snapshot();
      }

      if (action === "cancel") {
        if (TERMINAL_GOALS.has(goal.status)) throw new Error("目标已处于终态。");
        goal.status = "canceled";
        goal.blockReason = null;
        goal.updatedAt = ts;
        await this.persistAll({ goals: true });
        await this.releaseOwnerHandlesLocked(id, "all", true);
        return this.snapshot();
      }

      if (action === "resume") {
        goal.status = "queued";
        goal.blockReason = null;
        goal.feedback = feedback?.trim() || undefined;
        goal.updatedAt = ts;
        await this.persistAll({ goals: true });
        await this.scheduleLocked(paseo, false);
        return this.snapshot();
      }

      // action === "relay": drop transient session handle, keep persistent worktree handle, launch fresh session in same workspace!
      goal.status = "queued";
      goal.blockReason = null;
      goal.feedback = feedback?.trim() || goal.feedback;
      goal.updatedAt = ts;
      await this.persistAll({ goals: true });
      await this.releaseOwnerHandlesLocked(id, "transient", false);
      await this.scheduleLocked(paseo, true, id);
      return this.snapshot();
    });
  }

  archiveFinishedGoals(): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const ts = this.now().toISOString();
      const ids: string[] = [];
      for (const g of this.goals) {
        if (!g.archivedAt && TERMINAL_GOALS.has(g.status)) {
          g.archivedAt = ts;
          g.updatedAt = ts;
          ids.push(g.id);
        }
      }
      if (ids.length === 0) return this.snapshot();
      await this.persistAll({ goals: true });
      for (const id of ids) {
        await this.releaseOwnerHandlesLocked(id, "all", true);
      }
      return this.snapshot();
    });
  }

  removeGoal(id: string): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const idx = this.goals.findIndex((g) => g.id === id);
      if (idx === -1) throw new Error("目标不存在。");
      await this.releaseOwnerHandlesLocked(id, "all", true);
      this.goals.splice(idx, 1);
      for (const g of this.goals) {
        if (g.dependencies.includes(id)) {
          g.dependencies = g.dependencies.filter((dep) => dep !== id);
        }
      }
      this.operations = this.operations.filter((o) => o.ownerId !== id);
      await this.persistAll({ goals: true, operations: true });
      return this.snapshot();
    });
  }

  // --- Unified Resource Operations (Acquire / Write / Decide / Release / Preview) ---

  submitOperation(
    input: {
      kind: "acquire" | "write";
      resourceId: string;
      itemId: string | null;
      ownerId: string;
      ownerLabel: string;
      ownerAgentId: string | null;
      mode?: AccessMode;
      lifetime?: Lifetime;
      reason: string;
      sourceHandleId?: string | null;
      writePayload?: Record<string, unknown>;
    },
    paseo?: PaseoApi,
  ): Promise<{ snapshot: MissionSnapshot; operation: ResourceOperation }> {
    return this.serialize(async () => {
      this.assertReady();
      const res = this.resources.find((r) => r.id === input.resourceId);
      if (!res) throw new Error("资源不存在。");
      const driver = this.registry.require(res.driverType);
      const ts = this.now().toISOString();

      if (input.kind === "acquire") {
        const mode: AccessMode = input.mode ?? res.policy.defaultMode;
        const lifetime: Lifetime = input.lifetime ?? res.policy.defaultLifetime;
        const op: ResourceOperation = {
          id: this.id(),
          kind: "acquire",
          resourceId: res.id,
          itemId: input.itemId,
          ownerId: input.ownerId,
          ownerLabel: input.ownerLabel || input.ownerId,
          ownerAgentId: input.ownerAgentId,
          reason: input.reason.trim() || "申请使用资源",
          status: "pending",
          mode,
          lifetime,
          createdAt: ts,
        };
        this.operations.push(op);

        // If approval is auto and an item is free under RWLock, approve & hydrate immediately!
        if (res.policy.approval[mode] === "auto") {
          const free = availableItemsForMode(res, mode, this.operations);
          const picked = op.itemId ? free.find((i) => i.id === op.itemId) : free[0];
          if (picked) {
            await this.activateAcquireLocked(op, res, picked, "auto", false, paseo);
          }
        }

        await this.persistAll({ operations: true });
        if (op.status === "pending" && res.policy.approval[mode] === "manual") {
          this.notify({
            key: `acq:${op.id}`,
            title: `资源申请待批：${res.name}`,
            body: `${op.ownerLabel}：${op.reason}`,
            agentId: op.ownerAgentId,
          });
        }
        return { snapshot: this.snapshot(), operation: structuredClone(op) };
      }

      // kind === "write" (soft enforcement: sourceHandleId is optional!)
      if (res.policy.approval.write === "disabled") {
        throw new Error(`资源「${res.name}」未启用 write 写操作。`);
      }
      const sourceHandle = input.sourceHandleId
        ? this.operations.find((o) => o.id === input.sourceHandleId) ?? null
        : this.operations.find((o) => o.ownerId === input.ownerId && o.resourceId === res.id && o.kind === "acquire" && o.status === "active") ?? null;

      const resolvedItemId = input.itemId ?? sourceHandle?.itemId ?? res.items[0]?.id ?? null;
      const op: ResourceOperation = {
        id: this.id(),
        kind: "write",
        resourceId: res.id,
        itemId: resolvedItemId,
        ownerId: input.ownerId,
        ownerLabel: input.ownerLabel || input.ownerId,
        ownerAgentId: input.ownerAgentId,
        reason: input.reason.trim() || (typeof input.writePayload?.summary === "string" ? input.writePayload.summary : "提交写入准入"),
        status: "pending",
        sourceHandleId: sourceHandle?.id ?? null,
        writePayload: input.writePayload ?? {},
        createdAt: ts,
      };
      this.operations.push(op);

      const ownerGoal = this.goals.find((g) => g.id === input.ownerId);
      if (ownerGoal && !TERMINAL_GOALS.has(ownerGoal.status)) {
        ownerGoal.summary = typeof input.writePayload?.summary === "string" ? input.writePayload.summary : op.reason;
        ownerGoal.checks = typeof input.writePayload?.checks === "string" ? input.writePayload.checks : ownerGoal.checks;
        ownerGoal.blockReason = null;
        ownerGoal.updatedAt = ts;
      }

      if (res.policy.approval.write === "auto") {
        const item = res.items.find((i) => i.id === op.itemId) ?? null;
        const result = await driver.applyWrite?.({
          resource: res,
          item,
          operation: op,
          sourceHandle,
          payload: op.writePayload ?? {},
          runtime: this.driverRuntime(),
        });
        op.status = "applied";
        op.decidedBy = "auto";
        op.decidedAt = ts;
        op.writeResult = result ?? {};
        if (ownerGoal && !TERMINAL_GOALS.has(ownerGoal.status)) {
          ownerGoal.status = "done";
          await this.releaseOwnerHandlesLocked(ownerGoal.id, "all", true);
        }
      } else {
        // Manual write approval -> Goal enters `review` & frees transient handles while keeping persistent worktree!
        if (ownerGoal && !TERMINAL_GOALS.has(ownerGoal.status)) {
          ownerGoal.status = "review";
          await this.releaseOwnerHandlesLocked(ownerGoal.id, "transient", false);
        }
        this.notify({
          key: `wrt:${op.id}`,
          title: `写入待准入：${res.name}`,
          body: `${op.ownerLabel}：${op.reason}`,
          agentId: op.ownerAgentId,
        });
      }

      await this.persistAll({ operations: true, goals: Boolean(ownerGoal) });
      return { snapshot: this.snapshot(), operation: structuredClone(op) };
    });
  }

  previewWriteOperation(opId: string): Promise<WritePreview> {
    return this.serialize(async () => {
      this.assertReady();
      const op = this.operations.find((o) => o.id === opId);
      if (!op || op.kind !== "write") throw new Error("写操作记录不存在。");
      const res = this.resources.find((r) => r.id === op.resourceId);
      if (!res) throw new Error("目标资源已不存在。");
      const driver = this.registry.require(res.driverType);
      const item = res.items.find((i) => i.id === op.itemId) ?? null;
      const sourceHandle = op.sourceHandleId ? this.operations.find((o) => o.id === op.sourceHandleId) ?? null : null;
      if (!driver.previewWrite) {
        return {
          opId: op.id,
          driverType: res.driverType,
          summary: op.reason || `向 ${res.name} 写入`,
          details: op.writePayload ?? {},
          warnings: [],
          canApply: true,
        };
      }
      return driver.previewWrite({
        resource: res,
        item,
        operation: op,
        sourceHandle,
        payload: op.writePayload ?? {},
        runtime: this.driverRuntime(),
      });
    });
  }

  decideOperation(
    input: {
      opId: string;
      decision: "approve" | "reject";
      decidedBy: "auto" | "agent" | "human";
      itemId?: string;
      payloadPatch?: Record<string, unknown>;
      note?: string;
    },
    paseo?: PaseoApi,
  ): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const op = this.operations.find((o) => o.id === input.opId);
      if (!op) throw new Error("操作记录不存在。");
      if (op.status !== "pending") throw new Error("该操作已处理。");
      const res = this.resources.find((r) => r.id === op.resourceId);
      if (!res) throw new Error("目标资源已不存在。");
      const driver = this.registry.require(res.driverType);
      const ts = this.now().toISOString();

      if (input.decision === "approve") {
        if (op.kind === "acquire") {
          // Soft enforcement: manual approval picks requested item (or first available, or first item) without hard lock refusal!
          const mode = op.mode ?? res.policy.defaultMode;
          const free = availableItemsForMode(res, mode, this.operations);
          const desiredId = input.itemId ?? op.itemId;
          const picked = desiredId
            ? res.items.find((i) => i.id === desiredId)
            : free[0] ?? res.items[0];
          if (!picked) throw new Error(`资源「${res.name}」没有任何条目可分配。`);

          op.note = input.note?.trim() || undefined;
          await this.activateAcquireLocked(op, res, picked, input.decidedBy, false, paseo);
          await this.persistAll({ operations: true });

          const liveAgent = op.ownerAgentId ?? this.activeAgentIdForOwner(op.ownerId);
          if (liveAgent && res.driverType !== "agent-session") {
            const envNote = picked.env ? ` Env: ${JSON.stringify(picked.env)}` : "";
            await this.adapter
              .sendPrompt(
                liveAgent,
                `资源申请已批准：[${res.name}] ${picked.name}（opId: ${op.id}，模式：${mode}）${envNote}。用完可调用 resource_release 归还。`,
                paseo,
              )
              .catch(() => undefined);
          }
          return this.snapshot();
        }

        // Approve `write` operation -> execute driver.applyWrite!
        const mergedPayload = { ...(op.writePayload ?? {}), ...(input.payloadPatch ?? {}) };
        const item = res.items.find((i) => i.id === (input.itemId ?? op.itemId)) ?? null;
        const sourceHandle = op.sourceHandleId ? this.operations.find((o) => o.id === op.sourceHandleId) ?? null : null;
        const result = await driver.applyWrite?.({
          resource: res,
          item,
          operation: op,
          sourceHandle,
          payload: mergedPayload,
          runtime: this.driverRuntime(),
        });

        op.writePayload = mergedPayload;
        op.writeResult = result ?? {};
        op.status = "applied";
        op.decidedBy = input.decidedBy;
        op.decidedAt = ts;
        op.note = input.note?.trim() || undefined;

        const ownerGoal = this.goals.find((g) => g.id === op.ownerId);
        if (ownerGoal && !TERMINAL_GOALS.has(ownerGoal.status) && mergedPayload.completeGoal !== false) {
          ownerGoal.status = "done";
          ownerGoal.blockReason = null;
          ownerGoal.updatedAt = ts;
          await this.releaseOwnerHandlesLocked(ownerGoal.id, "all", true);
        }

        await this.persistAll({ operations: true, goals: Boolean(ownerGoal) });
        return this.snapshot();
      }

      // Rejected
      op.status = "rejected";
      op.decidedBy = input.decidedBy;
      op.decidedAt = ts;
      op.note = input.note?.trim() || "未获批准";

      const ownerGoal = this.goals.find((g) => g.id === op.ownerId);
      if (ownerGoal && (ownerGoal.status === "queued" || ownerGoal.status === "review")) {
        await this.blockGoalLocked(ownerGoal.id, {
          kind: "escalation",
          summary: `${op.kind === "write" ? "写入准入" : "资源申请"}「${res.name}」被拒绝：${op.note}`,
          options: ["调整并重新执行", "取消目标"],
        });
      } else {
        const liveAgent = op.ownerAgentId ?? this.activeAgentIdForOwner(op.ownerId);
        if (liveAgent) {
          await this.adapter
            .sendPrompt(liveAgent, `${op.kind === "write" ? "写入准入" : "资源申请"}（${res.name}）被拒绝：${op.note}。`, paseo)
            .catch(() => undefined);
        }
      }

      await this.persistAll({ operations: true });
      return this.snapshot();
    });
  }

  /** Soft enforcement: idempotent release of any active acquire handle without strict owner restriction. */
  releaseOperation(opId: string, note?: string): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const op = this.operations.find((o) => o.id === opId);
      if (!op || op.status !== "active") return this.snapshot();
      const res = this.resources.find((r) => r.id === op.resourceId);
      const driver = res ? this.registry.get(res.driverType) : null;
      const item = res?.items.find((i) => i.id === op.itemId) ?? null;
      if (res && driver?.onRelease) {
        await driver.onRelease({ resource: res, item, operation: op, runtime: this.driverRuntime() }).catch(() => undefined);
      }
      op.status = "released";
      op.releasedAt = this.now().toISOString();
      if (note?.trim()) op.note = note.trim();
      await this.persistAll({ operations: true });
      return this.snapshot();
    });
  }

  handleDriverAction(opId: string, action: string, payload?: Record<string, unknown>, paseo?: PaseoApi): Promise<MissionSnapshot> {
    return this.serialize(async () => {
      this.assertReady();
      const op = this.operations.find((o) => o.id === opId);
      if (!op || op.status !== "active") throw new Error("活跃句柄不存在。");
      const res = this.resources.find((r) => r.id === op.resourceId);
      if (!res) throw new Error("资源不存在。");
      const driver = this.registry.require(res.driverType);
      if (!driver.onHandleAction) throw new Error(`资源类型「${driver.label}」不支持此操作。`);
      const item = res.items.find((i) => i.id === op.itemId) ?? null;
      await driver.onHandleAction({ resource: res, item, operation: op, action, payload, runtime: this.driverRuntime(), paseo });
      return this.snapshot();
    });
  }

  // --- Agent Lifecycle Events & Periodic Tick ---

  handleAgentEvent(event: AgentLifecycleEvent, paseo?: PaseoApi): Promise<void> {
    return this.serialize(async () => {
      if (!this.ready || this.stopped) return;
      const matching = this.operations.filter(
        (o) => o.kind === "acquire" && o.status === "active" && o.grantState?.agentId === event.agentId,
      );
      for (const op of matching) {
        const res = this.resources.find((r) => r.id === op.resourceId);
        const driver = res ? this.registry.get(res.driverType) : null;
        if (res && driver?.onAgentEvent) {
          await driver.onAgentEvent(event, { resource: res, operation: op, runtime: this.driverRuntime(), paseo });
        }
      }
    });
  }

  tick(paseo?: PaseoApi): Promise<void> {
    return this.serialize(async () => {
      if (!this.ready || this.stopped) return;
      // 1. Let each driver tick its active handles (e.g. agent-session watchdog & permission check)
      const byDriver = new Map<string, { resource: Resource; operation: ResourceOperation }[]>();
      for (const op of [...this.operations]) {
        if (op.kind !== "acquire" || op.status !== "active") continue;
        const res = this.resources.find((r) => r.id === op.resourceId);
        if (!res) continue;
        const list = byDriver.get(res.driverType) ?? [];
        list.push({ resource: res, operation: op });
        byDriver.set(res.driverType, list);
      }
      for (const [driverType, handles] of byDriver) {
        const driver = this.registry.get(driverType);
        if (driver?.onTick) {
          await driver.onTick(handles, this.driverRuntime(), paseo);
        }
      }

      // 2. Schedule eligible queued goals through the Resource Acquire + GrantContext Pipeline
      await this.scheduleLocked(paseo, false);
    });
  }

  // --- Internal Activation & Pipeline Scheduling ---

  private requiredBindingsFor(goal: Goal): DesiredBinding[] {
    const validIds = new Set(this.resources.map((r) => r.id));
    const defaults: DesiredBinding[] = this.resources
      .filter((r) => r.policy.defaultAcquire)
      .map((r) => ({ resourceId: r.id, itemId: null, mode: r.policy.defaultMode, lifetime: r.policy.defaultLifetime }));
    const explicit = goal.bindings.filter((b) => validIds.has(b.resourceId));
    return dedupeBindings([...defaults, ...explicit]);
  }

  private findOpForBinding(
    ownerId: string,
    binding: DesiredBinding,
    status: "active" | "pending",
  ): ResourceOperation | undefined {
    return this.operations.find(
      (o) =>
        o.kind === "acquire" &&
        o.status === status &&
        o.ownerId === ownerId &&
        o.resourceId === binding.resourceId &&
        (binding.itemId === null || o.itemId === binding.itemId),
    );
  }

  private async activateAcquireLocked(
    op: ResourceOperation,
    res: Resource,
    item: ResourceItem,
    decidedBy: "auto" | "agent" | "human",
    relay: boolean,
    paseo?: PaseoApi,
  ) {
    const driver = this.registry.require(res.driverType);
    const ts = this.now().toISOString();
    op.itemId = item.id;
    op.decidedBy = decidedBy;
    op.decidedAt = ts;
    op.status = "active";

    // Skip immediate driver.onAcquire for consumers (`acquireOrder >= 90`) when owned by a queued Goal
    // so they hydrate LAST in `hydrateGoalLocked` with the merged GrantContext from earlier handles!
    const ownerGoal = this.goals.find((g) => g.id === op.ownerId) ?? null;
    if (ownerGoal && ownerGoal.status === "queued" && (driver.acquireOrder ?? 50) >= 90) {
      return;
    }

    if (driver.onAcquire && !op.grantState && !op.grantContext) {
      const upstreamContext = this.mergedContextForOwner(op.ownerId);
      const previousHandle =
        [...this.operations]
          .reverse()
          .find((o) => o.id !== op.id && o.ownerId === op.ownerId && o.resourceId === res.id && o.kind === "acquire" && o.grantState) ??
        null;
      const result = await driver.onAcquire({
        resource: res,
        item,
        operation: op,
        goal: ownerGoal,
        upstreamContext,
        previousHandle,
        relay,
        runtime: this.driverRuntime(),
        paseo,
      });
      op.grantState = result.grantState ?? {};
      if (result.context) op.grantContext = result.context;
      if (typeof result.grantState?.agentId === "string") {
        op.ownerAgentId = result.grantState.agentId;
      }
    }
  }

  private async scheduleLocked(paseo: PaseoApi | undefined, relay: boolean, onlyGoalId?: string) {
    const ts = this.now().toISOString();
    const resMap = new Map(this.resources.map((r) => [r.id, r]));
    let opsChanged = false;
    const notifications: NotificationEvent[] = [];

    const eligible = this.goals
      .filter((g) => !g.archivedAt && g.status === "queued" && (!onlyGoalId || g.id === onlyGoalId))
      .filter((g) => g.dependencies.every((depId) => this.goals.find((x) => x.id === depId)?.status === "done"))
      .sort((a, b) => a.priority - b.priority || a.createdAt.localeCompare(b.createdAt));

    // 1. Ensure acquire operations exist for every required binding of eligible goals
    for (const goal of eligible) {
      for (const b of this.requiredBindingsFor(goal)) {
        if (this.findOpForBinding(goal.id, b, "active") || this.findOpForBinding(goal.id, b, "pending")) continue;
        const res = resMap.get(b.resourceId);
        if (!res) continue;
        const mode = b.mode ?? res.policy.defaultMode;
        const lifetime = b.lifetime ?? res.policy.defaultLifetime;
        const op: ResourceOperation = {
          id: this.id(),
          kind: "acquire",
          resourceId: res.id,
          itemId: b.itemId,
          ownerId: goal.id,
          ownerLabel: goal.title,
          ownerAgentId: this.activeAgentIdForOwner(goal.id),
          reason: goal.attempts > 0 ? "恢复推进申请资源" : "启动目标申请资源",
          status: "pending",
          mode,
          lifetime,
          createdAt: ts,
        };
        this.operations.push(op);
        opsChanged = true;
        if (res.policy.approval[mode] === "manual") {
          notifications.push({
            key: `acq:${op.id}`,
            title: `资源申请待批：${res.name}`,
            body: `目标「${goal.title}」申请资源`,
          });
        }
      }
    }

    // 2. Process auto-approval acquires (All-or-Nothing per goal; never grab auto while manual is pending!)
    for (const goal of eligible) {
      const pendingAcqs = this.operations.filter((o) => o.ownerId === goal.id && o.kind === "acquire" && o.status === "pending");
      if (pendingAcqs.length === 0) continue;
      const waitingManual = pendingAcqs.some((o) => {
        const res = resMap.get(o.resourceId);
        if (!res) return true;
        const mode = o.mode ?? res.policy.defaultMode;
        return res.policy.approval[mode] !== "auto";
      });
      if (waitingManual) continue;

      const simOps = [...this.operations];
      const chosen: { op: ResourceOperation; res: Resource; item: ResourceItem }[] = [];
      let allFree = true;
      for (const op of pendingAcqs) {
        const res = resMap.get(op.resourceId)!;
        const mode = op.mode ?? res.policy.defaultMode;
        const free = availableItemsForMode(res, mode, simOps);
        const picked = op.itemId ? free.find((i) => i.id === op.itemId) : free[0];
        if (!picked) {
          allFree = false;
          break;
        }
        chosen.push({ op, res, item: picked });
        simOps.push({ ...op, status: "active", itemId: picked.id });
      }
      if (!allFree) continue;

      for (const { op, res, item } of chosen) {
        op.itemId = item.id;
        op.status = "active";
        op.decidedBy = "auto";
        op.decidedAt = ts;
        op.note = "自动批准";
      }
      opsChanged = true;
    }

    if (opsChanged) {
      await this.persistAll({ operations: true });
      for (const ev of notifications) this.notify(ev);
    }

    // 3. Hydrate ready goals in acquireOrder pipeline (git-branch -> generic -> agent-session)!
    for (const goal of eligible) {
      const required = this.requiredBindingsFor(goal);
      if (!required.every((b) => Boolean(this.findOpForBinding(goal.id, b, "active")))) continue;

      const activeHandles = this.operations
        .filter((o) => o.ownerId === goal.id && o.kind === "acquire" && o.status === "active")
        .sort((a, b) => {
          const da = this.registry.get(resMap.get(a.resourceId)?.driverType ?? "")?.acquireOrder ?? 50;
          const db = this.registry.get(resMap.get(b.resourceId)?.driverType ?? "")?.acquireOrder ?? 50;
          return da - db;
        });

      try {
        let context: GrantContext = {};
        for (const op of activeHandles) {
          const res = resMap.get(op.resourceId);
          if (!res) continue;
          const driver = this.registry.require(res.driverType);
          const item = res.items.find((i) => i.id === op.itemId);
          if (!item) continue;

          if (!op.grantState && !op.grantContext && driver.onAcquire) {
            const previousHandle =
              [...this.operations]
                .reverse()
                .find((o) => o.id !== op.id && o.ownerId === goal.id && o.resourceId === res.id && o.kind === "acquire" && o.grantState) ??
              null;
            const out = await driver.onAcquire({
              resource: res,
              item,
              operation: op,
              goal,
              upstreamContext: context,
              previousHandle,
              relay,
              runtime: this.driverRuntime(),
              paseo,
            });
            op.grantState = out.grantState ?? {};
            if (out.context) op.grantContext = out.context;
            if (typeof out.grantState?.agentId === "string") {
              op.ownerAgentId = out.grantState.agentId;
            }
          }
          context = mergeGrantContexts([context, op.grantContext]);
        }

        goal.status = "active";
        goal.attempts += 1;
        goal.feedback = undefined;
        goal.updatedAt = this.now().toISOString();
        await this.persistAll({ goals: true, operations: true });
      } catch (err) {
        await this.blockGoalLocked(goal.id, {
          kind: "guardrail",
          summary: `资源签出或启动失败：${err instanceof Error ? err.message : String(err)}`,
          options: ["重试", "取消目标"],
        });
      }
    }
  }
}
