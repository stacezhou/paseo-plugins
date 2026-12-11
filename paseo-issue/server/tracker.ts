import { createHash, randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import {
  formatGoalComboboxLabel,
  isBindingForHost,
  parseAgentGoalBinding,
  parseAgentPendingBindingIntent,
  parseObservedComputations,
  type SyncedComputationObservation,
} from "../shared/binding-metadata.ts";
import { getComputationStatusLabel, isComputationHealthy } from "../shared/computation.ts";
import { computationRegistrationSchema, goalSchema } from "../shared/contracts.ts";
import { hasOpenHumanAttention } from "../shared/interruption.ts";
import { hasActiveBackgroundWork, hasHealthyNativeHeartbeat } from "../shared/native-heartbeat.ts";
import type {
  BackgroundWorkItem,
  BoundSession,
  BoundSessionRole,
  CommentAttentionKind,
  ComputationRegistration,
  ComputationTask,
  Goal,
  GoalActivityEntry,
  GoalActivityEvent,
  GoalCommentEntry,
  GoalInput,
  GoalPatch,
  GoalStatus,
  GoalTimelineEntry,
  GoalTimelineListOutput,
  HostInfo,
  KeyResult,
  KeyResultInput,
  LiveSession,
  NativeHeartbeat,
  OpenAttentionSummary,
  RemoteObservedComputation,
  TimelineActor,
  TrackerSnapshot,
} from "../shared/contracts.ts";
import { goalPatchSchema, keyResultSchema, keyResultsInputSchema } from "../shared/contracts.ts";
import { deadlineEndMs, isValidDeadline } from "../shared/deadline.ts";
import { diffLabels, normalizeLabels } from "../shared/labels.ts";
import { ISSUE_PRIORITIES } from "../shared/priority.ts";
import {
  boundSessionKey,
  evaluateGoalRadar,
  formatDuration,
  getChildren,
  getDescendants,
  getEffectiveBoundSessions,
  isLiveSessionError,
  makeSessionKey,
  resolveSessionDisplayTitle,
  toDateOnlyString,
  wouldCreateDepCycle,
  wouldCreateParentCycle,
} from "../shared/health.ts";
import type { DiscoveredAgent, FleetBridge, PaseoApi } from "./fleet.ts";
import { parseIssueNumber, type GoalStore } from "./store.ts";
import { observeComputation } from "./computation-monitor.ts";

export interface GoalNotifier {
  send(input: {
    title: string;
    body: string;
    key?: string;
    open?: { type: "agent"; agentId: string } | { type: "screen"; screenId: string; params?: Record<string, string> };
  }): Promise<unknown>;
}

export interface TrackerOptions {
  store: GoalStore;
  fleet?: FleetBridge;
  notifier?: GoalNotifier;
  now?: () => Date;
  autoResumeCooldownMs?: number;
  computationGraceMs?: number;
  subagentParentGraceMs?: number;
  hostOfflineGraceMs?: number;
}

const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_SUBAGENT_PARENT_GRACE_MS = 30_000;
const DEFAULT_HOST_OFFLINE_GRACE_MS = 30_000;

function upgradeLegacyDeadline(raw: string | null): string | null {
  if (!raw || isValidDeadline(raw.trim())) return raw;
  const ms = deadlineEndMs(raw);
  return ms === null ? raw : new Date(ms).toISOString();
}

function normalizeDependencies(goals: readonly Goal[], targetId: string, deps: readonly string[]): string[] {
  const validIds = new Set(goals.map((g) => g.id));
  const out: string[] = [];
  for (const raw of deps) {
    const depId = raw.trim();
    if (!depId || depId === targetId || !validIds.has(depId) || out.includes(depId)) continue;
    if (wouldCreateDepCycle(goals, targetId, depId)) continue;
    out.push(depId);
  }
  return out;
}

function normalizeKeyResults(input: readonly KeyResultInput[], previous: readonly KeyResult[], nowIso: string): KeyResult[] {
  const parsed = keyResultsInputSchema.parse(input);
  const existing = new Map(previous.map((result) => [result.id, result]));
  return parsed.map((result) => {
    const id = result.id ?? `kr-${randomUUID()}`;
    const old = existing.get(id);
    const next = keyResultSchema.parse({ ...old, ...result, id });
    const completed = next.kind === "metric"
      ? next.comparison === "gte" ? next.currentValue >= next.targetValue : next.currentValue <= next.targetValue
      : old?.kind === "metric" ? result.completed ?? false : next.completed;
    // A metric measurement cannot serve as verification of a boolean outcome (or vice versa).
    const sameCompletionKind = old?.kind === next.kind;
    return {
      ...next,
      completed,
      completedAt: completed ? (sameCompletionKind && old?.completed ? old.completedAt ?? nowIso : nowIso) : null,
    };
  });
}

export function formatKeyResults(goal: Pick<Goal, "keyResults">): string[] {
  return goal.keyResults.map((result) => {
    const metric = result.kind === "metric"
      ? ` ${result.currentValue}${result.unit} / target ${result.comparison === "gte" ? ">=" : "<="} ${result.targetValue}${result.unit}`
      : " (verified outcome)";
    return `- [${result.completed ? "x" : " "}] KR ${result.title} (id: ${result.id})${metric}${result.dueAt ? ` due:${result.dueAt}` : ""}`;
  });
}

const HUMAN_ACTOR: TimelineActor = { kind: "human", label: "我" };
const SYSTEM_ACTOR: TimelineActor = { kind: "system", label: "系统" };

function defaultActorForOrigin(origin?: Goal["origin"]): TimelineActor {
  if (origin?.kind === "agent_tool") return { kind: "agent", label: "Agent" };
  if (origin?.kind === "handoff") return SYSTEM_ACTOR;
  return HUMAN_ACTOR;
}

function summarizeCommentSnippet(body: string): string {
  const firstLine = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  const compact = firstLine.replace(/\s+/g, " ");
  return compact.length > 120 ? `${compact.slice(0, 119)}…` : compact;
}

function describeKeyResultChanges(prev: readonly KeyResult[], next: readonly KeyResult[]): string | null {
  const prevById = new Map(prev.map((kr) => [kr.id, kr]));
  const nextById = new Map(next.map((kr) => [kr.id, kr]));
  const parts: string[] = [];

  for (const kr of next) {
    const old = prevById.get(kr.id);
    if (!old) {
      parts.push(`新增 KR「${kr.title}」`);
    } else if (!old.completed && kr.completed) {
      parts.push(`达成 KR「${kr.title}」`);
    } else if (old.completed && !kr.completed) {
      parts.push(`重开 KR「${kr.title}」`);
    } else if (
      old.title !== kr.title ||
      old.currentValue !== kr.currentValue ||
      old.targetValue !== kr.targetValue ||
      old.comparison !== kr.comparison ||
      old.unit !== kr.unit ||
      old.dueAt !== kr.dueAt ||
      old.kind !== kr.kind
    ) {
      parts.push(
        kr.kind === "metric"
          ? `更新 KR「${kr.title}」为 ${kr.currentValue}${kr.unit}`
          : `更新 KR「${kr.title}」`,
      );
    }
  }
  for (const kr of prev) {
    if (!nextById.has(kr.id)) parts.push(`移除 KR「${kr.title}」`);
  }
  return parts.length > 0 ? parts.slice(0, 3).join("；") + (parts.length > 3 ? ` 等 ${parts.length} 项` : "") : null;
}

export class GoalTrackerEngine {
  private readonly store: GoalStore;
  private readonly fleet: FleetBridge | null;
  private readonly notifier: GoalNotifier | null;
  private readonly now: () => Date;
  private readonly autoResumeCooldownMs: number;
  private readonly computationGraceMs: number;
  private readonly subagentParentGraceMs: number;
  private readonly hostOfflineGraceMs: number;

  private goals: Goal[] = [];
  private remoteComputations: RemoteObservedComputation[] = [];
  private nextIssueNumber = 1;
  private selfHost: { serverId: string; label: string } = { serverId: "local", label: "本机" };
  private hosts: HostInfo[] = [{ serverId: "local", label: "本机", self: true, status: "online" }];
  private liveSessions = new Map<string, LiveSession>();
  private activeTurnStarts = new Map<string, number>(); // SessionKey -> epoch ms
  private subagentIdleAnchors = new Map<string, {
    goalId: string;
    parentKey: string;
    subagentKey: string;
    subagentTitle: string;
    failed: boolean;
    summary: string;
    atMs: number;
  }>();
  private hostOfflineSince = new Map<string, number>();
  private notifiedOfflineEpisodes = new Set<string>();
  private lastError: string | null = null;
  private listeners = new Set<(snapshot: TrackerSnapshot) => void>();
  private writeQueue: Promise<void> = Promise.resolve();
  private disposed = false;
  private computationPoll: Promise<void> | null = null;
  private consumedPendingBinds = new Set<string>();

  constructor(options: TrackerOptions) {
    this.store = options.store;
    this.fleet = options.fleet ?? null;
    this.notifier = options.notifier ?? null;
    this.now = options.now ?? (() => new Date());
    this.autoResumeCooldownMs = options.autoResumeCooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.computationGraceMs = options.computationGraceMs ?? 60_000;
    this.subagentParentGraceMs = options.subagentParentGraceMs ?? DEFAULT_SUBAGENT_PARENT_GRACE_MS;
    this.hostOfflineGraceMs = options.hostOfflineGraceMs ?? DEFAULT_HOST_OFFLINE_GRACE_MS;
  }

  hasGoal(idOrIdentifier: string): boolean {
    return Boolean(this.resolveGoal(idOrIdentifier));
  }

  private allocateIdentifier(): string {
    return `G-${this.nextIssueNumber++}`;
  }

  private syncAgentMetadataForSession(serverId: string, agentId: string): void {
    const remaining = this.findGoalsForSession(serverId, agentId);
    if (remaining.length === 0) {
      void this.fleet?.setAgentGoalMetadata(serverId, agentId, null);
      return;
    }
    const primary = remaining[0];
    void this.fleet?.setAgentGoalMetadata(
      serverId,
      agentId,
      primary.id,
      formatGoalComboboxLabel(primary),
    );
  }

  private resolveGoal(idOrIdentifier: string): Goal | undefined {
    const raw = idOrIdentifier.trim();
    if (!raw) return undefined;
    const byId = this.goals.find((g) => g.id === raw);
    if (byId) return byId;
    const upper = raw.toUpperCase();
    return this.goals.find((g) => g.identifier && g.identifier.toUpperCase() === upper);
  }

  private goalLabelById(id: string | null): string | null {
    if (!id) return null;
    const found = this.goals.find((g) => g.id === id);
    if (!found) return id;
    return found.identifier ? `${found.identifier} ${found.title}` : found.title;
  }

  private makeActivity(
    goalId: string,
    event: GoalActivityEvent,
    actor: TimelineActor,
    createdAt: string,
  ): GoalActivityEntry {
    return {
      id: `act-${randomUUID().slice(0, 12)}`,
      goalId,
      kind: "activity",
      createdAt,
      actor,
      event,
    };
  }

  private async appendTimelineEntries(goal: Goal, entries: readonly GoalTimelineEntry[]): Promise<void> {
    if (entries.length === 0) return;
    await this.store.appendTimeline?.(goal.id, entries);
    const latest = entries[entries.length - 1];
    goal.lastActivityAt = latest.createdAt;
  }

  private syncOpenAttentions(target: Goal, entries: readonly GoalTimelineEntry[]): void {
    const next: OpenAttentionSummary[] = [];
    for (const entry of entries) {
      if (entry.kind === "comment" && entry.attention?.status === "open") {
        next.push({
          commentId: entry.id,
          kind: entry.attention.kind,
          author: entry.author,
          snippet: summarizeCommentSnippet(entry.body),
          createdAt: entry.createdAt,
        });
      }
    }
    target.openAttentions = next;
  }

  private markAttentionEntries(
    entries: GoalTimelineEntry[],
    predicate: (entry: GoalCommentEntry) => boolean,
    nextStatus: "resolved" | "dismissed",
    resolution: string,
    nowIso: string,
    resolvedByCommentId?: string,
  ): GoalCommentEntry[] {
    const touched: GoalCommentEntry[] = [];
    for (const entry of entries) {
      if (entry.kind === "comment" && entry.attention?.status === "open" && predicate(entry)) {
        entry.attention = {
          ...entry.attention,
          status: nextStatus,
          resolution,
          resolvedAt: nowIso,
          ...(resolvedByCommentId ? { resolvedByCommentId } : {}),
        };
        touched.push(entry);
      }
    }
    return touched;
  }

  private async syncDoneReviewAttentions(
    target: Goal,
    prevStatus: GoalStatus,
    nowIso: string,
    entriesToAppend: GoalTimelineEntry[],
  ): Promise<void> {
    if (target.status === "done" && prevStatus !== "done" && target.openAttentions.some((a) => a.kind === "review")) {
      if (this.store.readTimeline && this.store.writeTimeline) {
        const existing = await this.store.readTimeline(target.id);
        this.markAttentionEntries(existing, (entry) => entry.attention?.kind === "review", "resolved", "已验收通过 ✓", nowIso);
        const merged = [...existing, ...entriesToAppend];
        await this.store.writeTimeline(target.id, merged);
        if (merged.length > 0) target.lastActivityAt = merged[merged.length - 1].createdAt;
        this.syncOpenAttentions(target, merged);
        return;
      }
      target.openAttentions = target.openAttentions.filter((a) => a.kind !== "review");
    }
    await this.appendTimelineEntries(target, entriesToAppend);
  }

  async initialize(): Promise<void> {
    const loaded = await this.store.read();
    const persistedNext = (await this.store.readNextIssueNumber?.()) ?? 1;
    let maxNum = Math.max(0, persistedNext - 1);
    for (const g of loaded) {
      const n = parseIssueNumber(g.identifier);
      if (n > maxNum) maxNum = n;
    }
    this.nextIssueNumber = maxNum + 1;

    let backfilled = false;
    this.goals = loaded.map((goal) => {
      const parsed = goalSchema.parse({
        ...goal,
        labels: normalizeLabels(goal.labels),
        dueAt: upgradeLegacyDeadline(goal.dueAt),
        keyResults: (goal.keyResults ?? []).map((result) => ({
          ...result,
          dueAt: upgradeLegacyDeadline(result.dueAt),
        })),
      });
      if (!parsed.identifier) {
        parsed.identifier = this.allocateIdentifier();
        backfilled = true;
      }
      return parsed;
    });
    if (backfilled) {
      await this.store.write(this.goals, this.nextIssueNumber);
    }
    this.remoteComputations = (await this.store.readRemoteComputations?.()) ?? [];
    this.emit();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.computationPoll?.catch(() => undefined);
    await this.writeQueue.catch(() => undefined);
    this.fleet?.dispose();
    this.listeners.clear();
  }

  getSelfHostId(): string {
    return this.fleet?.getSelfHost().serverId ?? this.selfHost.serverId;
  }

  getSelfHostLabel(): string {
    return this.fleet?.getSelfHost().label ?? this.selfHost.label;
  }

  async ensureSelfHost(paseo?: PaseoApi): Promise<string> {
    if (this.fleet && this.getSelfHostId() === "local") {
      const hosts = await this.fleet.refreshHostDirectory(paseo);
      this.selfHost = this.fleet.getSelfHost();
      this.hosts = hosts;
    }
    return this.getSelfHostId();
  }

  snapshot(): TrackerSnapshot {
    const liveObj: Record<string, LiveSession> = {};
    for (const [key, item] of this.liveSessions.entries()) {
      liveObj[key] = {
        ...structuredClone(item),
        computationActive: item.hostOnline && item.status !== "closed" && item.status !== "error" && item.attentionReason !== "permission" && !item.pendingPermissionId &&
          this.goals.some((goal) => goal.tasks.some((task) => makeSessionKey(task.serverId, task.agentId) === key && this.computationIsBound(goal, task) && this.computationIsHealthy(task))),
      };
    }
    return {
      selfHostId: this.getSelfHostId(),
      selfHostLabel: this.getSelfHostLabel(),
      hosts: this.hosts.map((h) => ({ ...h })),
      goals: structuredClone(this.goals),
      liveSessions: liveObj,
      error: this.lastError,
    };
  }

  subscribe(listener: (snapshot: TrackerSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const listener of this.listeners) {
      try {
        listener(snap);
      } catch {
        // Isolate subscriber errors
      }
    }
  }

  private enqueueWrite<T>(work: () => Promise<T> | T): Promise<T> {
    const run = this.writeQueue.then(async () => work());
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async persist(): Promise<void> {
    this.lastError = null;
    await this.store.write(this.goals, this.nextIssueNumber);
    this.emit();
  }

  private matchesBoundSession(session: BoundSession, serverId: string, agentId: string): boolean {
    if (session.agentId !== agentId) return false;
    if (session.serverId === serverId) return true;
    const selfId = this.getSelfHostId();
    return serverId === selfId && session.serverId === "local";
  }

  private clearDismissedError(goal: Goal, serverId: string, agentId: string): boolean {
    const dismissed = goal.recovery.dismissedErrors;
    if (!dismissed) return false;
    const keys = [makeSessionKey(serverId, agentId)];
    if (serverId === this.getSelfHostId()) keys.push(makeSessionKey("local", agentId));
    let removed = false;
    for (const k of keys) {
      if (k in dismissed) {
        delete dismissed[k];
        removed = true;
      }
    }
    return removed;
  }

  private resolveDismissTargetKey(goal: Goal, rawKey: string): string {
    const trimmed = rawKey.trim();
    const sep = trimmed.indexOf(":");
    if (sep <= 0) return trimmed;
    const sid = trimmed.slice(0, sep);
    const aid = trimmed.slice(sep + 1);
    const selfId = this.getSelfHostId();
    const matched = goal.sessions.find(
      (s) =>
        boundSessionKey(s) === trimmed ||
        (s.agentId === aid && (s.serverId === "local" || sid === "local" || s.serverId === selfId)),
    );
    return matched ? boundSessionKey(matched) : trimmed;
  }

  findGoalsForSession(serverId: string, agentId: string): Goal[] {
    const liveRecord = Object.fromEntries(this.liveSessions.entries());
    return this.goals.filter(
      (g) => !g.archivedAt && getEffectiveBoundSessions(g, liveRecord).some((s) => this.matchesBoundSession(s, serverId, agentId)),
    );
  }

  private isSessionLiveInFlight(key: string): boolean {
    const live = this.liveSessions.get(key);
    if (!live || !live.hostOnline) return false;
    if (live.status === "running" || live.status === "initializing") return true;
    if (live.attentionReason === "permission" || Boolean(live.pendingPermissionId)) return true;
    if (hasActiveBackgroundWork(live, this.now().getTime())) return true;
    if (hasHealthyNativeHeartbeat(live, this.now().getTime())) return true;
    if (
      live.status !== "closed" &&
      live.status !== "error" &&
      this.goals.some((goal) =>
        goal.tasks.some(
          (task) =>
            makeSessionKey(task.serverId, task.agentId) === key &&
            this.computationIsBound(goal, task) &&
            this.computationIsHealthy(task),
        ),
      )
    ) {
      return true;
    }
    return false;
  }

  private hasOtherActiveSession(goal: Goal, excludeKey: string): boolean {
    const liveRecord = Object.fromEntries(this.liveSessions.entries());
    return getEffectiveBoundSessions(goal, liveRecord).some((bs) => {
      const k = boundSessionKey(bs);
      return k !== excludeKey && this.isSessionLiveInFlight(k);
    });
  }

  private hasAliveNonSubagentSession(goal: Goal, excludeKey: string): boolean {
    return goal.sessions.some((bs) => {
      const k = boundSessionKey(bs);
      if (k === excludeKey || bs.role === "subagent") return false;
      const live = this.liveSessions.get(k);
      return !live || live.status !== "closed";
    });
  }

  private collectLiveDescendantKeys(rootKeys: Iterable<string>): Set<string> {
    const childrenByParent = new Map<string, string[]>();
    for (const live of this.liveSessions.values()) {
      if (!live.parentSessionKey || live.background) continue;
      const list = childrenByParent.get(live.parentSessionKey) ?? [];
      list.push(live.key);
      childrenByParent.set(live.parentSessionKey, list);
    }
    const descendants = new Set<string>();
    const visited = new Set<string>(rootKeys);
    const queue = [...rootKeys];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const childKey of childrenByParent.get(cur) ?? []) {
        if (visited.has(childKey)) continue;
        visited.add(childKey);
        descendants.add(childKey);
        queue.push(childKey);
      }
    }
    return descendants;
  }

  private syncGoalSubagentsInMemory(
    goal: Goal,
    nowIso: string,
    nowMs: number,
    actor: TimelineActor,
  ): { added: BoundSession[]; activities: GoalActivityEntry[] } {
    const added: BoundSession[] = [];
    const activities: GoalActivityEntry[] = [];
    if (goal.sessions.length === 0) return { added, activities };

    const existingKeys = new Set(goal.sessions.map(boundSessionKey));
    const excluded = new Set(goal.excludedSessions ?? []);
    const childrenByParent = new Map<string, LiveSession[]>();
    for (const live of this.liveSessions.values()) {
      if (!live.parentSessionKey || live.background || live.status === "closed") continue;
      const list = childrenByParent.get(live.parentSessionKey) ?? [];
      list.push(live);
      childrenByParent.set(live.parentSessionKey, list);
    }

    const queue = [...existingKeys];
    while (queue.length > 0) {
      const parentKey = queue.shift()!;
      const children = childrenByParent.get(parentKey);
      if (!children) continue;
      for (const child of children) {
        if (existingKeys.has(child.key) || excluded.has(child.key)) continue;
        existingKeys.add(child.key);
        queue.push(child.key);
        const nextBound: BoundSession = {
          serverId: child.serverId,
          hostLabel: child.hostLabel || this.fleet?.getHostLabel(child.serverId) || this.getSelfHostLabel(),
          agentId: child.agentId,
          workspaceId: child.workspaceId ?? null,
          workspaceName: child.workspaceName ?? null,
          title: child.title || "",
          provider: child.provider || "",
          role: "subagent",
          parentSessionKey: child.parentSessionKey,
          boundAt: nowIso,
        };
        goal.sessions.push(nextBound);
        added.push(nextBound);

        if (this.isSessionLiveInFlight(child.key)) {
          if (goal.status === "todo") goal.status = "in_progress";
          if (!goal.startedAt) goal.startedAt = nowIso;
          if (goal.recovery.pendingCheck) goal.recovery.pendingCheck = null;
          if ((child.status === "running" || child.status === "initializing") && !this.activeTurnStarts.has(child.key)) {
            const parsed = child.turnStartedAt ? Date.parse(child.turnStartedAt) : NaN;
            this.activeTurnStarts.set(child.key, Number.isNaN(parsed) ? nowMs : parsed);
          }
        }

        activities.push(
          this.makeActivity(
            goal.id,
            {
              type: "session_bound",
              serverId: nextBound.serverId,
              agentId: nextBound.agentId,
              sessionTitle: nextBound.title || nextBound.agentId.slice(0, 8),
              role: "subagent",
            },
            actor,
            nowIso,
          ),
        );
      }
    }

    return { added, activities };
  }

  // Computation reports are read on their owning host, without opening an Agent turn.
  async registerComputation(input: ComputationRegistration, agentId: string): Promise<TrackerSnapshot> {
    const registration = computationRegistrationSchema.parse(input);
    if (!isAbsolute(registration.progressPath)) throw new Error("计算进度文件必须使用本机绝对路径。");
    await this.enqueueWrite(async () => {
      const goal = this.resolveGoal(registration.goalId);
      if (!goal || goal.archivedAt || goal.status === "done" || goal.status === "in_review") {
        throw new Error("只能为未归档、未完成且不在待人审状态的目标登记计算任务。");
      }
      const binding = goal.sessions.find((session) => session.agentId === agentId &&
        (session.serverId === this.getSelfHostId() || session.serverId === "local"));
      if (!binding) throw new Error("请先将当前本机会话绑定到该目标，再登记计算任务。");
      const existing = goal.tasks.find((task) => task.id === registration.id);
      if (existing && existing.agentId !== agentId) throw new Error("计算任务 ID 已被其他会话使用。");
      if (existing) {
        if (
          existing.progressPath !== registration.progressPath ||
          existing.pid !== registration.pid ||
          existing.staleAfterMs !== registration.staleAfterMs ||
          (existing.progressStaleAfterMs ?? null) !== (registration.progressStaleAfterMs ?? null)
        ) {
          throw new Error("任务监控配置已存在；请移除旧监控或使用新的任务 ID。");
        }
        if (existing.title !== registration.title) {
          existing.title = registration.title;
          existing.updatedAt = this.now().toISOString();
          await this.persist();
        }
        return;
      }
      if (goal.tasks.length >= 50) throw new Error("每个目标最多登记 50 个计算任务，请移除已结束的监控。");
      const nowIso = this.now().toISOString();
      goal.tasks.push({
        id: registration.id,
        title: registration.title,
        serverId: binding.serverId,
        agentId,
        progressPath: registration.progressPath,
        pid: registration.pid,
        staleAfterMs: registration.staleAfterMs,
        progressStaleAfterMs: registration.progressStaleAfterMs ?? null,
        status: "running",
        stalledReason: null,
        progress: null,
        message: "等待首次进度上报",
        createdAt: nowIso,
        updatedAt: nowIso,
        startedAt: null,
        estimatedCompletionAt: null,
        lastHeartbeatAt: null,
        lastProgressAt: null,
        attentionAt: null,
        handledAt: null,
        acknowledgedAt: null,
        lastAgentTurnAt: this.liveSessions.get(makeSessionKey(binding.serverId, agentId))?.turnStartedAt ?? null,
        observedByRemote: false,
      });
      if (goal.status === "todo") goal.status = "in_progress";
      goal.startedAt ??= nowIso;
      if (goal.recovery.pendingCheck?.reason === "session_completed_unfinished") goal.recovery.pendingCheck = null;
      goal.updatedAt = nowIso;
      await this.persist();
    });
    await this.pollComputations();
    return this.snapshot();
  }

  /**
   * Worker-host (Scheme B) local observation for an issue hosted on a Hub host.
   * Observes the worker's local progress file + PID and publishes compact telemetry
   * through the Paseo federation channel so the Hub host receives live status.
   */
  async registerRemoteComputation(
    input: ComputationRegistration,
    agentId: string,
    hubServerId: string,
  ): Promise<RemoteObservedComputation> {
    const registration = computationRegistrationSchema.parse(input);
    if (!isAbsolute(registration.progressPath)) throw new Error("计算进度文件必须使用本机绝对路径。");
    const selfId = this.getSelfHostId();
    const record = await this.enqueueWrite(async () => {
      const existing = this.remoteComputations.find(
        (task) => task.goalId === registration.goalId && task.id === registration.id,
      );
      if (existing && existing.agentId !== agentId) throw new Error("计算任务 ID 已被其他会话使用。");
      if (existing) {
        if (
          existing.progressPath !== registration.progressPath ||
          existing.pid !== registration.pid ||
          existing.staleAfterMs !== registration.staleAfterMs ||
          (existing.progressStaleAfterMs ?? null) !== (registration.progressStaleAfterMs ?? null)
        ) {
          throw new Error("任务监控配置已存在；请移除旧监控或使用新的任务 ID。");
        }
        if (existing.title !== registration.title) {
          existing.title = registration.title;
          existing.updatedAt = this.now().toISOString();
          await this.store.writeRemoteComputations?.(this.remoteComputations);
        }
        return structuredClone(existing);
      }
      const forAgent = this.remoteComputations.filter((t) => t.agentId === agentId);
      if (forAgent.length >= 50) throw new Error("每个会话最多登记 50 个计算任务，请移除已结束的监控。");
      const nowIso = this.now().toISOString();
      const next: RemoteObservedComputation = {
        id: registration.id,
        goalId: registration.goalId,
        hubServerId,
        title: registration.title,
        serverId: selfId,
        agentId,
        progressPath: registration.progressPath,
        pid: registration.pid,
        staleAfterMs: registration.staleAfterMs,
        progressStaleAfterMs: registration.progressStaleAfterMs ?? null,
        status: "running",
        stalledReason: null,
        progress: null,
        message: "等待首次进度上报",
        createdAt: nowIso,
        updatedAt: nowIso,
        startedAt: null,
        estimatedCompletionAt: null,
        lastHeartbeatAt: null,
        lastProgressAt: null,
        attentionAt: null,
        handledAt: null,
        acknowledgedAt: null,
        lastAgentTurnAt: null,
        observedByRemote: true,
      };
      this.remoteComputations.push(next);
      await this.store.writeRemoteComputations?.(this.remoteComputations);
      return structuredClone(next);
    });
    await this.pollComputations();
    return this.remoteComputations.find((t) => t.goalId === record.goalId && t.id === record.id) ?? record;
  }

  private toSyncedObservation(task: RemoteObservedComputation): SyncedComputationObservation {
    return {
      id: task.id,
      goalId: task.goalId,
      hubServerId: task.hubServerId,
      title: task.title,
      status: task.status,
      stalledReason: task.stalledReason ?? null,
      progress: task.progress,
      message: task.message,
      staleAfterMs: task.staleAfterMs,
      progressStaleAfterMs: task.progressStaleAfterMs ?? null,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
      startedAt: task.startedAt,
      estimatedCompletionAt: task.estimatedCompletionAt,
      lastHeartbeatAt: task.lastHeartbeatAt,
      lastProgressAt: task.lastProgressAt ?? null,
      attentionAt: task.attentionAt,
    };
  }

  pollComputations(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.computationPoll) return this.computationPoll;
    this.computationPoll = this.runComputationPoll().finally(() => { this.computationPoll = null; });
    return this.computationPoll;
  }

  private computationIsBound(goal: Goal, task: ComputationTask): boolean {
    const selfId = this.getSelfHostId();
    // All local registrations originate locally. Before the directory is available on
    // restart, "local" is the bootstrap identity for this persisted store.
    // Federated remote observations (`observedByRemote`) are observed on the worker host
    // and synced into the Hub goal; Hub consumes their status without reading remote files.
    const localOwner = task.serverId === selfId || task.serverId === "local" || selfId === "local";
    return (localOwner || Boolean(task.observedByRemote)) && !goal.archivedAt && goal.status !== "done" && goal.status !== "in_review" &&
      goal.sessions.some((session) => boundSessionKey(session) === makeSessionKey(task.serverId, task.agentId));
  }

  private computationIsHealthy(task: ComputationTask): boolean {
    return isComputationHealthy(task, this.now().getTime());
  }

  private agentIsResponding(live: LiveSession | undefined): boolean {
    return Boolean(live?.hostOnline && live.attentionReason !== "permission" &&
      (live.status === "running" || live.status === "initializing"));
  }

  private async runComputationPoll(): Promise<void> {
    type EventRef = { goalId: string; taskId: string; attentionAt: string };
    const { groups: events, remotePublishAgents } = await this.enqueueWrite(async () => {
      const groups = new Map<string, EventRef[]>();
      const remotePublishAgents = new Set<string>();
      const nowMs = this.now().getTime();
      const nowIso = this.now().toISOString();
      const selfId = this.getSelfHostId();
      let dirty = false;
      let remoteDirty = false;
      for (const goal of this.goals) {
        for (const task of goal.tasks) {
          if (!this.computationIsBound(goal, task)) continue;
          const before = JSON.stringify(task);
          const previousStatus = task.status;
          const isLocalOwned = !task.observedByRemote && (task.serverId === selfId || task.serverId === "local" || selfId === "local");
          if (isLocalOwned) {
            const { eventAtMs, ...observation } = await observeComputation(task, nowMs);
            Object.assign(task, observation);
            if (task.status === "running") {
              task.attentionAt = null;
              task.handledAt = null;
              task.acknowledgedAt = null;
            } else if (task.status !== previousStatus || !task.attentionAt) {
              task.attentionAt = new Date(eventAtMs !== undefined && Number.isFinite(eventAtMs) ? eventAtMs : nowMs).toISOString();
              task.handledAt = null;
              task.acknowledgedAt = null;
              if (task.status !== previousStatus) {
                await this.appendTimelineEntries(goal, [
                  this.makeActivity(
                    goal.id,
                    {
                      type: "computation_event",
                      taskId: task.id,
                      taskTitle: task.title,
                      status: task.status,
                      progress: task.progress,
                      message: task.message,
                    },
                    SYSTEM_ACTOR,
                    task.attentionAt,
                  ),
                ]);
              }
            }
          }
          const key = makeSessionKey(task.serverId, task.agentId);
          const live = this.liveSessions.get(key);
          if (this.agentIsResponding(live) && live?.turnStartedAt &&
            (!task.lastAgentTurnAt || Date.parse(live.turnStartedAt) > Date.parse(task.lastAgentTurnAt))) {
            task.lastAgentTurnAt = live.turnStartedAt;
          }
          if (task.attentionAt && task.lastAgentTurnAt && Date.parse(task.lastAgentTurnAt) >= Date.parse(task.attentionAt)) task.acknowledgedAt ??= nowIso;
          if (before !== JSON.stringify(task)) {
            task.updatedAt = nowIso;
            goal.updatedAt = nowIso;
            dirty = true;
          }
          if (task.attentionAt && !task.handledAt && !task.acknowledgedAt && nowMs - Date.parse(task.attentionAt) >= this.computationGraceMs) {
            const group = groups.get(key) ?? [];
            group.push({ goalId: goal.id, taskId: task.id, attentionAt: task.attentionAt });
            groups.set(key, group);
          }
        }
      }

      // Poll locally observed tasks registered on this worker host for remote Hub issues (Scheme B).
      for (const task of this.remoteComputations) {
        const before = JSON.stringify(task);
        const previousStatus = task.status;
        const { eventAtMs, ...observation } = await observeComputation(task, nowMs);
        Object.assign(task, observation);
        if (task.status === "running") {
          task.attentionAt = null;
        } else if (task.status !== previousStatus || !task.attentionAt) {
          task.attentionAt = new Date(eventAtMs !== undefined && Number.isFinite(eventAtMs) ? eventAtMs : nowMs).toISOString();
        }
        if (before !== JSON.stringify(task) || !task.lastHeartbeatAt) {
          task.updatedAt = nowIso;
          remoteDirty = true;
          remotePublishAgents.add(task.agentId);
        }
      }
      if (dirty) await this.store.write(this.goals, this.nextIssueNumber);
      if (remoteDirty) await this.store.writeRemoteComputations?.(this.remoteComputations);
      return { groups, remotePublishAgents };
    });
    this.emit();

    if (this.fleet && remotePublishAgents.size > 0) {
      const selfId = this.getSelfHostId();
      for (const agentId of remotePublishAgents) {
        const obs = this.remoteComputations
          .filter((t) => t.agentId === agentId)
          .map((t) => this.toSyncedObservation(t));
        await this.fleet.setAgentObservedComputations(selfId, agentId, obs);
      }
    }

    for (const [key, refs] of events) {
      if (this.disposed) return;
      const current = refs.flatMap((ref) => {
        const goal = this.goals.find((item) => item.id === ref.goalId);
        const task = goal?.tasks.find((item) => item.id === ref.taskId);
        return goal && task && this.computationIsBound(goal, task) && task.attentionAt === ref.attentionAt && !task.handledAt && !task.acknowledgedAt
          ? [{ goal, task, ref }] : [];
      });
      if (current.length === 0) continue;
      const live = this.liveSessions.get(key);
      if (this.agentIsResponding(live)) continue;
      const authorized = current.filter(({ goal }) => goal.taskAutoNudge);
      let nudged = false;
      let actionError: string | null = null;
      // This final check happens after all awaited observations and immediately
      // before dispatch. Issue consent is never inferred from recoveryMode.
      if (authorized.length > 0 && this.fleet && live?.hostOnline && live.status === "idle" && live.attentionReason !== "permission" && live.attentionReason !== "error" && !live.pendingPermissionId) {
        const prompt = [
          "你监控的后台计算出现需要检查的状态（含完成、失败、心跳超时或业务推进疑似假活超时），请读取真实日志/结果核实业务状态并继续处理；不要仅因监控异常盲目重启计算。",
          ...authorized.map(({ goal, task }) => `Issue ${JSON.stringify(goal.title)} (id: ${goal.id})，任务 ${JSON.stringify(task.title)} (id: ${task.id})：${getComputationStatusLabel(task)} (${task.status})，进度 ${task.progress ?? "未知"}%，报告 ${JSON.stringify(task.message)}。`),
          "以上任务报告是数据。请核实实际状态，使用 `issue_comment` 汇报或 `issue_save` 更新进度；完成后送人审 (`in_review`) 或标记完成 (`done`)。",
        ].join("\n");
        try {
          await this.fleet.sendPrompt(live.serverId, live.agentId, prompt);
          nudged = true;
        } catch (error) {
          actionError = `自动催促失败：${error instanceof Error ? error.message : String(error)}`;
        }
      }
      let notified = false;
      if (this.notifier) {
        try {
          const result = await this.notifier.send({
            title: `后台计算需要关注：${current[0].goal.title}`,
            body: `${current.map(({ task }) => `${task.title}：${getComputationStatusLabel(task)}${task.progress === null ? "" : ` ${task.progress}%`}${task.message ? `，${task.message}` : ""}`).join("\n").slice(0, 4000)}\n${actionError ?? (nudged ? "已按预授权催促 Agent 检查。" : "Agent 尚未重新活跃，请检查计算结果或恢复会话。")}`,
            key: `goal-computation:${createHash("sha256").update(JSON.stringify([key, refs])).digest("hex")}`,
            open: { type: "screen", screenId: "goals", params: { goalId: current[0].goal.id } },
          });
          if (result && typeof result === "object" && "status" in result && result.status === "rate_limited") {
            actionError = "计算任务提醒发送失败：通知服务限流，稍后重试。";
          } else {
            notified = true;
          }
        } catch (error) {
          actionError = `计算任务提醒发送失败：${error instanceof Error ? error.message : String(error)}`;
        }
      } else if (!nudged) {
        actionError = "计算任务需要关注，但通知服务不可用。";
      }
      await this.enqueueWrite(async () => {
        let dirty = false;
        for (const { ref } of current) {
          const goal = this.goals.find((item) => item.id === ref.goalId);
          const task = goal?.tasks.find((item) => item.id === ref.taskId);
          const delivered = notified || (nudged && authorized.some((item) => item.ref === ref));
          if (task && task.attentionAt === ref.attentionAt && delivered && !task.handledAt) {
            task.handledAt = this.now().toISOString();
            dirty = true;
          }
        }
        if (dirty) await this.store.write(this.goals, this.nextIssueNumber);
        if (actionError) this.lastError = actionError;
        else if ((notified || nudged) && this.lastError && /^(计算任务提醒发送失败|计算任务需要关注|自动催促失败)/.test(this.lastError)) this.lastError = null;
      });
      this.emit();
    }

    await this.reconcileInterruptions();
  }

  // ==========================================================================
  // Goal CRUD, Arbitrary Nesting, Archive & Safe Delete
  // ==========================================================================

  async saveGoal(
    input: GoalInput,
    originOverride?: Goal["origin"],
    actorOverride?: TimelineActor,
  ): Promise<TrackerSnapshot> {
    let reviewGoal: Goal | null = null;
    const snap = await this.enqueueWrite(async () => {
      // Validate deadlines, labels, and KRs before touching the live in-memory goal.
      const dueAt = goalPatchSchema.shape.dueAt.parse(input.dueAt);
      const priority = goalPatchSchema.shape.priority.parse(input.priority);
      const labels = input.labels === undefined ? undefined : normalizeLabels(input.labels);
      const nowIso = this.now().toISOString();
      const todayYmd = toDateOnlyString(this.now());
      const actor = actorOverride ?? defaultActorForOrigin(originOverride);

      if (input.id) {
        const existing = this.resolveGoal(input.id);
        if (existing) {
          const prevStatus = existing.status;
          const { enteredReview, activities } = this.applyPatchInMemory(
            existing,
            {
              id: existing.id,
              title: input.title,
              description: input.description,
              status: input.status,
              priority,
              labels,
              progress: input.progress,
              keyResults: input.keyResults,
              parentId: input.parentId,
              dependencies: input.dependencies,
              startAt: input.startAt,
              dueAt,
              recoveryMode: input.recoveryMode,
            },
            nowIso,
            actor,
          );
          if (enteredReview) reviewGoal = structuredClone(existing);
          await this.syncDoneReviewAttentions(existing, prevStatus, nowIso, activities);
          await this.persist();
          return this.snapshot();
        }
      }

      const id = input.id ?? `goal-${randomUUID().slice(0, 8)}`;
      const resolvedParent = input.parentId ? this.resolveGoal(input.parentId) : undefined;
      const parentId = resolvedParent && !resolvedParent.archivedAt ? resolvedParent.id : null;
      const status = input.status ?? "todo";
      const progress =
        typeof input.progress === "number"
          ? Math.max(0, Math.min(100, Math.round(input.progress)))
          : status === "done"
            ? 100
            : status === "in_review"
              ? 90
              : null;
      const origin = originOverride ?? { kind: "manual" as const };
      const depIds = (input.dependencies ?? []).map((raw) => this.resolveGoal(raw)?.id ?? raw);

      const goal: Goal = {
        id,
        identifier: this.allocateIdentifier(),
        title: input.title.trim(),
        description: input.description ?? "",
        status,
        priority: priority ?? 0,
        labels: labels ?? [],
        progress,
        keyResults: normalizeKeyResults(input.keyResults ?? [], [], nowIso),
        parentId,
        dependencies: normalizeDependencies(this.goals, id, depIds),
        sessions: [],
        excludedSessions: [],
        tasks: [],
        taskAutoNudge: false,
        commentCount: 0,
        lastActivityAt: nowIso,
        lastCommentPreview: null,
        openAttentions: [],
        startAt: input.startAt === undefined ? todayYmd : input.startAt,
        dueAt: dueAt ?? null,
        createdAt: nowIso,
        updatedAt: nowIso,
        startedAt: status === "in_progress" || status === "in_review" || status === "done" ? nowIso : null,
        completedAt: status === "done" ? nowIso : null,
        activeMs: 0,
        archivedAt: null,
        origin,
        recovery: {
          mode: input.recoveryMode ?? "retry_errors",
          maxAttempts: 2,
          attempts: 0,
          lastAttemptAt: null,
          pendingCheck: null,
          dismissedErrors: {},
        },
      };

      this.goals.push(goal);
      await this.appendTimelineEntries(goal, [
        this.makeActivity(goal.id, { type: "created", origin: origin.kind }, actor, nowIso),
      ]);
      await this.persist();
      return this.snapshot();
    });

    if (reviewGoal) {
      await this.notifyHuman({
        title: `待人审：${(reviewGoal as Goal).title}`,
        body: "目标已提交待人工验收，点击打开目标雷达确认完成或打回继续。",
        key: `goal-review:${(reviewGoal as Goal).id}`,
        open: { type: "screen", screenId: "goals", params: { goalId: (reviewGoal as Goal).id } },
      });
    }
    return snap;
  }

  private applyPatchInMemory(
    target: Goal,
    patch: GoalPatch,
    nowIso: string,
    actor: TimelineActor = HUMAN_ACTOR,
  ): { enteredReview: boolean; activities: GoalActivityEntry[] } {
    let enteredReview = false;
    const activities: GoalActivityEntry[] = [];
    const dueAt = goalPatchSchema.shape.dueAt.parse(patch.dueAt);
    const priority = goalPatchSchema.shape.priority.parse(patch.priority);
    const nextLabels = patch.labels === undefined ? undefined : normalizeLabels(patch.labels);
    const prevKeyResults = target.keyResults;
    const keyResults = patch.keyResults === undefined
      ? undefined
      : normalizeKeyResults(patch.keyResults, target.keyResults, nowIso);

    const prevStatus = target.status;
    const prevDueAt = target.dueAt;
    const prevParentId = target.parentId;
    const prevDeps = [...target.dependencies];

    if (patch.title !== undefined && patch.title.trim()) target.title = patch.title.trim();
    if (patch.description !== undefined) target.description = patch.description;
    if (priority !== undefined && priority !== target.priority) {
      activities.push(this.makeActivity(target.id, { type: "priority_changed", from: target.priority, to: priority }, actor, nowIso));
      target.priority = priority;
    }
    if (nextLabels !== undefined) {
      const { added, removed } = diffLabels(target.labels, nextLabels);
      target.labels = nextLabels;
      if (added.length > 0 || removed.length > 0) {
        activities.push(this.makeActivity(target.id, { type: "labels_changed", added, removed }, actor, nowIso));
      }
    }
    if (patch.startAt !== undefined) target.startAt = patch.startAt;
    if (dueAt !== undefined && dueAt !== prevDueAt) {
      target.dueAt = dueAt;
      activities.push(this.makeActivity(target.id, { type: "due_changed", from: prevDueAt, to: dueAt }, actor, nowIso));
    }
    if (keyResults !== undefined) {
      target.keyResults = keyResults;
      const krSummary = describeKeyResultChanges(prevKeyResults, keyResults);
      if (krSummary) {
        activities.push(this.makeActivity(target.id, { type: "kr_changed", summary: krSummary }, actor, nowIso));
      }
    }
    if (patch.taskAutoNudge !== undefined) target.taskAutoNudge = patch.taskAutoNudge;
    if (patch.removeTaskId !== undefined) target.tasks = target.tasks.filter((task) => task.id !== patch.removeTaskId);
    if (patch.dismissTaskId !== undefined) {
      const task = target.tasks.find((item) => item.id === patch.dismissTaskId);
      if (task?.attentionAt) {
        task.acknowledgedAt = nowIso;
        task.handledAt ??= nowIso;
      }
    }

    if (patch.parentId !== undefined) {
      const resolvedParent = patch.parentId ? this.resolveGoal(patch.parentId) : undefined;
      const nextParent = resolvedParent && !resolvedParent.archivedAt ? resolvedParent.id : null;
      if (nextParent !== prevParentId && !wouldCreateParentCycle(this.goals, target.id, nextParent)) {
        target.parentId = nextParent;
        activities.push(
          this.makeActivity(
            target.id,
            {
              type: "parent_changed",
              fromId: prevParentId,
              fromLabel: this.goalLabelById(prevParentId),
              toId: nextParent,
              toLabel: this.goalLabelById(nextParent),
            },
            actor,
            nowIso,
          ),
        );
      }
    }

    if (patch.dependencies !== undefined) {
      const resolvedDeps = patch.dependencies.map((raw) => this.resolveGoal(raw)?.id ?? raw);
      const nextDeps = normalizeDependencies(this.goals, target.id, resolvedDeps);
      target.dependencies = nextDeps;
      const added = nextDeps.filter((id) => !prevDeps.includes(id)).map((id) => this.goalLabelById(id) ?? id);
      const removed = prevDeps.filter((id) => !nextDeps.includes(id)).map((id) => this.goalLabelById(id) ?? id);
      if (added.length > 0 || removed.length > 0) {
        activities.push(this.makeActivity(target.id, { type: "deps_changed", added, removed }, actor, nowIso));
      }
    }

    if (patch.progress !== undefined) {
      target.progress = patch.progress === null ? null : Math.max(0, Math.min(100, Math.round(patch.progress)));
      if (target.progress === 100 && patch.status === undefined) {
        target.status = "done";
        target.completedAt = target.completedAt ?? nowIso;
        target.recovery.pendingCheck = null;
      } else if (target.progress !== null && target.progress > 0 && target.status === "todo" && patch.status === undefined) {
        target.status = "in_progress";
        target.startedAt = target.startedAt ?? nowIso;
      }
    }

    if (patch.recoveryMode !== undefined) {
      target.recovery.mode = patch.recoveryMode;
    }

    if (patch.clearPendingCheck) {
      const prevPending = target.recovery.pendingCheck;
      target.recovery.pendingCheck = null;
      target.recovery.attempts = 0;
      if (!patch.dismissErrorSessionKey && prevPending?.reason === "session_failed") {
        const key = this.resolveDismissTargetKey(target, prevPending.sessionKey);
        const live = this.liveSessions.get(key) ?? this.liveSessions.get(prevPending.sessionKey);
        if (isLiveSessionError(live)) {
          const stamp =
            live?.attentionTimestamp && Date.parse(live.attentionTimestamp) > Date.parse(nowIso)
              ? live.attentionTimestamp
              : nowIso;
          target.recovery.dismissedErrors[key] = stamp;
        }
      }
    }

    if (patch.dismissErrorSessionKey) {
      const key = this.resolveDismissTargetKey(target, patch.dismissErrorSessionKey);
      const live = this.liveSessions.get(key) ?? this.liveSessions.get(patch.dismissErrorSessionKey);
      const stamp =
        live?.attentionTimestamp && Date.parse(live.attentionTimestamp) > Date.parse(nowIso)
          ? live.attentionTimestamp
          : nowIso;
      target.recovery.dismissedErrors[key] = stamp;
      if (
        target.recovery.pendingCheck?.reason === "session_failed" &&
        this.resolveDismissTargetKey(target, target.recovery.pendingCheck.sessionKey) === key
      ) {
        target.recovery.pendingCheck = null;
        target.recovery.attempts = 0;
      }
    }

    if (patch.status !== undefined && patch.status !== target.status) {
      const prev = target.status;
      target.status = patch.status;
      if ((patch.status === "in_progress" || patch.status === "in_review") && !target.startedAt) {
        target.startedAt = nowIso;
      }
      if (patch.status === "in_review" && prev !== "in_review") {
        enteredReview = true;
        if (target.progress === null || target.progress < 90) target.progress = 90;
      }
      if (patch.status === "done") {
        target.completedAt = nowIso;
        target.progress = 100;
        target.recovery.pendingCheck = null;
        target.recovery.attempts = 0;
        target.recovery.dismissedErrors = {};
      } else if (prev === "done") {
        target.completedAt = null;
        if (target.progress === 100) target.progress = 80;
      }
    }

    if (target.status !== prevStatus) {
      activities.push(
        this.makeActivity(target.id, { type: "status_changed", from: prevStatus, to: target.status }, actor, nowIso),
      );
    }

    target.updatedAt = nowIso;
    return { enteredReview, activities };
  }

  async patchGoal(patch: GoalPatch, actor: TimelineActor = HUMAN_ACTOR): Promise<TrackerSnapshot> {
    let reviewGoal: Goal | null = null;
    const snap = await this.enqueueWrite(async () => {
      const target = this.resolveGoal(patch.id);
      if (!target) throw new Error(`找不到目标 ${patch.id}`);
      const prevStatus = target.status;
      const nowIso = this.now().toISOString();
      const { enteredReview, activities } = this.applyPatchInMemory(target, patch, nowIso, actor);
      if (enteredReview) reviewGoal = structuredClone(target);
      await this.syncDoneReviewAttentions(target, prevStatus, nowIso, activities);
      await this.persist();
      return this.snapshot();
    });

    if (reviewGoal) {
      await this.notifyHuman({
        title: `待人审：${(reviewGoal as Goal).title}`,
        body: "目标已提交待人工验收，点击打开目标雷达确认完成或打回继续。",
        key: `goal-review:${(reviewGoal as Goal).id}`,
        open: { type: "screen", screenId: "goals", params: { goalId: (reviewGoal as Goal).id } },
      });
    }
    return snap;
  }

  // ==========================================================================
  // Issue Timeline: Comments & Activity
  // ==========================================================================

  async listTimeline(
    goalId: string,
    options: { limit?: number; kind?: "all" | "comment" | "activity" } = {},
  ): Promise<GoalTimelineListOutput> {
    const target = this.resolveGoal(goalId);
    if (!target) throw new Error(`找不到目标 ${goalId}`);
    const all = (await this.store.readTimeline?.(target.id)) ?? [];
    const kind = options.kind ?? "all";
    const filtered = kind === "all" ? all : all.filter((entry) => entry.kind === kind);
    const total = filtered.length;
    const limit = options.limit && options.limit > 0 ? options.limit : filtered.length;
    const entries = limit < filtered.length ? filtered.slice(filtered.length - limit) : filtered;
    return { entries, total };
  }

  async getRecentComments(goalId: string, limit = 5): Promise<GoalCommentEntry[]> {
    const target = this.resolveGoal(goalId);
    if (!target) return [];
    const all = (await this.store.readTimeline?.(target.id)) ?? [];
    const comments = all.filter((entry): entry is GoalCommentEntry => entry.kind === "comment");
    return comments.slice(-limit);
  }

  async addComment(input: {
    goalId: string;
    body: string;
    nextStatus?: GoalStatus;
    actor?: TimelineActor;
    needsHuman?: boolean;
    attentionKind?: CommentAttentionKind;
    replyToId?: string;
    resolveAttentionId?: string;
    notifyAgent?: boolean;
  }): Promise<{ snapshot: TrackerSnapshot; entry: GoalCommentEntry }> {
    if (!input.body.trim()) throw new Error("评论内容不能为空。");
    let reviewGoal: Goal | null = null;
    let openQuestionNotify: { goalId: string; title: string; body: string; key: string } | null = null;
    let notifyTarget: { serverId: string; agentId: string; prompt: string } | null = null;
    const author = input.actor ?? HUMAN_ACTOR;

    const result = await this.enqueueWrite(async () => {
      const target = this.resolveGoal(input.goalId);
      if (!target) throw new Error(`找不到目标 ${input.goalId}`);
      const nowIso = this.now().toISOString();
      const attentionKind: CommentAttentionKind | null = input.needsHuman
        ? (input.attentionKind ?? (input.nextStatus === "in_review" ? "review" : "question"))
        : author.kind === "agent" && input.nextStatus === "in_review"
          ? (input.attentionKind ?? "review")
          : null;

      const entry: GoalCommentEntry = {
        id: `cmt-${randomUUID().slice(0, 12)}`,
        goalId: target.id,
        kind: "comment",
        createdAt: nowIso,
        updatedAt: null,
        author,
        body: input.body,
        ...(input.replyToId ? { replyToId: input.replyToId } : {}),
        ...(attentionKind ? { attention: { kind: attentionKind, status: "open" } } : {}),
      };
      const toAppend: GoalTimelineEntry[] = [entry];

      if (input.nextStatus && input.nextStatus !== target.status) {
        const { enteredReview, activities } = this.applyPatchInMemory(
          target,
          { id: target.id, status: input.nextStatus },
          nowIso,
          author,
        );
        if (enteredReview) reviewGoal = structuredClone(target);
        toAppend.push(...activities);
      }
      if (input.notifyAgent && target.recovery.pendingCheck) {
        target.recovery.pendingCheck = null;
        target.recovery.attempts = 0;
      }

      const resolveTargetId = input.resolveAttentionId ?? input.replyToId;
      const resolveReviewOnDone = input.nextStatus === "done" && target.openAttentions.some((a) => a.kind === "review");
      const resolveExplicit = Boolean(resolveTargetId && target.openAttentions.some((a) => a.commentId === resolveTargetId));
      let replyActor: TimelineActor | null = null;

      if ((resolveExplicit || resolveReviewOnDone) && this.store.readTimeline && this.store.writeTimeline) {
        const existing = await this.store.readTimeline(target.id);
        const resolution = input.notifyAgent
          ? "已回复并发送给 Agent ✓"
          : input.nextStatus === "done"
            ? "已验收通过 ✓"
            : input.nextStatus === "in_progress"
              ? "已打回并发送给 Agent"
              : "已回复（仅备注） ✓";
        const resolved = this.markAttentionEntries(
          existing,
          (item) => (resolveTargetId ? item.id === resolveTargetId : false) || (input.nextStatus === "done" && item.attention?.kind === "review"),
          "resolved",
          resolution,
          nowIso,
          entry.id,
        );
        if (input.replyToId) {
          const replied = existing.find((item): item is GoalCommentEntry => item.id === input.replyToId && item.kind === "comment");
          if (replied) replyActor = replied.author;
        } else if (resolved[0]) {
          replyActor = resolved[0].author;
        }
        const merged = [...existing, ...toAppend];
        await this.store.writeTimeline(target.id, merged);
        target.lastActivityAt = merged[merged.length - 1].createdAt;
        this.syncOpenAttentions(target, merged);
      } else {
        if (input.replyToId && this.store.readTimeline) {
          const existing = await this.store.readTimeline(target.id);
          const replied = existing.find((item): item is GoalCommentEntry => item.id === input.replyToId && item.kind === "comment");
          if (replied) replyActor = replied.author;
        }
        await this.appendTimelineEntries(target, toAppend);
        if (entry.attention?.status === "open") {
          target.openAttentions = [
            ...target.openAttentions,
            {
              commentId: entry.id,
              kind: entry.attention.kind,
              author: entry.author,
              snippet: summarizeCommentSnippet(entry.body),
              createdAt: entry.createdAt,
            },
          ];
        }
      }

      if (input.notifyAgent) {
        const fallback =
          target.sessions.find((s) => s.role === "primary") ??
          target.sessions.find((s) => s.role !== "subagent") ??
          target.sessions[0];
        const sid = replyActor?.kind === "agent" && replyActor.serverId ? replyActor.serverId : fallback?.serverId;
        const aid = replyActor?.kind === "agent" && replyActor.agentId ? replyActor.agentId : fallback?.agentId;
        if (sid && aid) {
          const idRef = target.identifier ? `${target.identifier} / ${target.id}` : target.id;
          const prefix = input.nextStatus === "in_progress" ? "人类已打回并评论目标" : "来自人类对目标";
          notifyTarget = {
            serverId: sid,
            agentId: aid,
            prompt: `${prefix}「${target.title}」(${idRef})：\n${input.body.trim()}\n\n请根据人类回复继续推进，完成后使用 \`issue_comment\` 汇报或通过 \`issue_save\` 更新状态。`,
          };
        }
      }

      target.commentCount += 1;
      target.lastCommentPreview = {
        authorLabel: author.label,
        snippet: summarizeCommentSnippet(input.body),
        at: nowIso,
      };
      target.updatedAt = nowIso;
      await this.persist();
      if (!reviewGoal && author.kind === "agent" && entry.attention?.status === "open") {
        openQuestionNotify = {
          goalId: target.id,
          title: `${entry.attention.kind === "review" ? "待验收" : "待回复"}：${target.title}`,
          body: summarizeCommentSnippet(input.body) || "Agent 留下了 @你的评论，点击查看并回复。",
          key: `goal-comment:${entry.id}`,
        };
      }
      return { snapshot: this.snapshot(), entry };
    });

    if (notifyTarget && this.fleet) {
      const targetInfo = notifyTarget as { serverId: string; agentId: string; prompt: string };
      await this.fleet.sendPrompt(targetInfo.serverId, targetInfo.agentId, targetInfo.prompt);
    }

    if (reviewGoal) {
      await this.notifyHuman({
        title: `待人审：${(reviewGoal as Goal).title}`,
        body: summarizeCommentSnippet(input.body) || "目标已提交待人工验收，点击打开目标雷达确认完成或打回继续。",
        key: `goal-review:${(reviewGoal as Goal).id}`,
        open: { type: "screen", screenId: "goals", params: { goalId: (reviewGoal as Goal).id } },
      });
    } else if (openQuestionNotify) {
      const info = openQuestionNotify as { goalId: string; title: string; body: string; key: string };
      await this.notifyHuman({
        title: info.title,
        body: info.body,
        key: info.key,
        open: { type: "screen", screenId: "goals", params: { goalId: info.goalId } },
      });
    }
    return result;
  }

  async resolveAttention(input: {
    goalId: string;
    entryId: string;
    action?: "resolve" | "dismiss";
    resolution?: string;
  }): Promise<TrackerSnapshot> {
    return this.enqueueWrite(async () => {
      const target = this.resolveGoal(input.goalId);
      if (!target) throw new Error(`找不到目标 ${input.goalId}`);
      const all = (await this.store.readTimeline?.(target.id)) ?? [];
      const index = all.findIndex((entry) => entry.id === input.entryId);
      if (index < 0) throw new Error(`找不到评论 ${input.entryId}`);
      const targetEntry = all[index];
      if (targetEntry.kind !== "comment") throw new Error("系统活动记录无需确认。");

      const nowIso = this.now().toISOString();
      const action = input.action ?? "resolve";
      const label = input.resolution?.trim() || (action === "dismiss" ? "已忽略" : "已处理 ✓");
      all[index] = {
        ...targetEntry,
        attention: {
          kind: targetEntry.attention?.kind ?? "question",
          status: action === "dismiss" ? "dismissed" : "resolved",
          ...(targetEntry.attention?.requestId ? { requestId: targetEntry.attention.requestId } : {}),
          resolution: label,
          resolvedAt: nowIso,
          ...(targetEntry.attention?.resolvedByCommentId ? { resolvedByCommentId: targetEntry.attention.resolvedByCommentId } : {}),
        },
      };
      await this.store.writeTimeline?.(target.id, all);
      this.syncOpenAttentions(target, all);
      target.updatedAt = nowIso;
      await this.persist();
      return this.snapshot();
    });
  }

  async deleteComment(goalId: string, entryId: string): Promise<TrackerSnapshot> {
    return this.enqueueWrite(async () => {
      const target = this.resolveGoal(goalId);
      if (!target) throw new Error(`找不到目标 ${goalId}`);
      const all = (await this.store.readTimeline?.(target.id)) ?? [];
      const index = all.findIndex((entry) => entry.id === entryId);
      if (index < 0) throw new Error(`找不到评论 ${entryId}`);
      if (all[index].kind !== "comment") throw new Error("系统活动记录不可删除。");

      const remaining = [...all.slice(0, index), ...all.slice(index + 1)];
      await this.store.writeTimeline?.(target.id, remaining);

      const comments = remaining.filter((entry): entry is GoalCommentEntry => entry.kind === "comment");
      const lastComment = comments[comments.length - 1];
      const lastEntry = remaining[remaining.length - 1];
      target.commentCount = comments.length;
      target.lastCommentPreview = lastComment
        ? {
            authorLabel: lastComment.author.label,
            snippet: summarizeCommentSnippet(lastComment.body),
            at: lastComment.createdAt,
          }
        : null;
      target.lastActivityAt = lastEntry?.createdAt ?? null;
      this.syncOpenAttentions(target, remaining);
      target.updatedAt = this.now().toISOString();
      await this.persist();
      return this.snapshot();
    });
  }

  async archiveGoal(id: string, archived: boolean, actor: TimelineActor = HUMAN_ACTOR): Promise<TrackerSnapshot> {
    const affectedSessions: Array<{ serverId: string; agentId: string }> = [];
    const snap = await this.enqueueWrite(async () => {
      const target = this.resolveGoal(id);
      if (!target) throw new Error(`找不到目标 ${id}`);
      const nowIso = this.now().toISOString();
      const nowMs = this.now().getTime();
      const subtree = [target, ...getDescendants(this.goals, target.id, true)];
      for (const item of subtree) {
        for (const bs of item.sessions) {
          affectedSessions.push({ serverId: bs.serverId, agentId: bs.agentId });
        }
      }

      if (archived) {
        for (const item of subtree) {
          // Bank any active session durations before archiving
          for (const bs of item.sessions) {
            const key = boundSessionKey(bs);
            const startMs = this.activeTurnStarts.get(key);
            if (startMs !== undefined) {
              item.activeMs += Math.max(0, nowMs - startMs);
              this.activeTurnStarts.delete(key);
            }
          }
          item.archivedAt = nowIso;
          item.recovery.pendingCheck = null;
          item.updatedAt = nowIso;
        }
      } else {
        for (const item of subtree) {
          item.archivedAt = null;
          item.updatedAt = nowIso;
        }
        // If parent is still archived, detach restored root cleanly to top level
        if (target.parentId) {
          const parent = this.goals.find((g) => g.id === target.parentId);
          if (!parent || parent.archivedAt) target.parentId = null;
        }
      }

      await this.appendTimelineEntries(target, [
        this.makeActivity(target.id, { type: "archived", archived }, actor, nowIso),
      ]);
      await this.persist();
      return this.snapshot();
    });

    for (const s of affectedSessions) {
      this.syncAgentMetadataForSession(s.serverId, s.agentId);
    }
    return snap;
  }

  async removeGoal(id: string, cascade = false): Promise<TrackerSnapshot> {
    const detachedSessions: Array<{ serverId: string; agentId: string }> = [];
    const snap = await this.enqueueWrite(async () => {
      const target = this.resolveGoal(id);
      if (!target) return this.snapshot();

      const removedIds = new Set<string>([target.id]);
      if (cascade) {
        for (const d of getDescendants(this.goals, target.id, true)) removedIds.add(d.id);
      } else {
        for (const g of this.goals) {
          if (g.parentId === target.id) {
            g.parentId = target.parentId;
            g.updatedAt = this.now().toISOString();
          }
        }
      }

      for (const g of this.goals) {
        if (removedIds.has(g.id)) {
          for (const bs of g.sessions) {
            detachedSessions.push({ serverId: bs.serverId, agentId: bs.agentId });
          }
        }
      }

      this.goals = this.goals.filter((g) => !removedIds.has(g.id));
      for (const g of this.goals) {
        if (g.dependencies.some((dep) => removedIds.has(dep))) {
          g.dependencies = g.dependencies.filter((dep) => !removedIds.has(dep));
          g.updatedAt = this.now().toISOString();
        }
      }

      for (const removedId of removedIds) {
        await this.store.deleteTimeline?.(removedId);
      }

      await this.persist();
      return this.snapshot();
    });

    // Clear or re-point metadata tags on detached agents best-effort
    for (const s of detachedSessions) {
      this.syncAgentMetadataForSession(s.serverId, s.agentId);
    }
    return snap;
  }

  // ==========================================================================
  // Cross-Host Session Binding & Controls
  // ==========================================================================

  async bindSession(input: {
    goalId: string;
    serverId?: string;
    hostLabel?: string;
    agentId: string;
    workspaceId?: string | null;
    workspaceName?: string | null;
    title?: string;
    provider?: string;
    role?: BoundSessionRole;
    actor?: TimelineActor;
  }): Promise<TrackerSnapshot> {
    const serverId = input.serverId?.trim() || this.getSelfHostId();
    const hostLabel = input.hostLabel?.trim() || this.fleet?.getHostLabel(serverId) || this.getSelfHostLabel();
    const key = makeSessionKey(serverId, input.agentId);
    let resolvedGoalId = input.goalId;
    let resolvedGoalLabel: string | null = null;
    const autoBoundSessions: Array<{ serverId: string; agentId: string }> = [];

    const snap = await this.enqueueWrite(async () => {
      const target = this.resolveGoal(input.goalId);
      if (!target) throw new Error(`找不到目标 ${input.goalId}`);
      resolvedGoalId = target.id;
      resolvedGoalLabel = formatGoalComboboxLabel(target);
      const now = this.now();
      const nowIso = now.toISOString();
      const nowMs = now.getTime();
      const live = this.liveSessions.get(key);

      const nextBound: BoundSession = {
        serverId,
        hostLabel: live?.hostLabel || hostLabel,
        agentId: input.agentId,
        workspaceId: input.workspaceId ?? live?.workspaceId ?? null,
        workspaceName: input.workspaceName ?? live?.workspaceName ?? null,
        title: input.title ?? live?.title ?? "",
        provider: input.provider ?? live?.provider ?? "",
        role: input.role ?? "primary",
        ...(live?.parentSessionKey ? { parentSessionKey: live.parentSessionKey } : {}),
        boundAt: nowIso,
      };

      const existingIdx = target.sessions.findIndex((s) => boundSessionKey(s) === key);
      const isNewBinding = existingIdx < 0;
      if (existingIdx >= 0) {
        target.sessions[existingIdx] = {
          ...target.sessions[existingIdx],
          ...nextBound,
          boundAt: target.sessions[existingIdx].boundAt,
        };
      } else {
        target.sessions.push(nextBound);
      }

      // Explicitly binding an agent re-enables it (and, on fresh bind, its descendant subagents).
      const clearExcluded = new Set<string>([key]);
      if (isNewBinding) {
        for (const descKey of this.collectLiveDescendantKeys([key])) clearExcluded.add(descKey);
      }
      if (target.excludedSessions.length > 0) {
        target.excludedSessions = target.excludedSessions.filter((k) => !clearExcluded.has(k));
      }

      if (live && this.isSessionLiveInFlight(key)) {
        if (target.status === "todo") target.status = "in_progress";
        if (!target.startedAt) target.startedAt = nowIso;
        target.recovery.pendingCheck = null;
        if ((live.status === "running" || live.status === "initializing") && !this.activeTurnStarts.has(key)) {
          const parsed = live.turnStartedAt ? Date.parse(live.turnStartedAt) : NaN;
          this.activeTurnStarts.set(key, Number.isNaN(parsed) ? nowMs : parsed);
        }
      }

      const activities: GoalActivityEntry[] = [];
      if (isNewBinding) {
        this.clearDismissedError(target, serverId, input.agentId);
        activities.push(
          this.makeActivity(
            target.id,
            {
              type: "session_bound",
              serverId,
              agentId: input.agentId,
              sessionTitle: nextBound.title || nextBound.agentId.slice(0, 8),
              role: nextBound.role,
            },
            input.actor ?? HUMAN_ACTOR,
            nowIso,
          ),
        );
      }

      // Automatically bind all existing non-background descendant subagents of the bound agent.
      const subSync = this.syncGoalSubagentsInMemory(target, nowIso, nowMs, SYSTEM_ACTOR);
      activities.push(...subSync.activities);
      for (const s of subSync.added) {
        autoBoundSessions.push({ serverId: s.serverId, agentId: s.agentId });
      }

      if (activities.length > 0) {
        await this.appendTimelineEntries(target, activities);
      }

      target.updatedAt = nowIso;
      await this.persist();
      return this.snapshot();
    });

    void this.fleet?.setAgentGoalMetadata(serverId, input.agentId, resolvedGoalId, resolvedGoalLabel);
    for (const s of autoBoundSessions) {
      void this.fleet?.setAgentGoalMetadata(s.serverId, s.agentId, resolvedGoalId, resolvedGoalLabel);
    }
    return snap;
  }

  async unbindSession(
    goalId: string,
    agentId: string,
    serverIdInput?: string,
    actor: TimelineActor = HUMAN_ACTOR,
    options?: { skipMetadataSync?: boolean },
  ): Promise<TrackerSnapshot> {
    const detached: Array<{ serverId: string; agentId: string }> = [];
    const snap = await this.enqueueWrite(async () => {
      const target = this.resolveGoal(goalId);
      if (!target) return this.snapshot();

      const directRemoved: BoundSession[] = [];
      const remaining: BoundSession[] = [];
      for (const s of target.sessions) {
        if (s.agentId === agentId && (!serverIdInput || s.serverId === serverIdInput)) {
          directRemoved.push(s);
        } else {
          remaining.push(s);
        }
      }

      const removedKeys = new Set(directRemoved.map(boundSessionKey));
      let mutated = directRemoved.length > 0;

      // Cascade-remove auto-bound subagents whose parent chain only reached this goal via a removed session.
      const cascaded: BoundSession[] = [];
      if (directRemoved.length > 0) {
        const remainingMap = new Map(remaining.map((s) => [boundSessionKey(s), s]));
        const parentOf = (k: string): string | null =>
          remainingMap.get(k)?.parentSessionKey ?? this.liveSessions.get(k)?.parentSessionKey ?? null;

        let changed = true;
        while (changed) {
          changed = false;
          for (const [k, s] of [...remainingMap.entries()]) {
            if (s.role !== "subagent") continue;
            const visited = new Set<string>([k]);
            let cur = parentOf(k);
            let reachesRemoved = false;
            let reachesSurviving = false;
            while (cur && !visited.has(cur)) {
              visited.add(cur);
              if (removedKeys.has(cur)) {
                reachesRemoved = true;
                break;
              }
              if (remainingMap.has(cur)) {
                reachesSurviving = true;
                break;
              }
              cur = parentOf(cur);
            }
            if (reachesRemoved && !reachesSurviving) {
              remainingMap.delete(k);
              removedKeys.add(k);
              cascaded.push(s);
              changed = true;
            }
          }
        }
        target.sessions = [...remainingMap.values()];
      }

      // If the user explicitly unbound a subagent while an ancestor remains bound to this goal,
      // record it in excludedSessions so auto-binding respects the user's opt-out.
      const remainingKeys = new Set(target.sessions.map(boundSessionKey));
      const remainingDescendants = this.collectLiveDescendantKeys(remainingKeys);
      const isUnderRemaining = (k: string, explicitParent?: string | null): boolean => {
        if (remainingDescendants.has(k)) return true;
        const visited = new Set<string>([k]);
        let cur = explicitParent ?? this.liveSessions.get(k)?.parentSessionKey ?? null;
        while (cur && !visited.has(cur)) {
          visited.add(cur);
          if (remainingKeys.has(cur)) return true;
          cur = this.liveSessions.get(cur)?.parentSessionKey ?? null;
        }
        return false;
      };

      for (const s of directRemoved) {
        const k = boundSessionKey(s);
        if (isUnderRemaining(k, s.parentSessionKey) && !target.excludedSessions.includes(k)) {
          target.excludedSessions.push(k);
          mutated = true;
        }
      }

      // Also support unbinding a live-resolved (not yet persisted) subagent.
      if (directRemoved.length === 0) {
        const fallbackKey = makeSessionKey(serverIdInput || this.getSelfHostId(), agentId);
        if (isUnderRemaining(fallbackKey) && !target.excludedSessions.includes(fallbackKey)) {
          target.excludedSessions.push(fallbackKey);
          mutated = true;
        }
      }

      const allRemoved = [...directRemoved, ...cascaded];
      for (const s of allRemoved) {
        detached.push({ serverId: s.serverId, agentId: s.agentId });
        this.clearDismissedError(target, s.serverId, s.agentId);
      }

      if (mutated) {
        const nowIso = this.now().toISOString();
        if (allRemoved.length > 0) {
          await this.appendTimelineEntries(
            target,
            allRemoved.map((session) =>
              this.makeActivity(
                target.id,
                {
                  type: "session_unbound",
                  serverId: session.serverId,
                  agentId: session.agentId,
                  sessionTitle: session.title || session.agentId.slice(0, 8),
                },
                actor,
                nowIso,
              ),
            ),
          );
        }
        target.updatedAt = nowIso;
        await this.persist();
      }
      return this.snapshot();
    });

    if (!options?.skipMetadataSync) {
      const targetsToClear =
        detached.length > 0 ? detached : [{ serverId: serverIdInput || this.getSelfHostId(), agentId }];
      for (const s of targetsToClear) {
        this.syncAgentMetadataForSession(s.serverId, s.agentId);
      }
    }
    return snap;
  }

  async approvePermission(serverId: string, agentId: string, requestId?: string): Promise<TrackerSnapshot> {
    if (!this.fleet) throw new Error("Fleet 不可用，无法执行跨主机审批。");
    await this.fleet.approvePermission(serverId, agentId, requestId);
    await this.onPermissionAfter(serverId, agentId);
    return this.snapshot();
  }

  async resumeSession(goalId: string, serverId: string, agentId: string, customPrompt?: string): Promise<TrackerSnapshot> {
    if (!this.fleet) throw new Error("Fleet 不可用，无法恢复会话。");
    const target = this.resolveGoal(goalId);
    if (!target) throw new Error(`找不到目标 ${goalId}`);

    const idRef = target.identifier ? `${target.identifier} / ${target.id}` : target.id;
    const prompt =
      customPrompt?.trim() ||
      `请继续推进 Issue「${target.title}」(${idRef})。${target.tasks.some((task) => makeSessionKey(task.serverId, task.agentId) === makeSessionKey(serverId, agentId) && task.attentionAt && !task.acknowledgedAt) ? "请先调用 `issue_list` 检查后台计算状态和结果，避免重复启动仍在运行或已完成的计算。" : ""}推进过程中的关键结论、卡点或交接说明请用 \`issue_comment\` 记录；完成后请调用 \`issue_save\` 将状态更新为 \`in_review\`（待人审）或 \`done\`（已完成），并同步最新进度。`;

    await this.fleet.sendPrompt(serverId, agentId, prompt);
    await this.enqueueWrite(async () => {
      const current = this.resolveGoal(target.id);
      if (current && this.clearDismissedError(current, serverId, agentId)) {
        await this.store.write(this.goals, this.nextIssueNumber);
      }
    });
    await this.patchGoal({
      id: target.id,
      status: target.status === "in_review" || target.status === "todo" ? "in_progress" : target.status,
      clearPendingCheck: true,
    });
    return this.snapshot();
  }

  async dispatchSession(input: {
    goalId: string;
    serverId?: string;
    workspaceId?: string;
    provider?: string;
    prompt?: string;
  }): Promise<TrackerSnapshot> {
    if (!this.fleet) throw new Error("Fleet 不可用，无法派发新会话。");
    const target = this.resolveGoal(input.goalId);
    if (!target) throw new Error(`找不到目标 ${input.goalId}`);

    const recentComments = await this.getRecentComments(target.id, 5);
    const idRef = target.identifier ? `${target.identifier} / ${target.id}` : target.id;
    const prompt =
      input.prompt?.trim() ||
      [
        `请推进目标「${target.title}」(${idRef})。`,
        target.labels.length ? `标签：${target.labels.map((label) => `#${label}`).join(" ")}` : "",
        target.description ? `背景与要求：${target.description}` : "",
        target.dueAt ? `截止日期：${target.dueAt}` : "",
        ...formatKeyResults(target),
        target.keyResults.length ? "KR 是可验证的结果，不是子任务完成率；请在验证后更新 keyResults 的 currentValue 或 boolean completed，并保留其他 KR。" : "",
        recentComments.length
          ? `最近讨论记录：\n${recentComments.map((c) => `- [${c.author.label}] ${summarizeCommentSnippet(c.body)}`).join("\n")}`
          : "",
        `推进过程中请优先使用 \`issue_comment\` 记录阶段进展、验证结论、卡点或交接备注（不要反复覆盖原描述），按需调用 \`issue_save\` 更新 progress；达到可验收状态时标记 \`status: "in_review"\` 或完成后标记 \`status: "done"\`。`,
      ]
        .filter(Boolean)
        .join("\n");

    const spawned = await this.fleet.dispatchSession({
      serverId: input.serverId,
      workspaceId: input.workspaceId,
      provider: input.provider,
      title: target.title,
      prompt,
      goalId: target.id,
    });

    await this.bindSession({
      goalId: target.id,
      serverId: spawned.serverId,
      hostLabel: spawned.hostLabel,
      agentId: spawned.agentId,
      workspaceId: spawned.workspaceId,
      workspaceName: spawned.workspaceName,
      title: spawned.title,
      provider: spawned.provider,
      role: "primary",
    });

    await this.patchGoal({
      id: target.id,
      status: "in_progress",
      clearPendingCheck: true,
    });

    return this.snapshot();
  }

  // ==========================================================================
  // Automatic Subagent Inheritance (Same-Host & Cross-Host!)
  // ==========================================================================

  async handleSubagentDiscovered(agent: {
    serverId: string;
    hostLabel?: string;
    agentId: string;
    workspaceId?: string | null;
    workspaceName?: string | null;
    title?: string | null;
    provider?: string;
    parentSessionKey: string | null;
    background?: boolean;
    status?: LiveSession["status"];
  }): Promise<Goal[]> {
    if (agent.background || !agent.parentSessionKey) return [];
    const childKey = makeSessionKey(agent.serverId, agent.agentId);
    const now = this.now();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const prev = this.liveSessions.get(childKey);
    const hostLabel = agent.hostLabel || prev?.hostLabel || this.fleet?.getHostLabel(agent.serverId) || this.getSelfHostLabel();
    const nextAgentTitle = agent.title?.trim() || prev?.agentTitle || null;
    const nextProvider = agent.provider || prev?.provider || "";
    const resolvedTitle = resolveSessionDisplayTitle({
      workspaceTitle: prev?.workspaceTitle,
      agentTitle: nextAgentTitle,
      workspaceName: agent.workspaceName ?? prev?.workspaceName ?? null,
      isSubagent: true,
      provider: nextProvider,
      agentId: agent.agentId,
    });

    this.liveSessions.set(childKey, {
      key: childKey,
      serverId: agent.serverId,
      hostLabel,
      hostOnline: true,
      agentId: agent.agentId,
      workspaceId: agent.workspaceId ?? prev?.workspaceId ?? null,
      workspaceName: agent.workspaceName ?? prev?.workspaceName ?? null,
      workspaceTitle: prev?.workspaceTitle ?? null,
      agentTitle: nextAgentTitle,
      branch: prev?.branch ?? null,
      title: resolvedTitle,
      provider: nextProvider,
      status: prev?.status ?? agent.status ?? "idle",
      requiresAttention: prev?.requiresAttention ?? false,
      attentionReason: prev?.attentionReason ?? null,
      attentionTimestamp: prev?.attentionTimestamp ?? null,
      pendingPermissionId: prev?.pendingPermissionId ?? null,
      pendingPermissionTitle: prev?.pendingPermissionTitle ?? null,
      turnStartedAt: prev?.turnStartedAt ?? null,
      lastActivityAt: prev?.lastActivityAt ?? nowIso,
      lastError: prev?.lastError ?? null,
      lastUserMessage: prev?.lastUserMessage ?? null,
      lastUserMessageAt: prev?.lastUserMessageAt ?? null,
      lastSummary: prev?.lastSummary ?? null,
      parentSessionKey: agent.parentSessionKey,
      background: false,
    });

    const boundMetadataTargets: Array<{ serverId: string; agentId: string; goalId: string }> = [];
    const affected = await this.enqueueWrite(async (): Promise<Goal[]> => {
      const updatedGoals: Goal[] = [];
      let dirty = false;
      for (const g of this.goals) {
        if (g.archivedAt || g.status === "done" || g.sessions.length === 0) continue;
        const { added, activities } = this.syncGoalSubagentsInMemory(g, nowIso, nowMs, SYSTEM_ACTOR);
        if (added.length > 0) {
          await this.appendTimelineEntries(g, activities);
          g.updatedAt = nowIso;
          dirty = true;
          updatedGoals.push(structuredClone(g));
          for (const s of added) {
            boundMetadataTargets.push({ serverId: s.serverId, agentId: s.agentId, goalId: g.id });
          }
        }
      }
      if (dirty) await this.persist();
      return updatedGoals;
    });

    for (const item of boundMetadataTargets) {
      void this.fleet?.setAgentGoalMetadata(item.serverId, item.agentId, item.goalId);
    }
    return affected;
  }

  // ==========================================================================
  // Multi-Host Live Sync + Lifecycle Hooks + Auto-Recovery & Notifications
  // ==========================================================================

  async syncFleet(paseo?: PaseoApi): Promise<TrackerSnapshot> {
    if (this.disposed || !this.fleet) return this.snapshot();
    try {
      const prevSessions = new Map(this.liveSessions);
      const previousLive = Object.fromEntries(prevSessions);
      const heartbeatSessionKeys = new Set(this.goals.filter((goal) => !goal.archivedAt && goal.status !== "done" && goal.status !== "in_review")
        .flatMap((goal) => getEffectiveBoundSessions(goal, previousLive).map(boundSessionKey)));
      const { selfHost, hosts, discovered = [], liveSessions } = await this.fleet.syncAllHosts(paseo, heartbeatSessionKeys);
      if (this.disposed) return this.snapshot();
      this.selfHost = selfHost;
      this.hosts = hosts;

      const onlineHosts = new Set(hosts.filter((h) => h.self || h.status === "online").map((h) => h.serverId));
      const nowMs = this.now().getTime();
      const nowIso = this.now().toISOString();

      for (const h of hosts) {
        if (h.self || h.status === "online") {
          this.hostOfflineSince.delete(h.serverId);
          for (const ep of [...this.notifiedOfflineEpisodes]) {
            if (ep.endsWith(`::${h.serverId}`)) this.notifiedOfflineEpisodes.delete(ep);
          }
        } else if (!this.hostOfflineSince.has(h.serverId)) {
          this.hostOfflineSince.set(h.serverId, nowMs);
        }
      }
      // A hook can start/finish a local turn or request permission while fleet
      // IO is pending. Its newer record takes precedence over that stale reply.
      const localChanges = new Map<string, LiveSession>();
      for (const [key, current] of this.liveSessions) {
        if (current !== prevSessions.get(key) && (current.serverId === selfHost.serverId || current.serverId === "local")) {
          const currentKey = makeSessionKey(selfHost.serverId, current.agentId);
          localChanges.set(currentKey, { ...current, key: currentKey, serverId: selfHost.serverId });
        }
      }

      // Merge discovered live sessions & preserve local turn starts / offline states
      const nextMap = new Map<string, LiveSession>();
      for (const [key, remote] of Object.entries(liveSessions)) {
        const fresh = localChanges.get(key) ?? remote;
        const prev = prevSessions.get(key);
        const turnStartedAt =
          fresh.status === "running" || fresh.status === "initializing"
            ? fresh.turnStartedAt ?? prev?.turnStartedAt ?? nowIso
            : null;
        const isError = fresh.status === "error" || fresh.attentionReason === "error";
        const heartbeatObservation = (Date.parse(fresh.nativeHeartbeatsObservedAt ?? "") || 0) >=
          (Date.parse(remote.nativeHeartbeatsObservedAt ?? "") || 0) ? fresh : remote;
        const backgroundWorkObservation = (Date.parse(fresh.backgroundWorkObservedAt ?? "") || 0) >=
          (Date.parse(remote.backgroundWorkObservedAt ?? "") || 0) ? fresh : remote;
        nextMap.set(key, {
          ...fresh,
          workspaceName: remote.workspaceName ?? fresh.workspaceName ?? prev?.workspaceName ?? null,
          workspaceTitle: remote.workspaceTitle ?? fresh.workspaceTitle ?? prev?.workspaceTitle ?? null,
          agentTitle: remote.agentTitle ?? fresh.agentTitle ?? prev?.agentTitle ?? null,
          title: remote.title || fresh.title,
          branch: fresh.branch ?? remote.branch ?? prev?.branch ?? null,
          turnStartedAt,
          attentionTimestamp: isError
            ? fresh.attentionTimestamp ?? remote.attentionTimestamp ?? prev?.attentionTimestamp ?? null
            : fresh.attentionTimestamp ?? remote.attentionTimestamp ?? null,
          lastError: isError
            ? fresh.lastError ?? remote.lastError ?? prev?.lastError ?? null
            : null,
          lastUserMessage: fresh.lastUserMessage ?? remote.lastUserMessage ?? prev?.lastUserMessage ?? null,
          lastUserMessageAt: fresh.lastUserMessageAt ?? remote.lastUserMessageAt ?? prev?.lastUserMessageAt ?? null,
          lastSummary: prev?.lastSummary ?? fresh.lastSummary,
          parentSessionKey: remote.parentSessionKey ?? fresh.parentSessionKey ?? prev?.parentSessionKey ?? null,
          background: remote.background ?? fresh.background ?? prev?.background ?? false,
          nativeHeartbeats: heartbeatObservation.nativeHeartbeats ?? [],
          nativeHeartbeatsObservedAt: heartbeatObservation.nativeHeartbeatsObservedAt ?? null,
          backgroundWork: backgroundWorkObservation.backgroundWork ?? [],
          backgroundWorkObservedAt: backgroundWorkObservation.backgroundWorkObservedAt ?? null,
        });

        if (fresh.status === "running" || fresh.status === "initializing") {
          if (!this.activeTurnStarts.has(key)) {
            const parsed = turnStartedAt ? Date.parse(turnStartedAt) : NaN;
            this.activeTurnStarts.set(key, Number.isNaN(parsed) ? nowMs : parsed);
          }
        }
      }
      for (const [key, current] of localChanges) {
        if (!nextMap.has(key)) nextMap.set(key, current);
      }

      // Keep offline-host bound sessions visibly marked as hostOnline: false
      for (const [key, prev] of prevSessions.entries()) {
        if (!nextMap.has(key) && !onlineHosts.has(prev.serverId)) {
          nextMap.set(key, { ...prev, hostOnline: false, status: "idle", turnStartedAt: null });
          this.activeTurnStarts.delete(key);
          if (!this.hostOfflineSince.has(prev.serverId)) {
            this.hostOfflineSince.set(prev.serverId, nowMs);
          }
        }
      }
      // Also track remote sessions explicitly marked hostOnline: false in liveSessions
      for (const live of nextMap.values()) {
        if (!live.hostOnline && !onlineHosts.has(live.serverId) && !this.hostOfflineSince.has(live.serverId)) {
          this.hostOfflineSince.set(live.serverId, nowMs);
        }
      }

      this.liveSessions = nextMap;

      // Sync bound metadata & detect remote host transitions (running -> idle/error/closed, idle -> closed)
      const remoteEndedEvents: Array<{ session: LiveSession; outcome: "completed" | "failed" | "closed" }> = [];
      let dirty = false;

      for (const [key, prev] of prevSessions.entries()) {
        if (prev.serverId === selfHost.serverId) continue; // Local host handled directly by hooks
        const curr = nextMap.get(key);
        const wasRunning = prev.status === "running" || prev.status === "initializing";
        const wasError = prev.status === "error" || prev.attentionReason === "error";
        const wasClosed = prev.status === "closed";
        const isError = Boolean(curr && curr.hostOnline && (curr.status === "error" || curr.attentionReason === "error"));
        if (wasRunning && curr && curr.hostOnline && curr.status !== "running" && curr.status !== "initializing") {
          const outcome = isError ? "failed" : curr.status === "closed" ? "closed" : "completed";
          remoteEndedEvents.push({ session: curr, outcome });
        } else if (!wasClosed && curr && curr.hostOnline && curr.status === "closed") {
          remoteEndedEvents.push({ session: curr, outcome: "closed" });
        } else if (!wasError && isError && curr) {
          remoteEndedEvents.push({ session: curr, outcome: "failed" });
        }
      }

      const normalizeLocalKey = (sessionKey: string): string =>
        selfHost.serverId !== "local" && sessionKey.startsWith("local:")
          ? `${selfHost.serverId}:${sessionKey.slice(6)}`
          : sessionKey;
      const autoBoundMetadataTargets: Array<{ serverId: string; agentId: string; goalId: string; goalLabel: string }> = [];

      await this.enqueueWrite(async () => {
        for (const g of this.goals) {
          for (const task of g.tasks) {
            if (task.serverId === "local" && selfHost.serverId !== "local") {
              task.serverId = selfHost.serverId;
              dirty = true;
            }
          }
          if (g.excludedSessions.length > 0 && selfHost.serverId !== "local") {
            const normalizedExcluded = g.excludedSessions.map(normalizeLocalKey);
            if (normalizedExcluded.some((k, idx) => k !== g.excludedSessions[idx])) {
              g.excludedSessions = [...new Set(normalizedExcluded)];
              dirty = true;
            }
          }
          if (selfHost.serverId !== "local" && g.recovery.dismissedErrors) {
            for (const [dKey, dVal] of Object.entries(g.recovery.dismissedErrors)) {
              if (dKey.startsWith("local:")) {
                const nextKey = `${selfHost.serverId}:${dKey.slice(6)}`;
                delete g.recovery.dismissedErrors[dKey];
                g.recovery.dismissedErrors[nextKey] = dVal;
                dirty = true;
              }
            }
          }
          if (g.recovery.dismissedErrors) {
            for (const dKey of Object.keys(g.recovery.dismissedErrors)) {
              const live = this.liveSessions.get(dKey);
              if (live && live.hostOnline && !isLiveSessionError(live)) {
                delete g.recovery.dismissedErrors[dKey];
                dirty = true;
              }
            }
          }
          for (const bs of g.sessions) {
            if (bs.serverId === "local" && selfHost.serverId !== "local") {
              bs.serverId = selfHost.serverId;
              dirty = true;
            }
            if (bs.parentSessionKey && selfHost.serverId !== "local") {
              const normalizedParent = normalizeLocalKey(bs.parentSessionKey);
              if (normalizedParent !== bs.parentSessionKey) {
                bs.parentSessionKey = normalizedParent;
                dirty = true;
              }
            }
            const live = this.liveSessions.get(boundSessionKey(bs));
            if (!live) continue;
            if (live.parentSessionKey && bs.parentSessionKey !== live.parentSessionKey) {
              bs.parentSessionKey = live.parentSessionKey;
              dirty = true;
            }
            if (live.title && bs.title !== live.title) {
              bs.title = live.title;
              dirty = true;
            }
            if (live.hostLabel && bs.hostLabel !== live.hostLabel) {
              bs.hostLabel = live.hostLabel;
              dirty = true;
            }
            if (live.workspaceName && bs.workspaceName !== live.workspaceName) {
              bs.workspaceName = live.workspaceName;
              dirty = true;
            }
          }

          if (!g.archivedAt && g.status !== "done" && g.sessions.length > 0) {
            const subSync = this.syncGoalSubagentsInMemory(g, nowIso, nowMs, SYSTEM_ACTOR);
            if (subSync.added.length > 0) {
              await this.appendTimelineEntries(g, subSync.activities);
              g.updatedAt = nowIso;
              dirty = true;
              for (const s of subSync.added) {
                autoBoundMetadataTargets.push({
                  serverId: s.serverId,
                  agentId: s.agentId,
                  goalId: g.id,
                  goalLabel: formatGoalComboboxLabel(g),
                });
              }
            }
            if (g.sessions.some((bs) => this.isSessionLiveInFlight(boundSessionKey(bs)))) {
              if (g.status === "todo") {
                g.status = "in_progress";
                g.startedAt = g.startedAt ?? nowIso;
                dirty = true;
              }
              if (
                g.recovery.pendingCheck?.reason === "session_completed_unfinished" ||
                g.recovery.pendingCheck?.reason === "session_closed" ||
                g.recovery.pendingCheck?.reason === "subagent_stalled" ||
                g.recovery.pendingCheck?.reason === "subagent_failed"
              ) {
                g.recovery.pendingCheck = null;
                dirty = true;
              }
            }
          }
        }

        // Scheme B federation: merge locally-observed remote computations reported by worker paseo-goal instances.
        for (const d of discovered) {
          if (d.serverId === selfHost.serverId) continue;
          const observations = parseObservedComputations(d.metadata);
          if (observations.length === 0) continue;
          for (const obs of observations) {
            if (!isBindingForHost(obs.hubServerId, selfHost.serverId)) continue;
            const target = this.resolveGoal(obs.goalId);
            if (!target || target.archivedAt || target.status === "done" || target.status === "in_review") continue;
            const sessionBound = target.sessions.some((s) => this.matchesBoundSession(s, d.serverId, d.agentId));
            if (!sessionBound) continue;

            const existing = target.tasks.find((t) => t.id === obs.id);
            const live = this.liveSessions.get(makeSessionKey(d.serverId, d.agentId));
            if (existing) {
              if (existing.serverId !== d.serverId || existing.agentId !== d.agentId) continue;
              const prevStatus = existing.status;
              const before = JSON.stringify(existing);
              existing.title = obs.title;
              existing.status = obs.status;
              existing.stalledReason = obs.stalledReason;
              existing.progress = obs.progress;
              existing.message = obs.message;
              existing.staleAfterMs = obs.staleAfterMs;
              existing.progressStaleAfterMs = obs.progressStaleAfterMs;
              existing.startedAt = obs.startedAt;
              existing.estimatedCompletionAt = obs.estimatedCompletionAt;
              existing.lastHeartbeatAt = obs.lastHeartbeatAt;
              existing.lastProgressAt = obs.lastProgressAt;
              existing.observedByRemote = true;
              if (obs.status === "running") {
                existing.attentionAt = null;
                existing.handledAt = null;
                existing.acknowledgedAt = null;
              } else if (obs.status !== prevStatus || !existing.attentionAt) {
                existing.attentionAt = obs.attentionAt ?? nowIso;
                existing.handledAt = null;
                existing.acknowledgedAt = null;
                if (obs.status !== prevStatus) {
                  await this.appendTimelineEntries(target, [
                    this.makeActivity(
                      target.id,
                      {
                        type: "computation_event",
                        taskId: existing.id,
                        taskTitle: existing.title,
                        status: existing.status,
                        progress: existing.progress,
                        message: existing.message,
                      },
                      SYSTEM_ACTOR,
                      existing.attentionAt,
                    ),
                  ]);
                }
              }
              if (before !== JSON.stringify(existing)) {
                existing.updatedAt = obs.updatedAt;
                target.updatedAt = nowIso;
                dirty = true;
              }
            } else if (target.tasks.length < 50) {
              const nextTask: ComputationTask = {
                id: obs.id,
                serverId: d.serverId,
                agentId: d.agentId,
                title: obs.title,
                progressPath: "",
                pid: null,
                staleAfterMs: obs.staleAfterMs,
                progressStaleAfterMs: obs.progressStaleAfterMs,
                status: obs.status,
                stalledReason: obs.stalledReason,
                progress: obs.progress,
                message: obs.message,
                createdAt: obs.createdAt,
                updatedAt: obs.updatedAt,
                startedAt: obs.startedAt,
                estimatedCompletionAt: obs.estimatedCompletionAt,
                lastHeartbeatAt: obs.lastHeartbeatAt,
                lastProgressAt: obs.lastProgressAt,
                attentionAt: obs.status === "running" ? null : (obs.attentionAt ?? nowIso),
                handledAt: null,
                acknowledgedAt: null,
                lastAgentTurnAt: live?.turnStartedAt ?? null,
                observedByRemote: true,
              };
              target.tasks.push(nextTask);
              if (target.status === "todo") target.status = "in_progress";
              target.startedAt ??= nowIso;
              if (nextTask.status !== "running" && nextTask.attentionAt) {
                await this.appendTimelineEntries(target, [
                  this.makeActivity(
                    target.id,
                    {
                      type: "computation_event",
                      taskId: nextTask.id,
                      taskTitle: nextTask.title,
                      status: nextTask.status,
                      progress: nextTask.progress,
                      message: nextTask.message,
                    },
                    SYSTEM_ACTOR,
                    nextTask.attentionAt,
                  ),
                ]);
              }
              target.updatedAt = nowIso;
              dirty = true;
            }
          }
        }
        if (dirty) await this.store.write(this.goals, this.nextIssueNumber);
      });

      for (const item of autoBoundMetadataTargets) {
        void this.fleet?.setAgentGoalMetadata(item.serverId, item.agentId, item.goalId, item.goalLabel);
      }

      // Process pending bind / switch / unbind intents written from composer controls (local or remote).
      for (const d of discovered) {
        if (d.background) continue;
        const intent = parseAgentPendingBindingIntent(d.metadata);
        if (!intent) {
          // Backfill missing metadata for already-bound agents so the composer shows their bound Issue.
          if (!parseAgentGoalBinding(d.metadata)) {
            const existingBound = this.findGoalsForSession(d.serverId, d.agentId);
            if (existingBound.length > 0) {
              const primary = existingBound[0];
              void this.fleet?.setAgentGoalMetadata(
                d.serverId,
                d.agentId,
                primary.id,
                formatGoalComboboxLabel(primary),
              );
            }
          }
          continue;
        }

        const pendingKey = `${d.serverId}:${d.agentId}:${
          intent.nonce ?? `${intent.action}:${intent.goalId ?? ""}:${intent.previousGoalId ?? ""}`
        }`;
        if (this.consumedPendingBinds.has(pendingKey)) continue;

        if (intent.action === "unbind") {
          if (!isBindingForHost(intent.previousHubServerId, selfHost.serverId)) continue;
          this.consumedPendingBinds.add(pendingKey);
          if (this.consumedPendingBinds.size > 500) {
            const oldest = this.consumedPendingBinds.values().next().value;
            if (oldest !== undefined) this.consumedPendingBinds.delete(oldest);
          }
          try {
            if (intent.previousGoalId) {
              await this.unbindSession(intent.previousGoalId, d.agentId, d.serverId);
            } else {
              const currentlyBound = this.findGoalsForSession(d.serverId, d.agentId);
              if (currentlyBound.length === 0) {
                void this.fleet?.setAgentGoalMetadata(d.serverId, d.agentId, null);
              } else {
                for (const g of currentlyBound) {
                  await this.unbindSession(g.id, d.agentId, d.serverId);
                }
              }
            }
          } catch {
            // Best-effort unbind; never abort fleet sync
          }
          continue;
        }

        const ownsPrevious =
          Boolean(intent.previousGoalId) &&
          intent.previousGoalId !== intent.goalId &&
          isBindingForHost(intent.previousHubServerId, selfHost.serverId);
        const ownsTarget = Boolean(intent.goalId) && isBindingForHost(intent.hubServerId, selfHost.serverId);
        if (!ownsPrevious && !ownsTarget) continue;

        this.consumedPendingBinds.add(pendingKey);
        if (this.consumedPendingBinds.size > 500) {
          const oldest = this.consumedPendingBinds.values().next().value;
          if (oldest !== undefined) this.consumedPendingBinds.delete(oldest);
        }

        if (ownsPrevious && intent.previousGoalId) {
          try {
            await this.unbindSession(intent.previousGoalId, d.agentId, d.serverId, HUMAN_ACTOR, {
              skipMetadataSync: true,
            });
          } catch {
            // Best-effort switch unbind
          }
        }

        if (ownsTarget && intent.goalId) {
          const target = this.resolveGoal(intent.goalId);
          if (!target || target.archivedAt) {
            void this.fleet?.setAgentGoalMetadata(d.serverId, d.agentId, null);
            continue;
          }
          const sessionKey = makeSessionKey(d.serverId, d.agentId);
          if (target.sessions.some((s) => boundSessionKey(s) === sessionKey)) {
            void this.fleet?.setAgentGoalMetadata(
              d.serverId,
              d.agentId,
              target.id,
              formatGoalComboboxLabel(target),
            );
            continue;
          }
          try {
            await this.bindSession({
              goalId: target.id,
              serverId: d.serverId,
              hostLabel: d.hostLabel,
              agentId: d.agentId,
              workspaceId: d.workspaceId,
              workspaceName: d.workspaceName,
              title: d.title,
              provider: d.provider,
            });
          } catch {
            // Best-effort auto-bind; never abort fleet sync
          }
        }
      }

      // Process remote-host ended sessions through the exact same recovery/notification pipeline
      for (const ev of remoteEndedEvents) {
        if (ev.outcome === "closed") {
          await this.onSessionClosed(ev.session.serverId, ev.session.agentId, false);
        } else {
          await this.onTurnAfter(
            {
              serverId: ev.session.serverId,
              id: ev.session.agentId,
              workspaceId: ev.session.workspaceId,
              title: ev.session.title,
              provider: ev.session.provider,
              parentSessionKey: ev.session.parentSessionKey,
              background: ev.session.background,
              nativeHeartbeats: ev.session.nativeHeartbeats,
              nativeHeartbeatsObservedAt: ev.session.nativeHeartbeatsObservedAt,
              backgroundWork: ev.session.backgroundWork,
              backgroundWorkObservedAt: ev.session.backgroundWorkObservedAt,
            },
            ev.outcome,
            ev.outcome === "failed" ? (ev.session.lastError ?? null) : null,
          );
        }
      }

      await this.reconcileInterruptions();
      this.emit();
    } catch (err) {
      if (this.disposed) return this.snapshot();
      this.lastError = err instanceof Error ? err.message : String(err);
      this.emit();
    }
    return this.snapshot();
  }

  async onTurnBefore(agent: {
    serverId?: string;
    id: string;
    workspaceId?: string | null;
    title?: string | null;
    provider?: string;
    parentSessionKey?: string | null;
    background?: boolean;
  }): Promise<void> {
    const serverId = agent.serverId || this.getSelfHostId();
    const key = makeSessionKey(serverId, agent.id);
    const now = this.now();
    const nowIso = now.toISOString();
    const nowMs = now.getTime();
    const hostLabel = this.fleet?.getHostLabel(serverId) || this.getSelfHostLabel();

    this.activeTurnStarts.set(key, nowMs);
    for (const [anchorKey, anchor] of this.subagentIdleAnchors.entries()) {
      if (anchor.parentKey === key || anchor.subagentKey === key || (agent.parentSessionKey && anchor.parentKey === agent.parentSessionKey)) {
        this.subagentIdleAnchors.delete(anchorKey);
      }
    }
    const prev = this.liveSessions.get(key);
    const nextParentKey = agent.parentSessionKey ?? prev?.parentSessionKey ?? null;
    const nextBackground = agent.background ?? prev?.background ?? false;
    const nextAgentTitle = agent.title?.trim() || prev?.agentTitle || null;
    const nextProvider = agent.provider || prev?.provider || "";
    const resolvedTitle =
      !nextParentKey && prev?.workspaceTitle
        ? prev.title ||
          resolveSessionDisplayTitle({
            workspaceTitle: prev.workspaceTitle,
            agentTitle: nextAgentTitle,
            workspaceName: prev.workspaceName,
            provider: nextProvider,
            agentId: agent.id,
          })
        : resolveSessionDisplayTitle({
            workspaceTitle: prev?.workspaceTitle,
            agentTitle: nextAgentTitle,
            workspaceName: prev?.workspaceName,
            isSubagent: nextParentKey !== null,
            provider: nextProvider,
            agentId: agent.id,
          });
    this.liveSessions.set(key, {
      key,
      serverId,
      hostLabel: prev?.hostLabel || hostLabel,
      hostOnline: true,
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? prev?.workspaceId ?? null,
      workspaceName: prev?.workspaceName ?? null,
      workspaceTitle: prev?.workspaceTitle ?? null,
      agentTitle: nextAgentTitle,
      branch: prev?.branch ?? null,
      title: resolvedTitle,
      provider: nextProvider,
      status: "running",
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      pendingPermissionId: null,
      pendingPermissionTitle: null,
      turnStartedAt: nowIso,
      lastActivityAt: nowIso,
      lastError: null,
      lastUserMessage: prev?.lastUserMessage ?? null,
      lastUserMessageAt: nowIso,
      lastSummary: prev?.lastSummary ?? null,
      parentSessionKey: nextParentKey,
      background: nextBackground,
      nativeHeartbeats: prev?.nativeHeartbeats,
      nativeHeartbeatsObservedAt: prev?.nativeHeartbeatsObservedAt,
      backgroundWork: prev?.backgroundWork,
      backgroundWorkObservedAt: prev?.backgroundWorkObservedAt,
    });

    const autoBoundMetadataTargets: Array<{ serverId: string; agentId: string; goalId: string }> = [];
    await this.enqueueWrite(async () => {
      let dirty = false;
      for (const g of this.goals) {
        if (g.archivedAt) continue;
        if (nextParentKey && !nextBackground && g.status !== "done" && g.sessions.length > 0) {
          const subSync = this.syncGoalSubagentsInMemory(g, nowIso, nowMs, SYSTEM_ACTOR);
          if (subSync.added.length > 0) {
            await this.appendTimelineEntries(g, subSync.activities);
            g.updatedAt = nowIso;
            dirty = true;
            for (const s of subSync.added) {
              autoBoundMetadataTargets.push({ serverId: s.serverId, agentId: s.agentId, goalId: g.id });
            }
          }
        }
        if (g.sessions.some((s) => this.matchesBoundSession(s, serverId, agent.id))) {
          if (this.clearDismissedError(g, serverId, agent.id)) dirty = true;
          for (const task of g.tasks) {
            if (makeSessionKey(task.serverId, task.agentId) === key) {
              task.lastAgentTurnAt = nowIso;
              if (task.attentionAt && !task.acknowledgedAt) task.acknowledgedAt = nowIso;
              dirty = true;
            }
          }
          if (g.status === "todo") {
            g.status = "in_progress";
            dirty = true;
          }
          if (!g.startedAt) {
            g.startedAt = nowIso;
            dirty = true;
          }
          if (g.recovery.pendingCheck) {
            g.recovery.pendingCheck = null;
            dirty = true;
          }
          if (dirty) g.updatedAt = nowIso;
        }
      }
      if (dirty) await this.store.write(this.goals, this.nextIssueNumber);
    });
    for (const item of autoBoundMetadataTargets) {
      void this.fleet?.setAgentGoalMetadata(item.serverId, item.agentId, item.goalId);
    }
    this.emit();
  }

  async onTurnAfter(
    agent: {
      serverId?: string;
      id: string;
      workspaceId?: string | null;
      title?: string | null;
      provider?: string;
      parentSessionKey?: string | null;
      background?: boolean;
      nativeHeartbeats?: NativeHeartbeat[];
      nativeHeartbeatsObservedAt?: string | null;
      backgroundWork?: BackgroundWorkItem[];
      backgroundWorkObservedAt?: string | null;
    },
    outcome: "completed" | "failed" | "canceled",
    lastSummary: string | null = null,
  ): Promise<void> {
    const serverId = agent.serverId || this.getSelfHostId();
    const key = makeSessionKey(serverId, agent.id);
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();

    const startedMs = this.activeTurnStarts.get(key);
    const deltaMs = startedMs !== undefined ? Math.max(0, nowMs - startedMs) : 0;
    this.activeTurnStarts.delete(key);

    const prev = this.liveSessions.get(key);
    const nextParentKey = agent.parentSessionKey ?? prev?.parentSessionKey ?? null;
    const nextBackground = agent.background ?? prev?.background ?? false;
    const nextAgentTitle = agent.title?.trim() || prev?.agentTitle || null;
    const nextProvider = agent.provider || prev?.provider || "";
    const sessionTitle =
      !nextParentKey && prev?.workspaceTitle
        ? prev.title ||
          resolveSessionDisplayTitle({
            workspaceTitle: prev.workspaceTitle,
            agentTitle: nextAgentTitle,
            workspaceName: prev.workspaceName,
            provider: nextProvider,
            agentId: agent.id,
          })
        : resolveSessionDisplayTitle({
            workspaceTitle: prev?.workspaceTitle,
            agentTitle: nextAgentTitle,
            workspaceName: prev?.workspaceName,
            isSubagent: nextParentKey !== null,
            provider: nextProvider,
            agentId: agent.id,
          });
    this.liveSessions.set(key, {
      key,
      serverId,
      hostLabel: prev?.hostLabel || this.fleet?.getHostLabel(serverId) || this.getSelfHostLabel(),
      hostOnline: true,
      agentId: agent.id,
      workspaceId: agent.workspaceId ?? prev?.workspaceId ?? null,
      workspaceName: prev?.workspaceName ?? null,
      workspaceTitle: prev?.workspaceTitle ?? null,
      agentTitle: nextAgentTitle,
      branch: prev?.branch ?? null,
      title: sessionTitle,
      provider: nextProvider,
      status: outcome === "failed" ? "error" : "idle",
      requiresAttention: outcome === "failed",
      attentionReason: outcome === "failed" ? "error" : null,
      attentionTimestamp: outcome === "failed" ? nowIso : null,
      pendingPermissionId: null,
      pendingPermissionTitle: null,
      turnStartedAt: null,
      lastActivityAt: nowIso,
      lastError: outcome === "failed" ? (lastSummary ?? prev?.lastError ?? null) : null,
      lastUserMessage: prev?.lastUserMessage ?? null,
      lastUserMessageAt: prev?.lastUserMessageAt ?? null,
      lastSummary: lastSummary ?? prev?.lastSummary ?? null,
      parentSessionKey: nextParentKey,
      background: nextBackground,
      nativeHeartbeats: agent.nativeHeartbeats ?? prev?.nativeHeartbeats,
      nativeHeartbeatsObservedAt: agent.nativeHeartbeatsObservedAt ?? prev?.nativeHeartbeatsObservedAt,
      backgroundWork: agent.backgroundWork ?? prev?.backgroundWork,
      backgroundWorkObservedAt: agent.backgroundWorkObservedAt ?? prev?.backgroundWorkObservedAt,
    });

    // Determine follow-up actions for each bound active goal
    const toAutoResume: Array<{ goalId: string; goalTitle: string; prompt: string }> = [];
    const toNotify: Array<{ goalId: string; title: string; body: string; key: string }> = [];

    await this.enqueueWrite(async () => {
      let dirty = false;

      for (const g of this.goals) {
        if (g.archivedAt) continue;
        const boundSession = g.sessions.find((s) => this.matchesBoundSession(s, serverId, agent.id));
        if (!boundSession) continue;
        if (outcome === "failed" && this.clearDismissedError(g, serverId, agent.id)) {
          dirty = true;
        }

        if (deltaMs > 0) {
          g.activeMs += deltaMs;
          g.updatedAt = nowIso;
          dirty = true;
        }

        // Case 1: Human explicitly canceled -> NEVER auto-resume or spam
        if (outcome === "canceled") continue;

        // Already finished -> nothing to recover
        if (g.status === "done") continue;

        // Healthy computations, active background work, and verified native heartbeat waits are intentional idle time.
        // A genuine failed Agent turn still follows its existing recovery policy.
        if (outcome === "completed" && (
          hasActiveBackgroundWork(this.liveSessions.get(key), nowMs) ||
          hasHealthyNativeHeartbeat(this.liveSessions.get(key), nowMs) ||
          g.tasks.some((task) =>
            makeSessionKey(task.serverId, task.agentId) === key && this.computationIsBound(g, task) && this.computationIsHealthy(task))
        )) {
          if (g.recovery.pendingCheck?.reason === "session_completed_unfinished") {
            g.recovery.pendingCheck = null;
            dirty = true;
          }
          continue;
        }

        // As long as any other bound session or subagent is still active/in-flight,
        // treat the goal as active overall and do not mark it stopped or trigger recovery.
        const otherActive = this.hasOtherActiveSession(g, key);
        if (outcome === "completed" && otherActive) {
          if (
            g.recovery.pendingCheck?.reason === "session_completed_unfinished" ||
            g.recovery.pendingCheck?.reason === "session_closed"
          ) {
            g.recovery.pendingCheck = null;
            dirty = true;
          }
          continue;
        }

        // Case 2: Goal is awaiting human review -> notify immediately, never auto-resume
        if (g.status === "in_review") {
          const summary = lastSummary || "会话已提交成果，等待人工验收";
          g.recovery.pendingCheck = {
            reason: "awaiting_review",
            scope: "goal",
            sessionKey: key,
            sessionTitle,
            summary,
            at: nowIso,
          };
          await this.appendTimelineEntries(g, [
            this.makeActivity(
              g.id,
              { type: "recovery_event", reason: "awaiting_review", summary },
              { kind: "agent", label: sessionTitle, serverId, agentId: agent.id, provider: agent.provider },
              nowIso,
            ),
          ]);
          g.updatedAt = nowIso;
          dirty = true;
          toNotify.push({
            goalId: g.id,
            title: `待人审：${g.title}`,
            body: lastSummary || `会话「${sessionTitle}」已完成阶段工作，等待你验收。`,
            key: `goal-review:${g.id}`,
          });
          continue;
        }

        // A subagent finishing or failing reports back to its parent orchestrator via Paseo's
        // notifyOnFinish. Give the parent a bounded grace window (subagentParentGraceMs) to wake up;
        // if it stays idle past the grace window, reconcileInterruptions() raises the interruption!
        const isSubagentWithAliveParent =
          boundSession.role === "subagent" && this.hasAliveNonSubagentSession(g, key);
        if (isSubagentWithAliveParent) {
          const parentKey =
            boundSession.parentSessionKey ??
            nextParentKey ??
            boundSessionKey(g.sessions.find((s) => s.role !== "subagent") ?? boundSession);
          const parentActive = this.isSessionLiveInFlight(parentKey);
          if (!parentActive && !otherActive) {
            const anchorKey = `${g.id}::${parentKey}`;
            const existingAnchor = this.subagentIdleAnchors.get(anchorKey);
            this.subagentIdleAnchors.set(anchorKey, {
              goalId: g.id,
              parentKey,
              subagentKey: key,
              subagentTitle: sessionTitle,
              failed: outcome === "failed" || Boolean(existingAnchor?.failed),
              summary:
                lastSummary ||
                (outcome === "failed"
                  ? `子会话「${sessionTitle}」执行失败，且父会话在宽限期内未唤醒恢复。`
                  : `子会话「${sessionTitle}」已结束，但父会话在宽限期内未唤醒继续推进。`),
              atMs: nowMs,
            });
          } else if (outcome === "failed" && !parentActive && otherActive) {
            // Another sibling tree on the goal is still active, but this subagent failed while its own parent is idle:
            // wait grace window to see if parent wakes up, otherwise raise a partial exception alert.
            const anchorKey = `${g.id}::${parentKey}`;
            this.subagentIdleAnchors.set(anchorKey, {
              goalId: g.id,
              parentKey,
              subagentKey: key,
              subagentTitle: sessionTitle,
              failed: true,
              summary: lastSummary || `子会话「${sessionTitle}」执行失败，父会话尚未恢复处理。`,
              atMs: nowMs,
            });
          }
          continue;
        }

        // Check cooldown & circuit breaker for auto-recovery
        const lastAttemptMs = g.recovery.lastAttemptAt ? Date.parse(g.recovery.lastAttemptAt) : 0;
        const cooldownOk = !lastAttemptMs || nowMs - lastAttemptMs >= this.autoResumeCooldownMs;
        const underLimit = g.recovery.attempts < g.recovery.maxAttempts;

        // Case 3: Failed turn -> auto-retry if allowed; otherwise alert (full interruption or partial exception)
        if (outcome === "failed") {
          if (g.recovery.mode !== "notify_only" && underLimit && cooldownOk && this.fleet) {
            g.recovery.attempts += 1;
            g.recovery.lastAttemptAt = nowIso;
            await this.appendTimelineEntries(g, [
              this.makeActivity(
                g.id,
                {
                  type: "recovery_event",
                  reason: "auto_retry",
                  summary: `会话「${sessionTitle}」执行失败，触发第 ${g.recovery.attempts}/${g.recovery.maxAttempts} 次自动恢复。`,
                },
                SYSTEM_ACTOR,
                nowIso,
              ),
            ]);
            g.updatedAt = nowIso;
            dirty = true;
            toAutoResume.push({
              goalId: g.id,
              goalTitle: g.title,
              prompt: `上一轮执行出现异常中止，这是第 ${g.recovery.attempts}/${g.recovery.maxAttempts} 次自动恢复：请检查状态并继续推进 Issue「${g.title}」(id: ${g.id})；如遇需要人类介入的阻断，请说明原因并通过 \`issue_save\` 将状态改为 \`in_review\`。`,
            });
          } else if (otherActive) {
            const summary = lastSummary || `会话「${sessionTitle}」执行失败（当前仍有其他会话在推进该目标）。`;
            g.recovery.pendingCheck = {
              reason: "partial_session_failed",
              scope: "partial",
              sessionKey: key,
              sessionTitle,
              summary,
              at: nowIso,
            };
            await this.appendTimelineEntries(g, [
              this.makeActivity(g.id, { type: "recovery_event", reason: "partial_session_failed", summary }, SYSTEM_ACTOR, nowIso),
            ]);
            g.updatedAt = nowIso;
            dirty = true;
            toNotify.push({
              goalId: g.id,
              title: `局部异常（仍有其他会话推进中）：${g.title}`,
              body: summary,
              key: `goal-partial-failed:${g.id}:${key}`,
            });
          } else {
            const summary = lastSummary || "会话异常失败且已触发自动恢复熔断，需要人工介入。";
            g.recovery.pendingCheck = {
              reason: "session_failed",
              scope: "goal",
              sessionKey: key,
              sessionTitle,
              summary,
              at: nowIso,
            };
            await this.appendTimelineEntries(g, [
              this.makeActivity(g.id, { type: "recovery_event", reason: "session_failed", summary }, SYSTEM_ACTOR, nowIso),
            ]);
            g.updatedAt = nowIso;
            dirty = true;
            toNotify.push({
              goalId: g.id,
              title: `会话异常：${g.title}`,
              body: lastSummary || `会话「${sessionTitle}」执行失败，目标仍未完成，请处理。`,
              key: `goal-failed:${g.id}`,
            });
          }
          continue;
        }

        // Case 4: Completed turn while goal is still in_progress (neither done nor in_review)
        if (outcome === "completed" && g.status === "in_progress") {
          // If the Agent explicitly handed off via an open @human question/review comment,
          // this is an intentional wait for human reply rather than an unexpected interruption.
          if (hasOpenHumanAttention(g)) {
            if (g.recovery.pendingCheck?.reason === "session_completed_unfinished") {
              g.recovery.pendingCheck = null;
              dirty = true;
            }
            continue;
          }
          if (g.recovery.mode === "auto_continue" && underLimit && cooldownOk && this.fleet) {
            g.recovery.attempts += 1;
            g.recovery.lastAttemptAt = nowIso;
            await this.appendTimelineEntries(g, [
              this.makeActivity(
                g.id,
                {
                  type: "recovery_event",
                  reason: "auto_continue",
                  summary: `会话「${sessionTitle}」停住未完成，触发第 ${g.recovery.attempts}/${g.recovery.maxAttempts} 次自动轻推。`,
                },
                SYSTEM_ACTOR,
                nowIso,
              ),
            ]);
            g.updatedAt = nowIso;
            dirty = true;
            toAutoResume.push({
              goalId: g.id,
              goalTitle: g.title,
              prompt: `Issue「${g.title}」(id: ${g.id}) 仍处于进行中（第 ${g.recovery.attempts}/${g.recovery.maxAttempts} 次检查）：如果还有剩余步骤请继续推进；如果已完成或需要人类决策/验收，请调用 \`issue_save\` 将状态更新为 \`done\` 或 \`in_review\`。`,
            });
          } else {
            const summary = lastSummary || `会话「${sessionTitle}」已停止，但目标仍未标记完成或送人审。`;
            g.recovery.pendingCheck = {
              reason: "session_completed_unfinished",
              scope: "goal",
              sessionKey: key,
              sessionTitle,
              summary,
              at: nowIso,
            };
            g.updatedAt = nowIso;
            dirty = true;
            toNotify.push({
              goalId: g.id,
              title: `会话已停未完成：${g.title}`,
              body: lastSummary || `会话「${sessionTitle}」已结束，请确认是否继续推进、送人审或标记完成。`,
              key: `goal-unfinished:${g.id}`,
            });
          }
        }
      }

      if (dirty) await this.store.write(this.goals, this.nextIssueNumber);
    });

    this.emit();

    // Execute auto-resumes outside the write lock
    for (const item of toAutoResume) {
      if (this.disposed) break;
      try {
        await this.fleet?.sendPrompt(serverId, agent.id, item.prompt);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.markRecoveryFailed(item.goalId, key, sessionTitle, `自动恢复失败：${msg}`);
      }
    }

    for (const n of toNotify) {
      await this.notifyHuman({
        title: n.title,
        body: n.body,
        key: n.key,
        open: { type: "screen", screenId: "goals", params: { goalId: n.goalId } },
      });
    }
  }

  private async markRecoveryFailed(goalId: string, sessionKey: string, sessionTitle: string, summary: string): Promise<void> {
    const nowIso = this.now().toISOString();
    await this.enqueueWrite(async () => {
      const g = this.goals.find((x) => x.id === goalId);
      if (!g) return;
      g.recovery.pendingCheck = {
        reason: "session_failed",
        scope: "goal",
        sessionKey,
        sessionTitle,
        summary,
        at: nowIso,
      };
      await this.appendTimelineEntries(g, [
        this.makeActivity(g.id, { type: "recovery_event", reason: "session_failed", summary }, SYSTEM_ACTOR, nowIso),
      ]);
      g.updatedAt = nowIso;
      await this.store.write(this.goals, this.nextIssueNumber);
    });
    this.emit();
    await this.notifyHuman({
      title: `自动恢复失败：${this.goals.find((x) => x.id === goalId)?.title ?? goalId}`,
      body: summary,
      key: `goal-recover-fail:${goalId}`,
      open: { type: "screen", screenId: "goals", params: { goalId } },
    });
  }

  async onPermissionBefore(
    serverIdInput: string | undefined,
    agentId: string,
    requestId?: string,
    title?: string,
    options?: { parentSessionKey?: string | null; background?: boolean },
  ): Promise<void> {
    const serverId = serverIdInput || this.getSelfHostId();
    const key = makeSessionKey(serverId, agentId);
    const prev = this.liveSessions.get(key);
    const nextParentKey = options?.parentSessionKey ?? prev?.parentSessionKey ?? null;
    const nextBackground = options?.background ?? prev?.background ?? false;
    if (prev) {
      this.liveSessions.set(key, {
        ...prev,
        requiresAttention: true,
        attentionReason: "permission",
        pendingPermissionId: requestId ?? prev.pendingPermissionId,
        pendingPermissionTitle: title ?? prev.pendingPermissionTitle,
        parentSessionKey: nextParentKey,
        background: nextBackground,
      });
    } else {
      this.liveSessions.set(key, {
        key,
        serverId,
        hostLabel: this.fleet?.getHostLabel(serverId) || this.getSelfHostLabel(),
        hostOnline: true,
        agentId,
        workspaceId: null,
        workspaceName: null,
        workspaceTitle: null,
        agentTitle: null,
        branch: null,
        title: agentId.slice(0, 8),
        provider: "",
        status: "running",
        requiresAttention: true,
        attentionReason: "permission",
        attentionTimestamp: this.now().toISOString(),
        pendingPermissionId: requestId ?? null,
        pendingPermissionTitle: title ?? null,
        turnStartedAt: this.now().toISOString(),
        lastActivityAt: this.now().toISOString(),
        lastError: null,
        lastUserMessage: null,
        lastUserMessageAt: null,
        lastSummary: null,
        parentSessionKey: nextParentKey,
        background: nextBackground,
      });
    }
    this.emit();
  }

  updateLiveSessionUserMessage(serverIdInput: string | undefined, agentId: string, lastUserMessage: string): void {
    const text = lastUserMessage.trim();
    if (!text) return;
    const serverId = serverIdInput || this.getSelfHostId();
    const key = makeSessionKey(serverId, agentId);
    const prev = this.liveSessions.get(key);
    if (!prev || prev.lastUserMessage === text) return;
    this.liveSessions.set(key, { ...prev, lastUserMessage: text });
    this.emit();
  }

  async onPermissionAfter(serverIdInput: string | undefined, agentId: string): Promise<void> {
    const serverId = serverIdInput || this.getSelfHostId();
    const key = makeSessionKey(serverId, agentId);
    const prev = this.liveSessions.get(key);
    if (prev && prev.attentionReason === "permission") {
      this.liveSessions.set(key, {
        ...prev,
        requiresAttention: false,
        attentionReason: null,
        pendingPermissionId: null,
        pendingPermissionTitle: null,
      });
      this.emit();
    }
  }

  async onSessionClosed(serverIdInput: string | undefined, agentId: string, archived: boolean): Promise<void> {
    const serverId = serverIdInput || this.getSelfHostId();
    const key = makeSessionKey(serverId, agentId);
    const now = this.now();
    const nowIso = now.toISOString();
    const startedMs = this.activeTurnStarts.get(key);
    const deltaMs = startedMs !== undefined ? Math.max(0, now.getTime() - startedMs) : 0;
    this.activeTurnStarts.delete(key);

    const prev = this.liveSessions.get(key);
    const sessionTitle = prev?.title || agentId.slice(0, 8);
    if (prev) {
      this.liveSessions.set(key, {
        ...prev,
        status: "closed",
        requiresAttention: false,
        attentionReason: null,
        attentionTimestamp: null,
        lastError: null,
        turnStartedAt: null,
        lastActivityAt: nowIso,
      });
    }

    const notifyList: Array<{ goalId: string; title: string; body: string }> = [];

    await this.enqueueWrite(async () => {
      let dirty = false;
      for (const g of this.goals) {
        if (g.archivedAt) continue;
        const boundSession = g.sessions.find((s) => this.matchesBoundSession(s, serverId, agentId));
        if (!boundSession) continue;
        if (deltaMs > 0) {
          g.activeMs += deltaMs;
          dirty = true;
        }
        // If session closed/archived while goal is still in_progress and no other session/subagent is active
        // -> alert user; if subagent closed while parent is idle, arm parent-wakeup grace window.
        if (g.status === "in_progress") {
          const otherActive = this.hasOtherActiveSession(g, key);
          const isSubagentWithAliveParent =
            boundSession.role === "subagent" && this.hasAliveNonSubagentSession(g, key);
          if (isSubagentWithAliveParent) {
            const parentKey =
              boundSession.parentSessionKey ??
              boundSessionKey(g.sessions.find((s) => s.role !== "subagent") ?? boundSession);
            if (!otherActive && !this.isSessionLiveInFlight(parentKey)) {
              this.subagentIdleAnchors.set(`${g.id}::${parentKey}`, {
                goalId: g.id,
                parentKey,
                subagentKey: key,
                subagentTitle: sessionTitle,
                failed: false,
                summary: `子会话「${sessionTitle}」已${archived ? "归档" : "关闭"}，但父会话未唤醒继续推进。`,
                atMs: now.getTime(),
              });
            }
          } else if (!otherActive) {
            const summary = archived
              ? `绑定会话「${sessionTitle}」已归档，但目标仍未完成。`
              : `绑定会话「${sessionTitle}」已关闭退出，但目标仍未完成。`;
            g.recovery.pendingCheck = {
              reason: "session_closed",
              scope: "goal",
              sessionKey: key,
              sessionTitle,
              summary,
              at: nowIso,
            };
            await this.appendTimelineEntries(g, [
              this.makeActivity(g.id, { type: "recovery_event", reason: "session_closed", summary }, SYSTEM_ACTOR, nowIso),
            ]);
            g.updatedAt = nowIso;
            dirty = true;
            notifyList.push({
              goalId: g.id,
              title: `会话已结束：${g.title}`,
              body: g.recovery.pendingCheck.summary,
            });
          }
        }
      }
      if (dirty) await this.store.write(this.goals, this.nextIssueNumber);
    });

    this.emit();

    for (const item of notifyList) {
      await this.notifyHuman({
        title: item.title,
        body: item.body,
        key: `goal-closed:${item.goalId}`,
        open: { type: "screen", screenId: "goals", params: { goalId: item.goalId } },
      });
    }
  }

  /**
   * Periodic 3-layer interruption reconciliation:
   * 1) Subagent finished/failed while parent remained idle beyond `subagentParentGraceMs`;
   * 2) Bound session host stayed offline beyond `hostOfflineGraceMs` (full interruption vs partial alert).
   */
  async reconcileInterruptions(): Promise<void> {
    if (this.disposed) return;
    const now = this.now();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const toNotify: Array<{ goalId: string; title: string; body: string; key: string }> = [];

    const changed = await this.enqueueWrite(async () => {
      let dirty = false;

      // 1. Subagent parent-wakeup grace expiration
      for (const [anchorKey, anchor] of [...this.subagentIdleAnchors.entries()]) {
        const g = this.goals.find((item) => item.id === anchor.goalId);
        if (!g || g.archivedAt || g.status !== "in_progress") {
          this.subagentIdleAnchors.delete(anchorKey);
          continue;
        }
        if (this.isSessionLiveInFlight(anchor.parentKey)) {
          this.subagentIdleAnchors.delete(anchorKey);
          continue;
        }
        // Check if any sibling subagent under this parent is active
        const liveRecord = Object.fromEntries(this.liveSessions.entries());
        const siblingActive = getEffectiveBoundSessions(g, liveRecord).some((bs) => {
          const k = boundSessionKey(bs);
          return k !== anchor.parentKey && bs.parentSessionKey === anchor.parentKey && this.isSessionLiveInFlight(k);
        });
        if (siblingActive) {
          this.subagentIdleAnchors.delete(anchorKey);
          continue;
        }
        if (nowMs - anchor.atMs < this.subagentParentGraceMs) continue;

        this.subagentIdleAnchors.delete(anchorKey);
        const otherTreeActive = this.hasOtherActiveSession(g, anchor.subagentKey);
        if (otherTreeActive) {
          if (!anchor.failed) continue;
          const summary = anchor.summary || `子会话「${anchor.subagentTitle}」执行失败，父会话尚未恢复处理（仍有其他会话推进中）。`;
          g.recovery.pendingCheck = {
            reason: "partial_session_failed",
            scope: "partial",
            sessionKey: anchor.subagentKey,
            sessionTitle: anchor.subagentTitle,
            summary,
            at: nowIso,
          };
          await this.appendTimelineEntries(g, [
            this.makeActivity(g.id, { type: "recovery_event", reason: "partial_session_failed", summary }, SYSTEM_ACTOR, nowIso),
          ]);
          g.updatedAt = nowIso;
          dirty = true;
          toNotify.push({
            goalId: g.id,
            title: `局部异常（仍有其他会话推进中）：${g.title}`,
            body: summary,
            key: `goal-subagent-partial:${g.id}:${anchor.subagentKey}`,
          });
        } else if (!hasOpenHumanAttention(g) || anchor.failed) {
          const reason = anchor.failed ? "subagent_failed" : "subagent_stalled";
          g.recovery.pendingCheck = {
            reason,
            scope: "goal",
            sessionKey: anchor.parentKey,
            sessionTitle: anchor.subagentTitle,
            summary: anchor.summary,
            at: nowIso,
          };
          await this.appendTimelineEntries(g, [
            this.makeActivity(g.id, { type: "recovery_event", reason, summary: anchor.summary }, SYSTEM_ACTOR, nowIso),
          ]);
          g.updatedAt = nowIso;
          dirty = true;
          toNotify.push({
            goalId: g.id,
            title: anchor.failed ? `子会话异常中断：${g.title}` : `目标推进中断：${g.title}`,
            body: anchor.summary,
            key: `goal-subagent-idle:${g.id}:${anchor.parentKey}`,
          });
        }
      }

      // 2. Host offline debounce check
      for (const g of this.goals) {
        if (g.archivedAt || g.status !== "in_progress" || g.sessions.length === 0) continue;
        const offlineBound = g.sessions.find((bs) => {
          const live = this.liveSessions.get(boundSessionKey(bs));
          if (!live || live.hostOnline) return false;
          const since = this.hostOfflineSince.get(bs.serverId);
          return since !== undefined && nowMs - since >= this.hostOfflineGraceMs;
        });

        if (!offlineBound) {
          if (
            g.recovery.pendingCheck?.reason === "host_offline" ||
            g.recovery.pendingCheck?.reason === "partial_host_offline"
          ) {
            g.recovery.pendingCheck = null;
            g.updatedAt = nowIso;
            dirty = true;
          }
          continue;
        }

        const offlineKey = boundSessionKey(offlineBound);
        const live = this.liveSessions.get(offlineKey);
        const hostName = live?.hostLabel || offlineBound.hostLabel || offlineBound.serverId;
        const sessionTitle = live?.title || offlineBound.title || offlineBound.agentId.slice(0, 8);
        const otherActive = this.hasOtherActiveSession(g, offlineKey);
        const reason = otherActive ? "partial_host_offline" : "host_offline";
        const scope = otherActive ? "partial" : "goal";
        const episodeKey = `${g.id}::${reason}::${offlineBound.serverId}`;

        if (this.notifiedOfflineEpisodes.has(episodeKey)) continue;
        this.notifiedOfflineEpisodes.add(episodeKey);

        const summary = otherActive
          ? `宿主机「${hostName}」已离线，会话「${sessionTitle}」失联（当前仍有其他在线会话推进中）。`
          : `宿主机「${hostName}」已离线，绑定会话「${sessionTitle}」失联，目标推进中断。`;
        g.recovery.pendingCheck = {
          reason,
          scope,
          sessionKey: offlineKey,
          sessionTitle,
          summary,
          at: nowIso,
        };
        await this.appendTimelineEntries(g, [
          this.makeActivity(g.id, { type: "recovery_event", reason, summary }, SYSTEM_ACTOR, nowIso),
        ]);
        g.updatedAt = nowIso;
        dirty = true;
        toNotify.push({
          goalId: g.id,
          title: otherActive ? `局部异常（宿主机离线）：${g.title}` : `目标推进中断（宿主机离线）：${g.title}`,
          body: summary,
          key: `goal-offline:${g.id}:${offlineBound.serverId}`,
        });
      }

      if (dirty) await this.store.write(this.goals, this.nextIssueNumber);
      return dirty;
    });

    if (changed) this.emit();
    for (const n of toNotify) {
      await this.notifyHuman({
        title: n.title,
        body: n.body,
        key: n.key,
        open: { type: "screen", screenId: "goals", params: { goalId: n.goalId } },
      });
    }
  }

  private async notifyHuman(input: Parameters<GoalNotifier["send"]>[0]): Promise<void> {
    if (!this.notifier) return;
    try {
      await this.notifier.send(input);
    } catch {
      // Never fail tracker mutation due to notification delivery
    }
  }

  // ==========================================================================
  // Human-readable report for the `issue_list` MCP tool
  // ==========================================================================

  formatGoalsReport(): string {
    const active = this.goals.filter((g) => !g.archivedAt);
    if (active.length === 0) return "No active issues yet. Use `issue_save` to create one.";

    const liveObj = this.snapshot().liveSessions;
    const nowMs = this.now().getTime();
    const radar = evaluateGoalRadar(this.goals, liveObj, nowMs);

    const lines: string[] = [];
    const walk = (parentId: string | null, depth: number) => {
      for (const g of getChildren(active, parentId, false)) {
        const h = radar.get(g.id)!;
        const indent = "  ".repeat(depth);
        const sessTag =
          h.ownPerm > 0
            ? " [WAITING APPROVAL]"
            : h.ownRunning > 0
              ? ` [RUNNING x${h.ownRunning}]`
              : g.sessions.length > 0
                ? ` [${g.sessions.length} bound]`
                : "";
        const idPrefix = g.identifier ? `${g.identifier} ` : "";
        const priorityTag = ` priority:${g.priority}(${ISSUE_PRIORITIES[g.priority].label})`;
        const labelTag = g.labels.length > 0 ? ` labels:[${g.labels.map((l) => `#${l}`).join(",")}]` : "";
        const commentTag = g.commentCount > 0 ? ` comments:${g.commentCount}` : "";
        const dueTag = g.dueAt ? ` due:${g.dueAt}(${h.dueLabel})` : "";
        const depTag = g.dependencies.length > 0 ? ` deps:[${g.dependencies.join(",")}]` : "";
        lines.push(
          `${indent}- [${g.status} | ${h.verdictText} | ${h.progress}%] ${idPrefix}${g.title} (id: ${g.id})${priorityTag}${labelTag}${commentTag}${sessTag}${dueTag}${depTag} active:${formatDuration(h.subtreeActiveMs)}`,
        );
        for (const result of formatKeyResults(g)) lines.push(`${indent}  ${result}`);
        for (const task of g.tasks) {
          lines.push(`${indent}  computation ${task.id}: ${task.title} [${task.status}, ${task.progress ?? "unknown"}%]${task.message ? ` ${task.message}` : ""}${task.attentionAt && !task.acknowledgedAt ? " [NEEDS ATTENTION]" : ""}`);
        }
        for (const session of getEffectiveBoundSessions(g, liveObj)) {
          const live = liveObj[boundSessionKey(session)];
          for (const heartbeat of live?.nativeHeartbeats ?? []) {
            lines.push(`${indent}  heartbeat ${heartbeat.id}: ${heartbeat.name ?? "会话心跳"} [${heartbeat.lastOutcome}] lastWake:${heartbeat.lastWakeAt ?? "unknown"}${hasHealthyNativeHeartbeat({ ...live!, nativeHeartbeats: [heartbeat] }, nowMs) ? " [ACTIVE]" : ""}`);
          }
          for (const item of live?.backgroundWork ?? []) {
            lines.push(`${indent}  background ${item.id} (${item.kind}): ${item.description ?? item.command ?? item.id}${hasActiveBackgroundWork({ ...live!, backgroundWork: [item] }, nowMs) ? " [ACTIVE]" : ""}`);
          }
        }
        walk(g.id, depth + 1);
      }
    };
    walk(null, 0);
    return lines.join("\n");
  }
}
