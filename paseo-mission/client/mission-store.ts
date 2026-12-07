import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { getSnapshot, subscribeMission, type MissionSnapshot } from "../shared/contracts";

let currentSnapshot: MissionSnapshot | null = null;
const listeners = new Set<() => void>();

export function setMissionSnapshot(snapshot: MissionSnapshot) {
  currentSnapshot = snapshot;
  for (const listener of listeners) listener();
}

export function clearMissionSnapshot() {
  currentSnapshot = null;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useSharedMissionSnapshot(): MissionSnapshot | null {
  return useSyncExternalStore(subscribe, () => currentSnapshot, () => null);
}

export function useMissionControl() {
  const toast = useToast();
  const readSnapshot = useRpc(getSnapshot);
  const shared = useSharedMissionSnapshot();
  const [local, setLocal] = useState<MissionSnapshot | null>(shared);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const mounted = useRef(false);
  const applySnapshot = useCallback((next: MissionSnapshot) => {
    setMissionSnapshot(next);
    if (mounted.current) {
      setLocal(next);
      setError(null);
    }
  }, []);

  const subInput = useMemo(() => ({}), []);
  useSubscription(subscribeMission, subInput, applySnapshot);

  const refresh = useCallback(async () => {
    try {
      applySnapshot(await readSnapshot({}));
    } catch (cause) {
      if (mounted.current) setError(cause instanceof Error ? cause.message : String(cause));
    }
  }, [readSnapshot, applySnapshot]);

  useEffect(() => {
    mounted.current = true;
    void refresh();
    return () => {
      mounted.current = false;
    };
  }, [refresh]);

  const mutate = useCallback(
    async (op: () => Promise<MissionSnapshot>, msg?: string, onOk?: () => void) => {
      setBusy(true);
      setError(null);
      try {
        applySnapshot(await op());
        onOk?.();
        if (msg) toast.show(msg, { variant: "success", durationMs: 1800 });
      } catch (cause) {
        const text = cause instanceof Error ? cause.message : String(cause);
        if (mounted.current) setError(text);
        toast.error(text);
      } finally {
        if (mounted.current) setBusy(false);
      }
    },
    [applySnapshot, toast],
  );

  const clearError = useCallback(() => setError(null), []);

  const snapshot = local ?? shared;
  return {
    snapshot,
    busy,
    error: error ?? snapshot?.error ?? null,
    refresh,
    mutate,
    clearError,
  };
}
