import { useMemo, useState, useSyncExternalStore } from "react";
import type { z } from "zod";
import {
  addGoalComment, approveSessionPermission, archiveGoal, bindSession, deleteGoalComment,
  dispatchGoalSession, listGoalTimeline, patchGoal, refreshSessions, removeGoal,
  resolveGoalAttention, resumeGoalSession, saveGoal, unbindSession,
  type CommentAttentionKind, type GoalCommentEntry, type GoalInput, type GoalPatch, type GoalStatus,
  type GoalTimelineListOutput, type TrackerSnapshot,
} from "../shared/contracts.ts";
import { fleetStore, goalOwner, localGoalInput, mergeFleet, resolveEffectiveStorageHosts, scopeSnapshot, scopeTimelineEntry, type FleetStore } from "./fleet-store.ts";

export function createFleetGoalActions(store: FleetStore, defaultHostId: string, hostFilter: string | null, track: (work: () => Promise<TrackerSnapshot>) => Promise<TrackerSnapshot> = (work) => work()) {
  const hosts = store.read();
  const effectiveHosts = resolveEffectiveStorageHosts(hosts);
  const exclusiveHostId = store.getExclusiveHost();
  const singleEffectiveHostId = effectiveHosts.length === 1 ? effectiveHosts[0].hostId : null;
  const createHostId = exclusiveHostId ?? hostFilter ?? singleEffectiveHostId ?? defaultHostId;

  const run = async (hostId: string, work: (client: ReturnType<FleetStore["requireHost"]>["client"]) => Promise<TrackerSnapshot>) => {
    const resolved = store.requireHost(hostId);
    return track(async () => {
      const next = await work(resolved.client);
      store.apply(resolved.hostId, resolved.client, next);
      return next;
    });
  };

  const ownerHost = (key: string) => goalOwner(key).hostId;
  return {
    createHostId,
    saveGoal: (input: GoalInput, targetHostId?: string) => {
      const hostId = targetHostId ?? (input.id ? ownerHost(input.id) : input.parentId ? ownerHost(input.parentId) : createHostId);
      return run(hostId, (client) => client.rpc(saveGoal, localGoalInput(input, hostId)));
    },
    patchGoal: (input: GoalPatch) => run(ownerHost(input.id), (client) => client.rpc(patchGoal, localGoalInput(input, ownerHost(input.id)))),
    archiveGoal: (key: string, archived: boolean) => {
      const { hostId, id } = goalOwner(key);
      return run(hostId, (client) => client.rpc(archiveGoal, { id, archived }));
    },
    removeGoal: (key: string, cascade = false) => {
      const { hostId, id } = goalOwner(key);
      return run(hostId, (client) => client.rpc(removeGoal, { id, cascade }));
    },
    bindSession: (input: z.input<typeof bindSession.input>) => {
      const { hostId, id } = goalOwner(input.goalId);
      return run(hostId, (client) => client.rpc(bindSession, { ...input, goalId: id }));
    },
    unbindSession: (key: string, agentId: string, serverId?: string) => {
      const { hostId, id } = goalOwner(key);
      return run(hostId, (client) => client.rpc(unbindSession, { goalId: id, agentId, serverId }));
    },
    approvePermission: (key: string, serverId: string, agentId: string, requestId?: string) => {
      return run(ownerHost(key), (client) => client.rpc(approveSessionPermission, { serverId, agentId, requestId }));
    },
    resumeSession: (key: string, serverId: string, agentId: string, prompt?: string) => {
      const { hostId, id } = goalOwner(key);
      return run(hostId, (client) => client.rpc(resumeGoalSession, { goalId: id, serverId, agentId, prompt }));
    },
    dispatchSession: (input: { goalId: string; serverId?: string; workspaceId?: string; provider?: string; prompt?: string }) => {
      const { hostId, id } = goalOwner(input.goalId);
      return run(hostId, (client) => client.rpc(dispatchGoalSession, { ...input, goalId: id }));
    },
    refreshSessions: async () => {
      const results = await Promise.allSettled(hosts.filter((h) => h.client && (!hostFilter || h.hostId === hostFilter))
        .map((h) => run(h.hostId, (client) => client.rpc(refreshSessions, {}))));
      const failed = results.find((r) => r.status === "rejected");
      if (failed?.status === "rejected") throw failed.reason;
    },
    refreshSessionsQuietly: async () => {
      await Promise.allSettled(
        hosts
          .filter((h) => h.client && (!hostFilter || h.hostId === hostFilter))
          .map(async (h) => {
            const client = h.client;
            if (!client) return;
            const next = await client.rpc(refreshSessions, {});
            store.apply(h.hostId, client, next);
          }),
      );
    },
    listTimeline: async (
      key: string,
      options?: { limit?: number; kind?: "all" | "comment" | "activity" },
    ): Promise<GoalTimelineListOutput> => {
      const { hostId, id } = goalOwner(key);
      const resolved = store.requireHost(hostId);
      const res = await resolved.client.rpc(listGoalTimeline, { goalId: id, ...options });
      return {
        total: res.total,
        entries: res.entries.map((entry) => scopeTimelineEntry(resolved.hostId, entry)),
      };
    },
    addComment: async (input: {
      goalId: string;
      body: string;
      nextStatus?: GoalStatus;
      needsHuman?: boolean;
      attentionKind?: CommentAttentionKind;
      replyToId?: string;
      resolveAttentionId?: string;
      notifyAgent?: boolean;
    }): Promise<{ snapshot: TrackerSnapshot; entry: GoalCommentEntry }> => {
      const { hostId, id } = goalOwner(input.goalId);
      const resolved = store.requireHost(hostId);
      let entry!: GoalCommentEntry;
      const snap = await track(async () => {
        const res = await resolved.client.rpc(addGoalComment, { ...input, goalId: id });
        store.apply(resolved.hostId, resolved.client, res.snapshot);
        entry = scopeTimelineEntry(resolved.hostId, res.entry) as GoalCommentEntry;
        return scopeSnapshot(resolved.hostId, res.snapshot);
      });
      return { snapshot: snap, entry };
    },
    resolveAttention: (goalId: string, entryId: string, action: "resolve" | "dismiss" = "resolve", resolution?: string) => {
      const { hostId, id } = goalOwner(goalId);
      return run(hostId, (client) => client.rpc(resolveGoalAttention, { goalId: id, entryId, action, resolution }));
    },
    deleteComment: (key: string, entryId: string) => {
      const { hostId, id } = goalOwner(key);
      return run(hostId, (client) => client.rpc(deleteGoalComment, { goalId: id, entryId }));
    },
  };
}

export function useFleetGoalTracker(defaultHostId: string, hostFilter: string | null) {
  const hosts = useSyncExternalStore(fleetStore.subscribe, fleetStore.read, fleetStore.read);
  const effectiveHosts = useMemo(() => resolveEffectiveStorageHosts(hosts), [hosts]);
  const effectiveFilter = fleetStore.getExclusiveHost() || effectiveHosts.length <= 1 ? null : hostFilter;
  const snapshot = useMemo(() => mergeFleet(hosts, effectiveFilter), [hosts, effectiveFilter]);
  const [pending, setPending] = useState(0);
  const track = async (work: () => Promise<TrackerSnapshot>) => {
    setPending((n) => n + 1);
    try {
      return await work();
    } finally {
      setPending((n) => n - 1);
    }
  };
  return {
    ...createFleetGoalActions(fleetStore, defaultHostId, effectiveFilter, track),
    hosts: effectiveHosts,
    snapshot,
    busy: pending > 0,
    loading: !snapshot && !hosts.some((h) => h.error && (!effectiveFilter || h.hostId === effectiveFilter)),
    error: snapshot?.error ?? hosts.filter((h) => h.error && (!effectiveFilter || h.hostId === effectiveFilter)).map((h) => `${h.label}: ${h.error}`).join("；"),
  };
}
