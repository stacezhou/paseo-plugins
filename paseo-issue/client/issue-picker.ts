import type { ComboboxItem } from "@getpaseo/plugin/client/ui";
import {
  formatGoalComboboxLabel,
  type GoalBindingSelection,
} from "../shared/binding-metadata.ts";
import type { Goal, GoalStatus, TrackerSnapshot } from "../shared/contracts.ts";
import { goalOwner, type TrackerHost } from "./fleet-store.ts";

export const CLEAR_ISSUE_ITEM_ID = "__paseo_goal_clear__";

const STATUS_LABEL: Record<GoalStatus, string> = {
  todo: "待启动",
  in_progress: "推进中",
  in_review: "待人审",
  done: "已完成",
};

const STATUS_PRIORITY: Record<GoalStatus, number> = {
  in_progress: 0,
  in_review: 1,
  todo: 2,
  done: 3,
};

const CLEAR_KEYWORDS = "不绑定 清除 取消 解绑 clear none unbind";

export interface GoalCandidate {
  goal: Goal;
  localId: string;
  hubServerId: string;
  hostLabel: string;
}

export interface IssueComboboxItem extends ComboboxItem {
  clear?: true;
  goalId: string;
  hubServerId: string;
  goalLabel: string;
}

function tryUnwrapGoalKey(id: string, fallbackHostId: string): { hostId: string; localId: string } {
  try {
    const owner = goalOwner(id);
    if (typeof owner.hostId === "string" && typeof owner.id === "string") {
      return { hostId: owner.hostId, localId: owner.id };
    }
  } catch {
    // Unscoped raw ID from direct snapshot RPC
  }
  return { hostId: fallbackHostId, localId: id };
}

export function collectGoalCandidates(
  hosts: readonly TrackerHost[],
  fallbackSnapshot: TrackerSnapshot | null,
  currentHostId: string | null,
): GoalCandidate[] {
  const seen = new Set<string>();
  const candidates: GoalCandidate[] = [];

  for (const host of hosts) {
    if (!host.snapshot) continue;
    const hostLabel = host.label || host.snapshot.selfHostLabel || host.hostId;
    for (const goal of host.snapshot.goals) {
      const { hostId, localId } = tryUnwrapGoalKey(goal.id, host.hostId);
      const dedupeKey = `${hostId}:${localId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      candidates.push({
        goal,
        localId,
        hubServerId: hostId,
        hostLabel,
      });
    }
  }

  if (candidates.length === 0 && fallbackSnapshot) {
    const fallbackHostId =
      fallbackSnapshot.selfHostId && fallbackSnapshot.selfHostId !== "local"
        ? fallbackSnapshot.selfHostId
        : currentHostId || "local";
    const hostLabel = fallbackSnapshot.selfHostLabel || fallbackHostId;
    for (const goal of fallbackSnapshot.goals) {
      const { hostId, localId } = tryUnwrapGoalKey(goal.id, fallbackHostId);
      const dedupeKey = `${hostId}:${localId}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      candidates.push({
        goal,
        localId,
        hubServerId: hostId,
        hostLabel,
      });
    }
  }

  return candidates;
}

export function resolveSelectedIssueValue(
  binding: GoalBindingSelection | null,
  candidates: readonly GoalCandidate[],
  currentHostId: string | null,
): ComboboxItem | null {
  if (!binding) return null;
  const matched = candidates.find((candidate) => {
    if (candidate.localId !== binding.goalId) return false;
    if (!binding.hubServerId || binding.hubServerId === "local") {
      return !currentHostId || candidate.hubServerId === currentHostId || candidates.length === 1;
    }
    return candidate.hubServerId === binding.hubServerId;
  });

  if (matched) {
    return {
      id: `${matched.hubServerId}:${matched.localId}`,
      label: formatGoalComboboxLabel(matched.goal),
    };
  }

  return {
    id: `${binding.hubServerId ?? currentHostId ?? "local"}:${binding.goalId}`,
    label: binding.label ?? binding.goalId,
  };
}

export function buildIssueComboboxItems(options: {
  candidates: readonly GoalCandidate[];
  query: string;
  currentHostId: string | null;
  hasSelection: boolean;
  limit?: number;
}): IssueComboboxItem[] {
  const { candidates, currentHostId, hasSelection, limit = 50 } = options;
  const needle = options.query.trim().toLowerCase();
  const tokens = needle ? needle.split(/\s+/).filter(Boolean) : [];

  const nonArchived = candidates.filter((candidate) => !candidate.goal.archivedAt);
  const distinctHosts = new Set(nonArchived.map((candidate) => candidate.hubServerId)).size > 1;
  const hasOpenGoals = nonArchived.some((candidate) => candidate.goal.status !== "done");

  const filtered = nonArchived.filter((candidate) => {
    const { goal, hostLabel } = candidate;
    if (tokens.length === 0) {
      return hasOpenGoals ? goal.status !== "done" : true;
    }
    const haystack = [
      goal.identifier,
      goal.title,
      STATUS_LABEL[goal.status],
      goal.description,
      ...goal.labels.map((label) => `#${label}`),
      ...goal.labels,
      distinctHosts ? hostLabel : "",
    ]
      .join(" ")
      .toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });

  filtered.sort((a, b) => {
    const statusDiff = STATUS_PRIORITY[a.goal.status] - STATUS_PRIORITY[b.goal.status];
    if (statusDiff !== 0) return statusDiff;
    if (currentHostId) {
      const hostDiff =
        (a.hubServerId === currentHostId ? 0 : 1) - (b.hubServerId === currentHostId ? 0 : 1);
      if (hostDiff !== 0) return hostDiff;
    }
    const updatedDiff = b.goal.updatedAt.localeCompare(a.goal.updatedAt);
    if (updatedDiff !== 0) return updatedDiff;
    return a.goal.title.localeCompare(b.goal.title);
  });

  const items: IssueComboboxItem[] = [];
  if (hasSelection && (!needle || CLEAR_KEYWORDS.includes(needle))) {
    items.push({
      id: CLEAR_ISSUE_ITEM_ID,
      label: "不绑定 Issue",
      description: "清除当前选择",
      clear: true,
      goalId: "",
      hubServerId: "",
      goalLabel: "",
    });
  }

  for (const candidate of filtered.slice(0, limit)) {
    const { goal, localId, hubServerId, hostLabel } = candidate;
    const goalLabel = formatGoalComboboxLabel(goal);
    const descParts: string[] = [STATUS_LABEL[goal.status]];
    if (typeof goal.progress === "number" && goal.status !== "done") {
      descParts.push(`${goal.progress}%`);
    }
    if (goal.labels.length > 0) {
      descParts.push(goal.labels.slice(0, 2).map((label) => `#${label}`).join(" "));
    }
    if (distinctHosts && currentHostId && hubServerId !== currentHostId && hostLabel) {
      descParts.push(hostLabel);
    }

    items.push({
      id: `${hubServerId}:${localId}`,
      label: goalLabel,
      description: descParts.join(" · "),
      goalId: localId,
      hubServerId,
      goalLabel,
    });
  }

  return items;
}
