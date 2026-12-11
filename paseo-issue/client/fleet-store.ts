import type { PluginClientContext } from "@getpaseo/plugin/client";
import { getIssuePriority } from "../shared/priority.ts";
import type {
  Goal,
  GoalInput,
  GoalPatch,
  GoalTimelineEntry,
  TimelineActor,
  TrackerSnapshot,
} from "../shared/contracts.ts";

export const goalKey = (hostId: string, id: string): string => JSON.stringify([hostId, id]);

export function goalOwner(key: string): { hostId: string; id: string } {
  const [hostId, id] = JSON.parse(key) as [string, string];
  return { hostId, id };
}

function localGoalId(key: string, hostId: string): string {
  const owner = goalOwner(key);
  if (owner.hostId !== hostId) throw new Error("父目标和依赖必须属于同一主机。");
  return owner.id;
}

export function localGoalInput<T extends GoalInput | GoalPatch>(input: T, hostId: string): T {
  return {
    ...input,
    ...(input.id ? { id: localGoalId(input.id, hostId) } : {}),
    ...(input.parentId ? { parentId: localGoalId(input.parentId, hostId) } : {}),
    ...(input.dependencies ? { dependencies: input.dependencies.map((id) => localGoalId(id, hostId)) } : {}),
  };
}

function scopeActor(hostId: string, actor: TimelineActor): TimelineActor {
  return actor.serverId === "local" ? { ...actor, serverId: hostId } : actor;
}

export function scopeTimelineEntry(hostId: string, entry: GoalTimelineEntry): GoalTimelineEntry {
  const sessionHost = (id: string) => id === "local" ? hostId : id;
  if (entry.kind === "comment") {
    return {
      ...entry,
      goalId: goalKey(hostId, entry.goalId),
      author: scopeActor(hostId, entry.author),
    };
  }
  const event = entry.event;
  const scopedEvent =
    event.type === "session_bound" || event.type === "session_unbound"
      ? { ...event, serverId: sessionHost(event.serverId) }
      : event.type === "parent_changed"
        ? {
            ...event,
            fromId: event.fromId ? goalKey(hostId, event.fromId) : null,
            toId: event.toId ? goalKey(hostId, event.toId) : null,
          }
        : event;
  return {
    ...entry,
    goalId: goalKey(hostId, entry.goalId),
    actor: scopeActor(hostId, entry.actor),
    event: scopedEvent,
  };
}

export function scopeSnapshot(hostId: string, snapshot: TrackerSnapshot): TrackerSnapshot {
  const sessionHost = (id: string) => id === "local" ? hostId : id;
  const sessionKey = (key: string) => key.startsWith("local:") ? `${hostId}:${key.slice(6)}` : key;
  return {
    ...snapshot,
    selfHostId: hostId,
    hosts: snapshot.hosts.map((h) => ({ ...h, serverId: sessionHost(h.serverId) })),
    goals: snapshot.goals.map((g): Goal => ({
      ...g,
      priority: getIssuePriority(g.priority).value,
      id: goalKey(hostId, g.id),
      parentId: g.parentId ? goalKey(hostId, g.parentId) : null,
      dependencies: g.dependencies.map((id) => goalKey(hostId, id)),
      sessions: g.sessions.map((s) => ({
        ...s,
        serverId: sessionHost(s.serverId),
        ...(s.parentSessionKey ? { parentSessionKey: sessionKey(s.parentSessionKey) } : {}),
      })),
      excludedSessions: (g.excludedSessions ?? []).map(sessionKey),
      tasks: g.tasks.map((task) => ({ ...task, serverId: sessionHost(task.serverId) })),
      openAttentions: (g.openAttentions ?? []).map((item) => ({ ...item, author: scopeActor(hostId, item.author) })),
      origin: {
        ...g.origin,
        ...(g.origin.sourceSessionKey ? { sourceSessionKey: sessionKey(g.origin.sourceSessionKey) } : {}),
        ...(g.origin.createdBySessionKey ? { createdBySessionKey: sessionKey(g.origin.createdBySessionKey) } : {}),
      },
      recovery: {
        ...g.recovery,
        pendingCheck: g.recovery.pendingCheck ? { ...g.recovery.pendingCheck, sessionKey: sessionKey(g.recovery.pendingCheck.sessionKey) } : null,
        dismissedErrors: Object.fromEntries(
          Object.entries(g.recovery.dismissedErrors ?? {}).map(([k, v]) => [sessionKey(k), v]),
        ),
      },
    })),
    liveSessions: Object.fromEntries(Object.values(snapshot.liveSessions).map((s) => {
      const serverId = sessionHost(s.serverId);
      const key = `${serverId}:${s.agentId}`;
      return [key, { ...s, key, serverId, parentSessionKey: s.parentSessionKey ? sessionKey(s.parentSessionKey) : null }];
    })),
  };
}

export interface TrackerHost {
  hostId: string;
  label: string;
  client: Pick<PluginClientContext, "rpc"> | null;
  snapshot: TrackerSnapshot | null;
  error: string | null;
  sourceHubId?: string | null;
}

function detectSourceHubId(hostId: string, snapshot: TrackerSnapshot): string | null {
  if (!snapshot.selfHostId || snapshot.selfHostId === "local" || snapshot.selfHostId === hostId) {
    return null;
  }
  const hasSelfEntry = snapshot.hosts.some((h) => h.self && h.serverId === snapshot.selfHostId);
  return hasSelfEntry ? null : snapshot.selfHostId;
}

export class FleetStore {
  private allHosts: readonly TrackerHost[] = [];
  private hosts: readonly TrackerHost[] = [];
  private exclusiveHostId: string | null = null;
  private listeners = new Set<() => void>();
  private registrations = new Map<string, symbol>();

  private recomputeVisible(): void {
    this.hosts = this.exclusiveHostId
      ? this.allHosts.filter((h) => h.hostId === this.exclusiveHostId)
      : this.allHosts;
    for (const listener of this.listeners) listener();
  }

  setExclusiveHost(hostId: string | null): void {
    if (this.exclusiveHostId === hostId) return;
    this.exclusiveHostId = hostId;
    this.recomputeVisible();
  }

  getExclusiveHost(): string | null {
    return this.exclusiveHostId;
  }

  read = (): readonly TrackerHost[] => this.hosts;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  register(hostId: string, label: string, client: TrackerHost["client"]) {
    const token = Symbol();
    this.registrations.set(hostId, token);
    const previous = this.allHosts.find((h) => h.hostId === hostId);
    let current: TrackerHost = { hostId, label, client, snapshot: previous?.snapshot ?? null, error: null };
    const publish = () => {
      this.allHosts = this.allHosts.some((h) => h.hostId === hostId)
        ? this.allHosts.map((h) => h.hostId === hostId ? current : h)
        : [...this.allHosts, current];
      this.recomputeVisible();
    };
    const active = () => this.registrations.get(hostId) === token;
    publish();
    return {
      update: (snapshot: TrackerSnapshot) => {
        if (!active()) return;
        current = {
          ...current,
          snapshot: scopeSnapshot(hostId, snapshot),
          error: snapshot.error,
          sourceHubId: detectSourceHubId(hostId, snapshot),
        };
        publish();
      },
      fail: (error: unknown) => {
        if (!active()) return;
        current = { ...this.allHosts.find((h) => h.hostId === hostId)!, error: error instanceof Error ? error.message : String(error) };
        publish();
      },
      dispose: () => {
        if (!active()) return;
        this.registrations.delete(hostId);
        current = { ...this.allHosts.find((h) => h.hostId === hostId)!, client: null, error: "主机离线" };
        publish();
      },
    };
  }

  requireHost(hostId: string): TrackerHost & { client: NonNullable<TrackerHost["client"]> } {
    const targetId = this.exclusiveHostId ?? hostId;
    const host = this.hosts.find((h) => h.hostId === targetId);
    if (!host?.client) throw new Error(`目标主机 ${host?.label ?? targetId} 当前离线。`);
    return host as TrackerHost & { client: NonNullable<TrackerHost["client"]> };
  }

  apply(hostId: string, client: TrackerHost["client"], snapshot: TrackerSnapshot): void {
    const host = this.allHosts.find((h) => h.hostId === hostId);
    if (host?.client !== client) return;
    this.allHosts = this.allHosts.map((h) =>
      h === host
        ? {
            ...h,
            snapshot: scopeSnapshot(hostId, snapshot),
            error: snapshot.error,
            sourceHubId: detectSourceHubId(hostId, snapshot),
          }
        : h,
    );
    this.recomputeVisible();
  }
}

// Paseo evaluates one client bundle per installation. Share only the fleet directory;
// each entry retains its own installation's RPC capability and lifetime.
const FLEET = Symbol.for("paseo-issue.fleet.v1");
const globalFleet = globalThis as unknown as Record<symbol, FleetStore | undefined>;
export const fleetStore = globalFleet[FLEET] ?? (globalFleet[FLEET] = new FleetStore());

/**
 * Collapses redundant storage hosts so the UI does not prompt for host selection
 * when there is a single logical goal store:
 * - Multiple daemons proxying the same central Issue Hub (`sourceHubId`) collapse to one.
 * - A child host managed by a Paseo Federation Hub (`A -> B`) with no local goals of its own
 *   collapses under its managing hub A.
 */
export function resolveEffectiveStorageHosts(hosts: readonly TrackerHost[]): TrackerHost[] {
  // 1. Deduplicate daemons pointing at the same central Issue Hub
  const deduped: TrackerHost[] = [];
  const hubIndexById = new Map<string, number>();
  for (const host of hosts) {
    const hubId = host.sourceHubId;
    if (!hubId) {
      deduped.push(host);
      continue;
    }
    const existingIdx = hubIndexById.get(hubId);
    if (existingIdx === undefined) {
      hubIndexById.set(hubId, deduped.length);
      deduped.push(host);
    } else {
      const existing = deduped[existingIdx];
      const existingHealthy = Boolean(existing.client) && !existing.error;
      const nextHealthy = Boolean(host.client) && !host.error;
      if (!existingHealthy && nextHealthy) {
        deduped[existingIdx] = host;
      }
    }
  }

  // 2. Identify child hosts managed by an online Paseo Federation Hub
  const managedChildIds = new Set<string>();
  for (const host of deduped) {
    if (!host.snapshot || host.sourceHubId) continue;
    for (const remote of host.snapshot.hosts) {
      if (remote.serverId && remote.serverId !== host.hostId && remote.serverId !== "local") {
        managedChildIds.add(remote.serverId);
      }
    }
  }

  const hasHealthyHubHost = deduped.some(
    (h) => Boolean(h.sourceHubId) && Boolean(h.client) && !h.error,
  );
  const filtered = deduped.filter((host) => {
    if (hasHealthyHubHost && !host.snapshot && host.error) return false;
    if (!managedChildIds.has(host.hostId)) return true;
    // Keep child host visible only if it still has its own non-empty local goals
    return (host.snapshot?.goals.length ?? 0) > 0;
  });

  return filtered.length > 0 ? filtered : deduped;
}

export function mergeFleet(hosts: readonly TrackerHost[], hostId: string | null): TrackerSnapshot | null {
  const selected = hosts.filter((h) => !hostId || h.hostId === hostId);
  const rawSnapshots = selected.flatMap((h) => h.snapshot ? [{ host: h, snapshot: h.snapshot }] : []);
  if (rawSnapshots.length === 0) return null;

  // Deduplicate snapshots proxied from the same central Issue Hub across multiple daemons
  // so issues are never duplicated N times when the client itself isn't in direct-Hub mode.
  const snapshots: Array<{ host: TrackerHost; snapshot: TrackerSnapshot }> = [];
  const hubIndexById = new Map<string, number>();
  for (const item of rawSnapshots) {
    const hubId = item.host.sourceHubId;
    if (!hubId) {
      snapshots.push(item);
      continue;
    }
    const existingIdx = hubIndexById.get(hubId);
    if (existingIdx === undefined) {
      hubIndexById.set(hubId, snapshots.length);
      snapshots.push(item);
    } else {
      const existing = snapshots[existingIdx];
      const existingHealthy = Boolean(existing.host.client) && !existing.host.error;
      const nextHealthy = Boolean(item.host.client) && !item.host.error;
      if (!existingHealthy && nextHealthy) {
        snapshots[existingIdx] = item;
      }
    }
  }
  const liveSessions: TrackerSnapshot["liveSessions"] = {};
  const directory = new Map<string, TrackerSnapshot["hosts"][number]>();
  for (const { host, snapshot } of snapshots) {
    for (const h of snapshot.hosts) directory.set(h.serverId, { ...h, self: false });
    for (const [key, live] of Object.entries(snapshot.liveSessions)) {
      // Prefer an online session and its own host's telemetry over another hub's copy.
      const next = { ...live, hostOnline: Boolean(host.client) && live.hostOnline };
      if (!liveSessions[key] || (!liveSessions[key].hostOnline && next.hostOnline) || (next.hostOnline && live.serverId === host.hostId)) {
        liveSessions[key] = next;
      }
    }
  }
  for (const host of hosts) {
    directory.set(host.hostId, { serverId: host.hostId, label: host.label, self: false, status: host.client ? "online" : "offline" });
  }
  const hasHealthyHubSnapshot = snapshots.some(
    ({ host }) => Boolean(host.sourceHubId) && Boolean(host.client) && !host.error,
  );
  return {
    selfHostId: hostId ?? snapshots[0].host.hostId,
    selfHostLabel: selected[0]?.label ?? "",
    hosts: [...directory.values()],
    // The shared fleet survives reloads and may still contain older host snapshots.
    goals: snapshots.flatMap(({ snapshot }) => snapshot.goals.map((goal) => {
      const priority = getIssuePriority(goal.priority).value;
      return goal.priority === priority ? goal : { ...goal, priority };
    })),
    liveSessions,
    // When a healthy central Issue Hub snapshot is already loaded, suppress redundant
    // proxy/network errors from other isolated daemons so users aren't confused by noise.
    error: hasHealthyHubSnapshot
      ? null
      : selected.filter((h) => h.error).map((h) => `${h.label}: ${h.error}`).join("；") || null,
  };
}
