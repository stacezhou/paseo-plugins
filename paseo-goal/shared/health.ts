import type { BoundSession, Goal, LiveSession } from "./contracts.ts";
import { deadlineEndMs, formatDeadlineInput } from "./deadline.ts";
import { getComputationStatusLabel, getTaskAttention, isSessionActive } from "./computation.ts";

// ============================================================================
// 1. Session Key & Date / Duration Formatters
// ============================================================================

export function makeSessionKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

export function boundSessionKey(session: Pick<BoundSession, "serverId" | "agentId">): string {
  return makeSessionKey(session.serverId, session.agentId);
}

export function isSessionInFlight(live: LiveSession | undefined): boolean {
  if (!live || !live.hostOnline) return false;
  return isSessionActive(live) || live.attentionReason === "permission" || Boolean(live.pendingPermissionId);
}

export function isLiveSessionError(live: LiveSession | undefined): boolean {
  if (!live) return false;
  if (live.hostOnline) {
    if (live.attentionReason === "permission" || Boolean(live.pendingPermissionId)) return false;
    if (isSessionActive(live)) return false;
  }
  return live.status === "error" || live.attentionReason === "error";
}

export function isSessionErrorDismissed(
  goal: Pick<Goal, "recovery">,
  sessionKey: string,
  live: Pick<LiveSession, "attentionTimestamp"> | undefined,
): boolean {
  const dismissedAt = goal.recovery.dismissedErrors?.[sessionKey];
  if (!dismissedAt) return false;
  const dismissedMs = Date.parse(dismissedAt);
  if (!Number.isFinite(dismissedMs)) return false;
  const errorAt = live?.attentionTimestamp;
  if (!errorAt) return true;
  const errorMs = Date.parse(errorAt);
  return !Number.isFinite(errorMs) || errorMs <= dismissedMs;
}

/**
 * Returns a goal's explicitly bound sessions plus any live non-background,
 * non-closed descendant subagents reachable via `parentSessionKey` (excluding
 * sessions the user explicitly unbound).
 */
export function getEffectiveBoundSessions(
  goal: Pick<Goal, "sessions"> & { excludedSessions?: readonly string[] },
  liveSessions: Readonly<Record<string, LiveSession>>,
): BoundSession[] {
  const result: BoundSession[] = [...goal.sessions];
  if (result.length === 0) return result;

  const seenKeys = new Set(result.map(boundSessionKey));
  const excluded = new Set(goal.excludedSessions ?? []);
  const childrenByParent = new Map<string, LiveSession[]>();
  for (const live of Object.values(liveSessions)) {
    if (!live.parentSessionKey || live.background || live.status === "closed") continue;
    const list = childrenByParent.get(live.parentSessionKey) ?? [];
    list.push(live);
    childrenByParent.set(live.parentSessionKey, list);
  }

  const queue = [...seenKeys];
  while (queue.length > 0) {
    const parentKey = queue.shift()!;
    const children = childrenByParent.get(parentKey);
    if (!children) continue;
    for (const child of children) {
      if (seenKeys.has(child.key) || excluded.has(child.key)) continue;
      seenKeys.add(child.key);
      queue.push(child.key);
      result.push({
        serverId: child.serverId,
        hostLabel: child.hostLabel,
        agentId: child.agentId,
        workspaceId: child.workspaceId,
        workspaceName: child.workspaceName,
        title: child.title,
        provider: child.provider,
        role: "subagent",
        parentSessionKey: child.parentSessionKey,
        boundAt: child.lastActivityAt ?? "",
      });
    }
  }

  return result;
}

export function hasActiveGoalSession(
  goal: Pick<Goal, "sessions"> & { excludedSessions?: readonly string[] },
  liveSessions: Readonly<Record<string, LiveSession>>,
): boolean {
  return getEffectiveBoundSessions(goal, liveSessions).some((bs) => isSessionActive(liveSessions[boundSessionKey(bs)]));
}

export function resolveSessionDisplayTitle(input: {
  workspaceTitle?: string | null;
  agentTitle?: string | null;
  workspaceName?: string | null;
  sameWorkspaceAgentCount?: number;
  isSubagent?: boolean;
  provider?: string | null;
  agentId: string;
}): string {
  const wsTitle = input.workspaceTitle?.trim() || null;
  const agTitle = input.agentTitle?.trim() || null;
  const wsName = input.workspaceName?.trim() || null;
  if (input.isSubagent && agTitle) {
    return agTitle;
  }
  if (wsTitle) {
    if ((input.sameWorkspaceAgentCount ?? 1) > 1 && agTitle && agTitle !== wsTitle) {
      return `${wsTitle} · ${agTitle}`;
    }
    return wsTitle;
  }
  if (agTitle) return agTitle;
  if (wsName) return wsName;
  const prov = input.provider?.trim();
  return prov ? `${prov} · ${input.agentId.slice(0, 6)}` : input.agentId.slice(0, 8);
}

export function toDateOnlyString(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export function addDaysYmd(offsetDays: number, nowMs = Date.now()): string {
  const base = new Date(nowMs);
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + offsetDays);
  return toDateOnlyString(d);
}

export function parseDueEndMs(raw: string | null | undefined): number | null {
  return deadlineEndMs(raw);
}

export function parseDayStartMs(raw: string | null | undefined): number | null {
  if (!raw || !raw.trim()) return null;
  const trimmed = raw.trim();
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (ymd) {
    return new Date(Number(ymd[1]), Number(ymd[2]) - 1, Number(ymd[3]), 0, 0, 0, 0).getTime();
  }
  const ts = Date.parse(trimmed);
  return Number.isNaN(ts) ? null : ts;
}

export function formatDuration(ms: number): string {
  const safe = Math.max(0, Math.floor(ms));
  if (safe < 1000) return "0m";
  const totalSec = Math.floor(safe / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  if (totalMin < 60) return `${totalMin}m`;
  const hours = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  if (hours < 24) return remMin > 0 ? `${hours}h ${remMin}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function formatDueShort(dueAt: string | null | undefined, status: Goal["status"], nowMs = Date.now()): {
  label: string;
  daysLeft: number | null;
  overdue: boolean;
  dueSoon: boolean;
} {
  const endMs = parseDueEndMs(dueAt);
  if (endMs === null) return { label: "—", daysLeft: null, overdue: false, dueSoon: false };

  const now = new Date(nowMs);
  const due = new Date(endMs);
  const daysLeft = Math.round((Date.UTC(due.getFullYear(), due.getMonth(), due.getDate()) - Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86_400_000);
  const remaining = endMs - nowMs;
  const hasTime = !/^\d{4}-\d{2}-\d{2}$/.test(dueAt?.trim() ?? "");
  const absolute = hasTime ? formatDeadlineInput(dueAt).slice(5) : `${String(due.getMonth() + 1).padStart(2, "0")}/${String(due.getDate()).padStart(2, "0")}`;

  if (status === "done") {
    return {
      label: absolute,
      daysLeft,
      overdue: false,
      dueSoon: false,
    };
  }
  if (remaining <= 0) {
    const elapsed = Math.abs(remaining);
    const duration = elapsed < 3600_000 ? `${Math.max(1, Math.ceil(elapsed / 60_000))}分钟` : elapsed < 86_400_000 ? `${Math.ceil(elapsed / 3600_000)}小时` : `${Math.floor(elapsed / 86_400_000)}天`;
    return { label: `逾期 ${duration}`, daysLeft, overdue: true, dueSoon: true };
  }
  if (hasTime && remaining < 3600_000) return { label: `剩 ${Math.ceil(remaining / 60_000)}分钟`, daysLeft, overdue: false, dueSoon: true };
  if (hasTime && remaining <= 48 * 3600_000) return { label: `剩 ${Math.ceil(remaining / 3600_000)}小时`, daysLeft, overdue: false, dueSoon: true };
  if (!hasTime && daysLeft === 0) return { label: "今日截止", daysLeft, overdue: false, dueSoon: true };
  if (!hasTime && daysLeft <= 14) return { label: `剩 ${daysLeft}天`, daysLeft, overdue: false, dueSoon: remaining <= 48 * 3600_000 };
  return {
    label: absolute,
    daysLeft,
    overdue: false,
    dueSoon: false,
  };
}

// ============================================================================
// 2. Arbitrary-Depth Tree & Acyclic DAG Helpers
// ============================================================================

export function getChildren(goals: readonly Goal[], parentId: string | null, includeArchived = false): Goal[] {
  return goals.filter((g) => g.parentId === parentId && (includeArchived || !g.archivedAt));
}

export function getDescendants(goals: readonly Goal[], parentId: string, includeArchived = false): Goal[] {
  const out: Goal[] = [];
  const guard = new Set<string>([parentId]);
  const walk = (pid: string) => {
    for (const c of getChildren(goals, pid, includeArchived)) {
      if (guard.has(c.id)) continue;
      guard.add(c.id);
      out.push(c);
      walk(c.id);
    }
  };
  walk(parentId);
  return out;
}

export function getAncestors(goals: readonly Goal[], id: string): Goal[] {
  const byId = new Map(goals.map((g) => [g.id, g]));
  const chain: Goal[] = [];
  const guard = new Set<string>([id]);
  let cur = byId.get(id);
  while (cur?.parentId && !guard.has(cur.parentId)) {
    guard.add(cur.parentId);
    const parent = byId.get(cur.parentId);
    if (!parent) break;
    chain.unshift(parent);
    cur = parent;
  }
  return chain;
}

export function getDepth(goals: readonly Goal[], id: string): number {
  return getAncestors(goals, id).length;
}

export function getDownstream(goals: readonly Goal[], id: string, includeArchived = false): Goal[] {
  return goals.filter((g) => (includeArchived || !g.archivedAt) && g.dependencies.includes(id));
}

export function wouldCreateParentCycle(goals: readonly Goal[], goalId: string, candidateParentId: string | null): boolean {
  if (!candidateParentId) return false;
  if (goalId === candidateParentId) return true;
  return getDescendants(goals, goalId, true).some((d) => d.id === candidateParentId);
}

export function wouldCreateDepCycle(goals: readonly Goal[], targetId: string, candidateDepId: string): boolean {
  if (targetId === candidateDepId) return true;
  const byId = new Map(goals.map((g) => [g.id, g]));
  const seen = new Set<string>();
  const stack = [candidateDepId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === targetId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    const g = byId.get(cur);
    if (g) {
      for (const dep of g.dependencies) stack.push(dep);
    }
  }
  return false;
}

// ============================================================================
// 3. 4-Signal Health Radar & Decision Engine
// ============================================================================

export type HealthLevel = "blocker" | "risk" | "on_track" | "idle" | "done" | "archived";

export interface GoalDecision {
  kind: "approval" | "review" | "overdue" | "session_stopped" | "stalled";
  severity: "high" | "medium";
  tag: string;
  goalId: string;
  serverId?: string;
  agentId?: string;
  requestId?: string | null;
  taskId?: string;
  why: string;
}

export interface GoalHealth {
  goalId: string;
  level: HealthLevel;
  verdictText: string;
  reasons: string[];
  decision: GoalDecision | null;

  // Progress vs Schedule
  progress: number;
  timePct: number | null;
  paceGap: number;
  severelyBehind: boolean;
  slightlyBehind: boolean;

  // Deadlines & Durations
  dueLabel: string;
  daysLeft: number | null;
  overdue: boolean;
  dueSoon: boolean;
  ownActiveMs: number;
  subtreeActiveMs: number;
  elapsedMs: number;

  // Session Momentum (local + cross-host)
  ownRunning: number;
  ownPerm: number;
  ownError: number;
  ownOffline: number;
  subtreeRunning: number;
  subtreePerm: number;
  liveTurnMs: number | null;

  // Hierarchy & DAG Risk Propagation
  childDone: number;
  childTotal: number;
  unmetDeps: string[];
  upstreamRiskIds: string[];
  descBlockerCount: number;
  descRiskCount: number;
}

function computeProgressRecursive(
  goal: Goal,
  childrenMap: Map<string, Goal[]>,
  memo: Map<string, number>,
  visiting: Set<string>,
): number {
  const cached = memo.get(goal.id);
  if (cached !== undefined) return cached;
  if (goal.status === "done") {
    memo.set(goal.id, 100);
    return 100;
  }
  if (visiting.has(goal.id)) return goal.progress ?? 0;
  visiting.add(goal.id);

  const children = childrenMap.get(goal.id) ?? [];
  let value: number;
  if (children.length === 0) {
    if (typeof goal.progress === "number") value = Math.max(0, Math.min(100, Math.round(goal.progress)));
    else if (goal.status === "in_review") value = 90;
    else value = 0;
  } else {
    const sum = children.reduce((acc, c) => acc + computeProgressRecursive(c, childrenMap, memo, visiting), 0);
    value = Math.round(sum / children.length);
  }
  visiting.delete(goal.id);
  memo.set(goal.id, value);
  return value;
}

function computeTimeElapsedPct(goal: Goal, nowMs: number): number | null {
  const dueEnd = parseDueEndMs(goal.dueAt);
  if (dueEnd === null) return null;
  const startMs = parseDayStartMs(goal.startAt) ?? Date.parse(goal.startedAt ?? goal.createdAt);
  if (Number.isNaN(startMs)) return null;
  const total = Math.max(1, dueEnd - startMs);
  const passed = nowMs - startMs;
  return Math.max(0, Math.min(100, Math.round((passed / total) * 100)));
}

function liveSessionTurnMs(live: LiveSession | undefined, nowMs: number): number {
  if (!live || !live.hostOnline) return 0;
  if (live.status !== "running" && live.status !== "initializing") return 0;
  if (!live.turnStartedAt) return 0;
  const ts = Date.parse(live.turnStartedAt);
  return Number.isNaN(ts) ? 0 : Math.max(0, nowMs - ts);
}

export function evaluateGoalRadar(
  goals: readonly Goal[],
  liveSessions: Readonly<Record<string, LiveSession>>,
  nowMs = Date.now(),
): Map<string, GoalHealth> {
  const byId = new Map(goals.map((g) => [g.id, g]));
  const activeChildrenMap = new Map<string, Goal[]>();
  for (const g of goals) {
    if (g.archivedAt || !g.parentId) continue;
    const list = activeChildrenMap.get(g.parentId) ?? [];
    list.push(g);
    activeChildrenMap.set(g.parentId, list);
  }

  const progressMemo = new Map<string, number>();
  const map = new Map<string, GoalHealth>();

  // Pass 1: Own & subtree telemetry facts
  for (const g of goals) {
    const desc = g.archivedAt ? [] : getDescendants(goals, g.id, false);
    let ownLiveMs = 0;
    let ownRunning = 0;
    let ownPerm = 0;
    let ownError = 0;
    let ownOffline = 0;
    let firstRunningTurnMs: number | null = null;

    const ownSessions = getEffectiveBoundSessions(g, liveSessions);
    for (const bs of ownSessions) {
      const key = boundSessionKey(bs);
      const live = liveSessions[key];
      if (!live || !live.hostOnline) {
        ownOffline += 1;
        if (isLiveSessionError(live) && !isSessionErrorDismissed(g, key, live)) ownError += 1;
        continue;
      }
      if (live.attentionReason === "permission" || Boolean(live.pendingPermissionId)) ownPerm += 1;
      if (isLiveSessionError(live) && !isSessionErrorDismissed(g, key, live)) ownError += 1;
      if (isSessionActive(live, nowMs)) {
        ownRunning += 1;
        if (live.status === "running" || live.status === "initializing") {
          const tMs = liveSessionTurnMs(live, nowMs);
          ownLiveMs += tMs;
          if (firstRunningTurnMs === null) firstRunningTurnMs = tMs;
        }
      }
    }

    const ownActiveMs = g.activeMs + ownLiveMs;
    let subtreeActiveMs = ownActiveMs;
    let subtreeRunning = ownRunning;
    let subtreePerm = ownPerm;
    let childDone = 0;

    for (const c of desc) {
      if (c.status === "done") childDone += 1;
      let cLive = 0;
      for (const bs of getEffectiveBoundSessions(c, liveSessions)) {
        const live = liveSessions[boundSessionKey(bs)];
        if (!live || !live.hostOnline) continue;
        if (live.attentionReason === "permission" || Boolean(live.pendingPermissionId)) subtreePerm += 1;
        if (isSessionActive(live, nowMs)) {
          subtreeRunning += 1;
          if (live.status === "running" || live.status === "initializing") cLive += liveSessionTurnMs(live, nowMs);
        }
      }
      subtreeActiveMs += c.activeMs + cLive;
    }

    const startAnchor = Date.parse(g.startedAt ?? g.createdAt);
    const endAnchor = g.completedAt ? Date.parse(g.completedAt) : nowMs;
    const elapsedMs = !Number.isNaN(startAnchor) && !Number.isNaN(endAnchor) ? Math.max(0, endAnchor - startAnchor) : 0;

    const progress = computeProgressRecursive(g, activeChildrenMap, progressMemo, new Set());
    const timePct = computeTimeElapsedPct(g, nowMs);
    const due = formatDueShort(g.dueAt, g.status, nowMs);
    const paceGap = timePct !== null ? progress - timePct : 0;
    const severelyBehind = g.status !== "done" && !g.archivedAt && timePct !== null && timePct >= 45 && paceGap <= -30;
    const slightlyBehind = g.status !== "done" && !g.archivedAt && timePct !== null && timePct >= 30 && paceGap <= -15;
    const unmetDeps = g.dependencies.filter((id) => {
      const dep = byId.get(id);
      return dep && !dep.archivedAt && dep.status !== "done";
    });

    map.set(g.id, {
      goalId: g.id,
      level: "idle",
      verdictText: "",
      reasons: [],
      decision: null,
      progress,
      timePct,
      paceGap,
      severelyBehind,
      slightlyBehind,
      dueLabel: due.label,
      daysLeft: due.daysLeft,
      overdue: due.overdue,
      dueSoon: due.dueSoon,
      ownActiveMs,
      subtreeActiveMs,
      elapsedMs,
      ownRunning,
      ownPerm,
      ownError,
      ownOffline,
      subtreeRunning,
      subtreePerm,
      liveTurnMs: firstRunningTurnMs,
      childDone,
      childTotal: desc.length,
      unmetDeps,
      upstreamRiskIds: [],
      descBlockerCount: 0,
      descRiskCount: 0,
    });
  }

  // Pass 2: Base health verdicts & actionable decisions
  for (const g of goals) {
    const info = map.get(g.id)!;
    if (g.archivedAt) {
      info.level = "archived";
      info.verdictText = "已归档";
      continue;
    }
    if (g.status === "done") {
      info.level = "done";
      info.verdictText = "已完成";
      continue;
    }

    const noMomentumWhileActive = g.status === "in_progress" && info.subtreeRunning === 0 && info.subtreePerm === 0;
    const taskAttention = getTaskAttention(g);

    if (info.ownPerm > 0) {
      const ownSessions = getEffectiveBoundSessions(g, liveSessions);
      const permBound = ownSessions.find((bs) => {
        const live = liveSessions[boundSessionKey(bs)];
        return Boolean(live?.hostOnline && (live.attentionReason === "permission" || live.pendingPermissionId));
      });
      const permLive = permBound ? liveSessions[boundSessionKey(permBound)] : undefined;
      info.level = "blocker";
      info.verdictText = "需决策 · 等待审批";
      const why = permLive?.pendingPermissionTitle || `会话「${permLive?.title || permBound?.title || permBound?.agentId || ""}」等待权限放行`;
      info.reasons.push(why);
      info.decision = {
        kind: "approval",
        severity: "high",
        tag: "待审批放行",
        goalId: g.id,
        serverId: permBound?.serverId,
        agentId: permBound?.agentId,
        requestId: permLive?.pendingPermissionId ?? null,
        why,
      };
    } else if (info.ownError > 0) {
      const ownSessions = getEffectiveBoundSessions(g, liveSessions);
      const errBound = ownSessions.find((bs) => {
        const key = boundSessionKey(bs);
        const live = liveSessions[key];
        return isLiveSessionError(live) && !isSessionErrorDismissed(g, key, live);
      });
      const errLive = errBound ? liveSessions[boundSessionKey(errBound)] : undefined;
      const pc = g.recovery.pendingCheck;
      const matchingPc =
        (pc?.reason === "session_failed" || pc?.reason === "partial_session_failed") &&
        errBound &&
        pc.sessionKey === boundSessionKey(errBound)
          ? pc
          : null;
      const isPartial = info.ownRunning > 0 || matchingPc?.scope === "partial";
      info.level = "blocker";
      info.verdictText = isPartial ? "局部异常 · 会话报错" : "需决策 · 会话报错";
      const why = errLive?.lastError || matchingPc?.summary || errLive?.lastSummary || `会话「${errLive?.title || errBound?.title || errBound?.agentId || ""}」运行报错，需要人工处理`;
      info.reasons.push(why);
      info.decision = {
        kind: "session_stopped",
        severity: "high",
        tag: isPartial ? "局部会话报错" : "会话报错",
        goalId: g.id,
        serverId: errBound?.serverId,
        agentId: errBound?.agentId,
        why,
      };
    } else if (g.status === "in_review") {
      const primary =
        g.sessions.find((s) => s.role === "primary") ??
        g.sessions.find((s) => s.role !== "subagent") ??
        g.sessions[0];
      const why = g.recovery.pendingCheck?.summary || "会话已提交阶段成果，等待人工验收确认完成或打回继续";
      info.level = "blocker";
      info.verdictText = "需决策 · 待人审";
      info.reasons.push(why);
      info.decision = {
        kind: "review",
        severity: "high",
        tag: "待人工验收",
        goalId: g.id,
        serverId: primary?.serverId,
        agentId: primary?.agentId,
        why,
      };
    } else if (taskAttention) {
      const tag = getComputationStatusLabel(taskAttention);
      const isPartial = info.ownRunning > 0 && taskAttention.status !== "completed";
      const why = `「${taskAttention.title}」${tag}，等待 Agent 跟进。${taskAttention.message}`;
      info.level = isPartial ? "risk" : "blocker";
      info.verdictText = isPartial ? `局部异常 · ${tag}` : `需跟进 · ${tag}`;
      info.reasons.push(why);
      info.decision = {
        kind: "session_stopped",
        severity: taskAttention.status === "completed" ? "medium" : "high",
        tag: isPartial ? `局部${tag}` : tag,
        goalId: g.id,
        serverId: taskAttention.serverId,
        agentId: taskAttention.agentId,
        taskId: taskAttention.id,
        why,
      };
    } else if (info.overdue) {
      const elapsed = info.dueLabel.replace(/^逾期 /, "");
      const why =
        info.subtreeRunning > 0
          ? `已逾期 ${elapsed}，当前仍有活跃会话冲刺（进展 ${info.progress}%），建议顺延截止时间或收口完成`
          : `已逾期 ${elapsed}且无活跃会话推进（进展 ${info.progress}%），需立即决策`;
      info.level = "blocker";
      info.verdictText = `已逾期 ${elapsed}`;
      info.reasons.push(why);
      info.decision = {
        kind: "overdue",
        severity: "high",
        tag: `已逾期 ${elapsed}`,
        goalId: g.id,
        why,
      };
    } else if (
      g.recovery.pendingCheck &&
      (info.ownRunning === 0 || g.recovery.pendingCheck.scope === "partial")
    ) {
      const pc = g.recovery.pendingCheck;
      const [sServerId, sAgentId] = pc.sessionKey.split(":");
      const isPartial = pc.scope === "partial" || pc.reason === "partial_session_failed" || pc.reason === "partial_host_offline";
      const tag =
        pc.reason === "session_failed"
          ? "会话异常中断"
          : pc.reason === "partial_session_failed"
            ? "局部会话报错"
            : pc.reason === "subagent_failed"
              ? "子会话异常中断"
              : pc.reason === "subagent_stalled"
                ? "子会话已停未唤醒"
                : pc.reason === "host_offline"
                  ? "宿主机离线"
                  : pc.reason === "partial_host_offline"
                    ? "局部宿主机离线"
                    : pc.reason === "session_closed"
                      ? "会话已关闭"
                      : "会话已停未完成";
      const why = pc.summary || `绑定会话「${pc.sessionTitle || sAgentId}」已结束，但目标尚未标记完成或送人审`;
      info.level = isPartial ? "risk" : "blocker";
      info.verdictText = isPartial ? `局部异常 · ${tag}` : `需决策 · ${tag}`;
      info.reasons.push(why);
      info.decision = {
        kind: "session_stopped",
        severity:
          pc.reason === "session_failed" ||
          pc.reason === "partial_session_failed" ||
          pc.reason === "subagent_failed" ||
          pc.reason === "host_offline" ||
          pc.reason === "partial_host_offline"
            ? "high"
            : "medium",
        tag,
        goalId: g.id,
        serverId: sServerId,
        agentId: sAgentId,
        why,
      };
    } else if (noMomentumWhileActive && info.severelyBehind) {
      const why = `时间已过 ${info.timePct}% 但进展仅 ${info.progress}%，且无活跃会话推进（累计投入 ${formatDuration(info.subtreeActiveMs)}）`;
      info.level = "blocker";
      info.verdictText = "停滞 · 严重落后";
      info.reasons.push(why);
      info.decision = {
        kind: "stalled",
        severity: "medium",
        tag: "停滞无人推进",
        goalId: g.id,
        why,
      };
    } else if (info.severelyBehind || (info.dueSoon && info.progress < 70)) {
      info.level = "risk";
      info.verdictText = info.dueSoon ? "风险 · 临期进度低" : "风险 · 进度落后";
      info.reasons.push(`时间已过 ${info.timePct ?? 0}% vs 当前进展 ${info.progress}%，存在延期风险`);
    } else if (noMomentumWhileActive && info.elapsedMs >= 36 * 3600_000) {
      info.level = "risk";
      info.verdictText = "风险 · 无活跃会话";
      info.reasons.push("已启动但长时间没有活跃会话推进");
    } else if (info.subtreeRunning > 0) {
      info.level = "on_track";
      info.verdictText = "按预期推进";
      info.reasons.push(`${info.subtreeRunning} 个活跃会话推进中，当前进展 ${info.progress}%`);
    } else if (g.status === "todo") {
      info.level = "idle";
      info.verdictText = info.unmetDeps.length > 0 ? `等待前置 (${info.unmetDeps.length})` : "待启动";
    } else {
      info.level = "on_track";
      info.verdictText = "推进正常";
    }
  }

  // Pass 3: Convergent arbitrary-depth bottom-up subtree rollup + DAG risk propagation
  const byDeepest = [...goals]
    .filter((g) => !g.archivedAt && g.status !== "done")
    .sort((a, b) => getDepth(goals, b.id) - getDepth(goals, a.id));

  let changed = true;
  let iter = 0;
  while (changed && iter < 12) {
    changed = false;
    iter += 1;
    for (const g of byDeepest) {
      const info = map.get(g.id)!;
      const prevLevel = info.level;

      // 3a. Roll up from ALL active descendants (L4 -> L3 -> L2 -> L1)
      const desc = getDescendants(goals, g.id, false);
      const descBlockers = desc.filter((d) => map.get(d.id)?.level === "blocker");
      const descRisks = desc.filter((d) => map.get(d.id)?.level === "risk");
      info.descBlockerCount = descBlockers.length;
      info.descRiskCount = descRisks.length;

      if (descBlockers.length > 0 && (info.level === "on_track" || info.level === "idle")) {
        info.level = "risk";
        info.verdictText = `风险 · 子孙有 ${descBlockers.length} 卡点`;
        const msg = `子孙目标「${descBlockers[0].title}」存在待决策卡点，影响本层按期推进`;
        if (!info.reasons.includes(msg)) info.reasons.push(msg);
      } else if (descRisks.length > 0 && info.level === "on_track") {
        info.level = "risk";
        info.verdictText = `关注 · 子孙有 ${descRisks.length} 风险`;
      }

      // 3b. Propagate along dependency DAG
      const riskyUps = g.dependencies.filter((depId) => {
        const dep = map.get(depId);
        return dep && (dep.level === "blocker" || dep.level === "risk");
      });
      info.upstreamRiskIds = riskyUps;
      if (riskyUps.length > 0 && (info.level === "on_track" || info.level === "idle")) {
        info.level = "risk";
        info.verdictText = "预期风险 · 上游传导";
        const names = riskyUps.map((id) => byId.get(id)?.title.slice(0, 12) ?? id).join("、");
        const msg = `上游依赖「${names}」存在卡点或延期风险，可能传导导致本目标延期`;
        if (!info.reasons.includes(msg)) info.reasons.push(msg);
      }

      if (info.level !== prevLevel) changed = true;
    }
  }

  return map;
}
