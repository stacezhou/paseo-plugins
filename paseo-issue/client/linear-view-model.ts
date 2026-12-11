import { isSessionActive } from "../shared/computation.ts";
import type {
  BoundSession,
  Goal,
  GoalStatus,
  LiveSession,
} from "../shared/contracts.ts";
import {
  boundSessionKey,
  getEffectiveBoundSessions,
} from "../shared/health.ts";
import { ISSUE_PRIORITIES } from "../shared/priority.ts";
import { compareIssues, matchesIssueDisplay, matchesIssueProperties, type IssueViewOptions, type PropertyFilters } from "./issue-view-options.ts";
import type { DefaultIssueView } from "../shared/settings.ts";
import type { InboxItem } from "../shared/inbox.ts";

export { buildInboxItems, getGoalOpenAttentions } from "../shared/inbox.ts";
export type { AttentionKind, InboxItem, LiveInboxItem, PersistedInboxItem } from "../shared/inbox.ts";

export const LINEAR_STATUS_ORDER: readonly GoalStatus[] = ["in_review", "in_progress", "todo", "done"];

export type IssueScope = "active" | "all" | "archived";

export interface IssueFilters extends PropertyFilters {
  onlyAttention: boolean;
  hostId: string | null;
  label: string | null;
}

export type SessionDisplayStatus = "running" | "permission" | "error" | "idle";

export interface ResolvedSessionItem {
  bound: BoundSession;
  live: LiveSession | undefined;
  status: SessionDisplayStatus;
  title: string;
  provider: string;
  hostLabel: string;
  workspaceName: string;
  summary: string | null;
}

export interface IssueGroup {
  id: string;
  status?: GoalStatus;
  label: string;
  items: Goal[];
}

export interface ViewportLayout {
  isMobile: boolean;
  isNarrowPhone: boolean;
  isDesktopTwoPane: boolean;
  inboxPaneWidth: number;
  detailCompactStandalone: boolean;
  detailCompactInbox: boolean;
}

export function resolveViewportMode(compactFlag: boolean, width: number): ViewportLayout {
  const safeWidth = Number.isFinite(width) && width > 0 ? width : 1120;
  const isMobile = compactFlag || safeWidth < 768;
  const isNarrowPhone = safeWidth < 440;
  const isDesktopTwoPane = !isMobile && safeWidth >= 780;
  const inboxPaneWidth = safeWidth >= 1120 ? 348 : 300;
  return {
    isMobile,
    isNarrowPhone,
    isDesktopTwoPane,
    inboxPaneWidth,
    detailCompactStandalone: isMobile,
    detailCompactInbox: isMobile || safeWidth - inboxPaneWidth < 660,
  };
}

const STATUS_GROUP_LABEL: Record<GoalStatus, string> = {
  todo: "待启动",
  in_progress: "推进中",
  in_review: "待人审",
  done: "已完成",
};

const SESSION_PRIORITY: Record<SessionDisplayStatus, number> = {
  running: 0,
  permission: 1,
  error: 2,
  idle: 3,
};

function defaultHostIdOfGoal(goal: Goal): string {
  try {
    const parsed = JSON.parse(goal.id);
    if (Array.isArray(parsed) && typeof parsed[0] === "string") return parsed[0];
  } catch {
    // Plain un-scoped goal ID on single-host tests.
  }
  return goal.sessions[0]?.serverId ?? "local";
}

export function inferProvider(providerOrTitle: string | null | undefined): "claude" | "codex" | "gemini" | "other" {
  const s = (providerOrTitle ?? "").trim().toLowerCase();
  if (s.includes("codex") || s.includes("openai")) return "codex";
  if (s.includes("claude") || s.includes("anthropic")) return "claude";
  if (s.includes("gemini") || s.includes("google")) return "gemini";
  return "other";
}

export function resolveSessionStatus(live: LiveSession | undefined): SessionDisplayStatus {
  if (live && live.hostOnline) {
    if (live.attentionReason === "permission" || Boolean(live.pendingPermissionId)) return "permission";
    if (isSessionActive(live)) return "running";
    if (live.status === "error" || live.attentionReason === "error") return "error";
  } else if (live?.status === "error" || live?.attentionReason === "error") {
    return "error";
  }
  return "idle";
}

export function pickPrimarySessions(
  goal: Goal,
  liveSessions: Readonly<Record<string, LiveSession>>,
  options: { includeLiveSubagents?: boolean } = {},
): ResolvedSessionItem[] {
  const sessions =
    options.includeLiveSubagents === false ? goal.sessions : getEffectiveBoundSessions(goal, liveSessions);
  const roleRank = (role: BoundSession["role"]) => (role === "primary" ? 0 : role === "subagent" ? 2 : 1);
  return sessions
    .map((bs) => {
      const live = liveSessions[boundSessionKey(bs)];
      const status = resolveSessionStatus(live);
      return {
        bound: bs,
        live,
        status,
        title: live?.title || bs.title || bs.agentId.slice(0, 8),
        provider: live?.provider || bs.provider || "",
        hostLabel: live?.hostLabel || bs.hostLabel || bs.serverId,
        workspaceName: live?.workspaceName || bs.workspaceName || "",
        summary: live?.pendingPermissionTitle || live?.lastError || live?.lastSummary || null,
      };
    })
    .sort((a, b) => SESSION_PRIORITY[a.status] - SESSION_PRIORITY[b.status] || roleRank(a.bound.role) - roleRank(b.bound.role));
}

export function computeIssueGroups(
  goals: readonly Goal[],
  scope: IssueScope,
  filters: IssueFilters,
  openGoalIds: ReadonlySet<string>,
  quickAddGroup: GoalStatus | null,
  getHostId: (goal: Goal) => string = defaultHostIdOfGoal,
  options?: IssueViewOptions,
  liveSessions: Readonly<Record<string, LiveSession>> = {},
  nowMs = Date.now(),
): IssueGroup[] {
  const labelKey = filters.label?.trim().toLowerCase() ?? null;
  const visible = goals.filter((g) => {
    if (scope === "archived") {
      if (!g.archivedAt) return false;
    } else if (scope === "active") {
      if (g.archivedAt || g.status === "done") return false;
    } else if (g.archivedAt) {
      return false;
    }
    if (filters.onlyAttention && !openGoalIds.has(g.id)) return false;
    if (filters.hostId && getHostId(g) !== filters.hostId) return false;
    if (labelKey && !(g.labels ?? []).some((l) => l.toLowerCase() === labelKey)) return false;
    if (!matchesIssueProperties(g, filters, liveSessions, nowMs)) return false;
    if (options && !matchesIssueDisplay(g, options, nowMs)) return false;
    return true;
  });
  if (options) visible.sort((a, b) => compareIssues(a, b, options));

  const makeGroup = (id: string, label: string, items: Goal[], status?: GoalStatus): IssueGroup => ({
    id,
    label,
    status,
    items,
  });

  if (scope === "archived") {
    return visible.length === 0
      ? []
      : [makeGroup("archived", "已归档", visible)];
  }

  if (options?.grouping === "none") {
    return visible.length || quickAddGroup ? [makeGroup("ungrouped", "Issues", visible, quickAddGroup ?? "todo")] : [];
  }
  if (options?.grouping === "priority") {
    const groups = [...ISSUE_PRIORITIES].sort((a, b) => (a.value || 5) - (b.value || 5))
      .map((priority) => makeGroup(`priority-${priority.value}`, priority.label, visible.filter((g) => g.priority === priority.value)))
      .filter((group) => group.items.length);
    if (quickAddGroup) groups.unshift(makeGroup("quick-add", "新建 Issue", [], quickAddGroup));
    return groups;
  }

  return LINEAR_STATUS_ORDER
    .filter((st) => scope === "all" || st !== "done")
    .map((st) => {
      const inStatus = visible.filter((g) => g.status === st);
      return makeGroup(st, STATUS_GROUP_LABEL[st], inStatus, st);
    })
    .filter((grp) => grp.items.length > 0 || quickAddGroup === grp.id);
}

export function getDisplayedIssueIds(
  groups: readonly IssueGroup[],
  collapsedGroups: Readonly<Record<string, boolean>>,
): string[] {
  const ids: string[] = [];
  for (const grp of groups) {
    if (collapsedGroups[grp.id]) continue;
    ids.push(...grp.items.map((goal) => goal.id));
  }
  return ids;
}

export function filterInboxItems(
  items: readonly InboxItem[], filters: IssueFilters, options: IssueViewOptions,
  liveSessions: Readonly<Record<string, LiveSession>>, nowMs = Date.now(),
  getHostId: (goal: Goal) => string = defaultHostIdOfGoal,
): InboxItem[] {
  const label = filters.label?.trim().toLowerCase();
  const filtered = items.filter(({ goal }) =>
    (!filters.hostId || getHostId(goal) === filters.hostId) &&
    (!label || goal.labels.some((value) => value.toLowerCase() === label)) &&
    matchesIssueProperties(goal, filters, liveSessions, nowMs) && matchesIssueDisplay(goal, options, nowMs));
  if (options.ordering === "attention") return options.reversed ? filtered.reverse() : filtered;
  return filtered.sort((a, b) => compareIssues(a.goal, b.goal, options));
}

export function groupInboxItems(items: readonly InboxItem[], grouping: IssueViewOptions["grouping"]): { id: string; label: string; items: InboxItem[] }[] {
  if (grouping === "none") return [{ id: "all", label: "", items: [...items] }];
  const groups = grouping === "status"
    ? LINEAR_STATUS_ORDER.map((status) => ({ id: status, label: STATUS_GROUP_LABEL[status], items: items.filter((item) => item.goal.status === status) }))
    : [...ISSUE_PRIORITIES].sort((a, b) => (a.value || 5) - (b.value || 5))
        .map((priority) => ({ id: `priority-${priority.value}`, label: priority.label, items: items.filter((item) => item.goal.priority === priority.value) }));
  return groups.filter((group) => group.items.length);
}

export function filterBindableSessions(
  liveSessions: Readonly<Record<string, LiveSession>>,
  boundSessions: readonly BoundSession[],
  search: string,
): LiveSession[] {
  const boundKeys = new Set(boundSessions.map((s) => `${s.serverId}:${s.agentId}`));
  const q = search.trim().toLowerCase();
  const rank = (s: LiveSession) =>
    s.attentionReason === "permission" ? 0 : isSessionActive(s) ? 1 : s.status === "idle" ? 2 : 3;
  const activityTs = (s: LiveSession) => {
    const raw = s.lastUserMessageAt ?? s.lastActivityAt;
    if (!raw) return 0;
    const ts = Date.parse(raw);
    return Number.isFinite(ts) ? ts : 0;
  };
  return Object.values(liveSessions)
    .filter((s) => !s.background && !boundKeys.has(s.key))
    .filter((s) => {
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        (s.branch ?? "").toLowerCase().includes(q) ||
        s.hostLabel.toLowerCase().includes(q) ||
        (s.lastUserMessage ?? "").toLowerCase().includes(q) ||
        (s.workspaceName ?? "").toLowerCase().includes(q) ||
        s.provider.toLowerCase().includes(q)
      );
    })
    .sort((a, b) => rank(a) - rank(b) || activityTs(b) - activityTs(a));
}

export function resolveInitialView(
  inboxCount: number,
  hasInitialGoalParam = false,
  preference: DefaultIssueView = "inbox_if_nonempty",
): "inbox" | "issues" {
  if (hasInitialGoalParam) return "issues";
  if (preference === "inbox" || preference === "issues") return preference;
  return inboxCount > 0 ? "inbox" : "issues";
}

export function stripMarkdownPreview(raw: string): string {
  return raw
    .replace(/```[^\n]*\n?([\s\S]*?)```/g, "$1")
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+\.\s+)/gm, "")
    .replace(/(\*\*|__|\*|_|~~)/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function computeRangeSelection(
  orderedIds: readonly string[],
  currentSelected: readonly string[],
  anchorId: string | null,
  targetId: string,
  shiftKey = true,
): string[] {
  if (shiftKey && anchorId && orderedIds.includes(anchorId) && orderedIds.includes(targetId)) {
    const a = orderedIds.indexOf(anchorId);
    const b = orderedIds.indexOf(targetId);
    const [start, end] = a <= b ? [a, b] : [b, a];
    const next = new Set(currentSelected);
    for (let i = start; i <= end; i++) next.add(orderedIds[i]);
    return [...next];
  }
  return currentSelected.includes(targetId)
    ? currentSelected.filter((id) => id !== targetId)
    : [...currentSelected, targetId];
}
