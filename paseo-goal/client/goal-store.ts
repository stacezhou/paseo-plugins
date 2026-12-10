import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  addGoalComment,
  approveSessionPermission,
  archiveGoal,
  bindSession,
  deleteGoalComment,
  dispatchGoalSession,
  getSnapshot,
  listGoalTimeline,
  patchGoal,
  refreshSessions,
  removeGoal,
  resolveGoalAttention,
  resumeGoalSession,
  saveGoal,
  subscribeTracker,
  unbindSession,
  type CommentAttentionKind,
  type GoalInput,
  type GoalPatch,
  type GoalStatus,
  type TrackerSnapshot,
} from "../shared/contracts";

let sharedSnapshot: TrackerSnapshot | null = null;
const listeners = new Set<() => void>();

export function setTrackerSnapshot(next: TrackerSnapshot | null): void {
  sharedSnapshot = next;
  for (const l of listeners) l();
}

export function clearTrackerSnapshot(): void {
  sharedSnapshot = null;
  for (const l of listeners) l();
}

function subscribeShared(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSharedTrackerSnapshot(): TrackerSnapshot | null {
  return useSyncExternalStore(
    subscribeShared,
    () => sharedSnapshot,
    () => sharedSnapshot,
  );
}

const EMPTY_SUB_INPUT = {} as const;

export function useGoalTracker() {
  const rpcGetSnapshot = useRpc(getSnapshot);
  const rpcSaveGoal = useRpc(saveGoal);
  const rpcPatchGoal = useRpc(patchGoal);
  const rpcArchiveGoal = useRpc(archiveGoal);
  const rpcRemoveGoal = useRpc(removeGoal);
  const rpcBindSession = useRpc(bindSession);
  const rpcUnbindSession = useRpc(unbindSession);
  const rpcApprovePermission = useRpc(approveSessionPermission);
  const rpcResumeSession = useRpc(resumeGoalSession);
  const rpcDispatchSession = useRpc(dispatchGoalSession);
  const rpcRefreshSessions = useRpc(refreshSessions);
  const rpcListTimeline = useRpc(listGoalTimeline);
  const rpcAddComment = useRpc(addGoalComment);
  const rpcResolveAttention = useRpc(resolveGoalAttention);
  const rpcDeleteComment = useRpc(deleteGoalComment);

  const shared = useSharedTrackerSnapshot();
  const [localSnap, setLocalSnap] = useState<TrackerSnapshot | null>(shared);
  const [busy, setBusy] = useState(false);

  const apply = useCallback((next: TrackerSnapshot): TrackerSnapshot => {
    setTrackerSnapshot(next);
    setLocalSnap(next);
    return next;
  }, []);

  const sub = useSubscription(subscribeTracker, EMPTY_SUB_INPUT, apply);

  useEffect(() => {
    let active = true;
    void rpcGetSnapshot({})
      .then((res) => {
        if (!active) return;
        apply(res);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [rpcGetSnapshot, apply]);

  const run = useCallback(async <T,>(fn: () => Promise<T>): Promise<T> => {
    setBusy(true);
    try {
      return await fn();
    } finally {
      setBusy(false);
    }
  }, []);

  const snapshot: TrackerSnapshot | null = localSnap ?? shared;
  const subError = sub.status === "error" ? sub.error.message : null;

  return {
    snapshot,
    busy,
    loading: !snapshot && sub.status !== "error",
    error: subError ?? snapshot?.error ?? null,
    saveGoal: useCallback((input: GoalInput) => run(() => rpcSaveGoal(input).then(apply)), [rpcSaveGoal, run, apply]),
    patchGoal: useCallback((patch: GoalPatch) => run(() => rpcPatchGoal(patch).then(apply)), [rpcPatchGoal, run, apply]),
    archiveGoal: useCallback((id: string, archived: boolean) => run(() => rpcArchiveGoal({ id, archived }).then(apply)), [rpcArchiveGoal, run, apply]),
    removeGoal: useCallback((id: string, cascade = false) => run(() => rpcRemoveGoal({ id, cascade }).then(apply)), [rpcRemoveGoal, run, apply]),
    bindSession: useCallback(
      (input: {
        goalId: string;
        serverId?: string;
        hostLabel?: string;
        agentId: string;
        workspaceId?: string | null;
        workspaceName?: string | null;
        title?: string;
        provider?: string;
        role?: "primary" | "handoff" | "helper" | "subagent";
      }) => run(() => rpcBindSession(input).then(apply)),
      [rpcBindSession, run, apply],
    ),
    unbindSession: useCallback(
      (goalId: string, agentId: string, serverId?: string) => run(() => rpcUnbindSession({ goalId, serverId, agentId }).then(apply)),
      [rpcUnbindSession, run, apply],
    ),
    approvePermission: useCallback(
      (serverId: string, agentId: string, requestId?: string) =>
        run(() => rpcApprovePermission({ serverId, agentId, requestId }).then(apply)),
      [rpcApprovePermission, run, apply],
    ),
    resumeSession: useCallback(
      (goalId: string, serverId: string, agentId: string, prompt?: string) =>
        run(() => rpcResumeSession({ goalId, serverId, agentId, prompt }).then(apply)),
      [rpcResumeSession, run, apply],
    ),
    dispatchSession: useCallback(
      (input: { goalId: string; serverId?: string; workspaceId?: string; provider?: string; prompt?: string }) =>
        run(() => rpcDispatchSession(input).then(apply)),
      [rpcDispatchSession, run, apply],
    ),
    refreshSessions: useCallback(() => run(() => rpcRefreshSessions({}).then(apply)), [rpcRefreshSessions, run, apply]),
    listTimeline: useCallback(
      (goalId: string, options?: { limit?: number; kind?: "all" | "comment" | "activity" }) =>
        rpcListTimeline({ goalId, ...options }),
      [rpcListTimeline],
    ),
    addComment: useCallback(
      (input: {
        goalId: string;
        body: string;
        nextStatus?: GoalStatus;
        needsHuman?: boolean;
        attentionKind?: CommentAttentionKind;
        replyToId?: string;
        resolveAttentionId?: string;
        notifyAgent?: boolean;
      }) =>
        run(async () => {
          const res = await rpcAddComment(input);
          apply(res.snapshot);
          return res;
        }),
      [rpcAddComment, run, apply],
    ),
    resolveAttention: useCallback(
      (goalId: string, entryId: string, action: "resolve" | "dismiss" = "resolve", resolution?: string) =>
        run(() => rpcResolveAttention({ goalId, entryId, action, resolution }).then(apply)),
      [rpcResolveAttention, run, apply],
    ),
    deleteComment: useCallback(
      (goalId: string, entryId: string) => run(() => rpcDeleteComment({ goalId, entryId }).then(apply)),
      [rpcDeleteComment, run, apply],
    ),
  };
}

export function useLiveClock(active: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return nowMs;
}
