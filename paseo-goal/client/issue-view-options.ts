import type { Goal, LiveSession } from "../shared/contracts.ts";
import { getEffectiveBoundSessions, boundSessionKey } from "../shared/health.ts";
import { deadlineEndMs } from "../shared/deadline.ts";

export interface IssueViewOptions {
  grouping: "status" | "priority" | "none";
  ordering: "priority" | "attention" | "updated" | "created" | "due" | "title";
  reversed: boolean;
  completed: "all" | "none" | "week";
  showSubIssues: boolean;
}

export const DEFAULT_ISSUE_VIEW: IssueViewOptions = {
  grouping: "status", ordering: "priority", reversed: false, completed: "none", showSubIssues: true,
};
export const DEFAULT_INBOX_VIEW: IssueViewOptions = {
  grouping: "none", ordering: "attention", reversed: false, completed: "all", showSubIssues: true,
};

export interface PropertyFilters {
  statuses?: readonly Goal["status"][];
  priorities?: readonly number[];
  provider?: string | null;
  relation?: "root" | "child" | "dependencies" | null;
  due?: "overdue" | "week" | "none" | null;
}

export function matchesIssueProperties(
  goal: Goal,
  filters: PropertyFilters,
  liveSessions: Readonly<Record<string, LiveSession>> = {},
  nowMs = Date.now(),
): boolean {
  if (filters.statuses?.length && !filters.statuses.includes(goal.status)) return false;
  if (filters.priorities?.length && !filters.priorities.includes(goal.priority)) return false;
  if (filters.provider && !getEffectiveBoundSessions(goal, liveSessions).some((session) =>
    (liveSessions[boundSessionKey(session)]?.provider || session.provider) === filters.provider)) return false;
  if (filters.relation === "root" && goal.parentId) return false;
  if (filters.relation === "child" && !goal.parentId) return false;
  if (filters.relation === "dependencies" && !goal.dependencies.length) return false;
  if (filters.due === "none" && goal.dueAt) return false;
  if (filters.due === "overdue" || filters.due === "week") {
    const due = deadlineEndMs(goal.dueAt) ?? NaN;
    if (!Number.isFinite(due) || goal.status === "done") return false;
    if (filters.due === "overdue" && due >= nowMs) return false;
    if (filters.due === "week" && (due < nowMs || due > nowMs + 7 * 86400000)) return false;
  }
  return true;
}

export function matchesIssueDisplay(goal: Goal, options: IssueViewOptions, nowMs = Date.now()): boolean {
  if (!options.showSubIssues && goal.parentId) return false;
  if (goal.status !== "done" || options.completed === "all") return true;
  if (options.completed === "none") return false;
  const completedAt = goal.completedAt ? Date.parse(goal.completedAt) : NaN;
  return Number.isFinite(completedAt) && completedAt >= nowMs - 7 * 86400000 && completedAt <= nowMs;
}

export function compareIssues(a: Goal, b: Goal, options: IssueViewOptions): number {
  let result = 0;
  switch (options.ordering) {
    case "priority": {
      // Unset priority stays last in either direction.
      if (!a.priority !== !b.priority) return a.priority ? -1 : 1;
      result = a.priority - b.priority;
      break;
    }
    case "updated": result = b.updatedAt.localeCompare(a.updatedAt); break;
    case "created": result = b.createdAt.localeCompare(a.createdAt); break;
    case "due": {
      const dueA = deadlineEndMs(a.dueAt) ?? NaN;
      const dueB = deadlineEndMs(b.dueAt) ?? NaN;
      if (Number.isFinite(dueA) !== Number.isFinite(dueB)) return Number.isFinite(dueA) ? -1 : 1;
      result = Number.isFinite(dueA) ? dueA - dueB : 0;
      break;
    }
    case "title": result = a.title.localeCompare(b.title, "zh-CN", { numeric: true }); break;
    case "attention": return 0; // Inbox already supplies attention severity and event recency.
  }
  return options.reversed ? -result : result;
}
