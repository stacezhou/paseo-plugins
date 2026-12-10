import type { Goal } from "../shared/contracts.ts";
import { wouldCreateParentCycle } from "../shared/health.ts";
import { goalOwner } from "./fleet-store.ts";

function owningHost(id: string): string {
  try {
    return goalOwner(id).hostId;
  } catch {
    return "local";
  }
}

export function findBindableSubIssues(goals: readonly Goal[], parent: Goal, query: string): Goal[] {
  if (parent.archivedAt) return [];
  const hostId = owningHost(parent.id);
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return goals.filter((candidate) => {
    if (candidate.archivedAt || candidate.id === parent.id || candidate.parentId === parent.id) return false;
    if (owningHost(candidate.id) !== hostId || wouldCreateParentCycle(goals, candidate.id, parent.id)) return false;
    const text = `${candidate.identifier ?? ""} ${candidate.title}`.toLowerCase();
    return tokens.every((token) => text.includes(token));
  });
}
