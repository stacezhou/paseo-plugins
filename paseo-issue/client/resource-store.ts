import { useSyncExternalStore } from "react";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  getResourceSnapshot,
  refreshResources,
  removeResource,
  requestResourceLease,
  resolveResourceProposal,
  saveResource,
  startSpeculativeBranch,
  subscribeResources,
  transitionResourceLease,
  updateSpeculativeBranch,
  type LeaseRequestInput,
  type ResourceInput,
  type ResourceSnapshot,
  type SpeculativeBranchStartInput,
  type SpeculativeBranchStatus,
} from "../shared/resources";

export interface ResourceStoreState {
  snapshot: ResourceSnapshot | null;
  error: string | null;
  connected: boolean;
}

type RpcClient = Pick<PluginClientContext, "rpc" | "subscribe">;

let state: ResourceStoreState = { snapshot: null, error: null, connected: false };
let activeClient: RpcClient | null = null;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function setResourceSnapshot(snapshot: ResourceSnapshot): void {
  state = { snapshot, error: null, connected: true };
  emit();
}

export function setResourceError(error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  state = { ...state, error: message };
  emit();
}

export function clearResourceStore(): void {
  activeClient = null;
  state = { snapshot: null, error: null, connected: false };
  emit();
}

export function connectResourceTracker(client: RpcClient): () => void {
  let stopped = false;
  let revision = 0;
  activeClient = client;

  void client
    .rpc(getResourceSnapshot, {})
    .then((snap) => {
      if (!stopped && revision === 0) setResourceSnapshot(snap);
    })
    .catch((err) => {
      if (!stopped) setResourceError(err);
    });

  const unsub = client.subscribe(
    subscribeResources,
    {},
    (snap) => {
      if (stopped) return;
      revision += 1;
      setResourceSnapshot(snap);
    },
    {
      onClosed: ({ error }) => {
        if (!stopped && error) setResourceError(error);
      },
    },
  );
  void unsub.ready.catch((err) => {
    if (!stopped) setResourceError(err);
  });

  return () => {
    stopped = true;
    unsub();
    if (activeClient === client) activeClient = null;
  };
}

function requireClient(): RpcClient {
  if (!activeClient) throw new Error("资源管理器尚未连接。");
  return activeClient;
}

export async function saveResourceAction(input: ResourceInput): Promise<ResourceSnapshot> {
  const snap = await requireClient().rpc(saveResource, input);
  setResourceSnapshot(snap);
  return snap;
}

export async function removeResourceAction(id: string): Promise<ResourceSnapshot> {
  const snap = await requireClient().rpc(removeResource, { id });
  setResourceSnapshot(snap);
  return snap;
}

export async function refreshResourcesAction(): Promise<ResourceSnapshot> {
  const snap = await requireClient().rpc(refreshResources, {});
  setResourceSnapshot(snap);
  return snap;
}

export async function requestLeaseAction(input: LeaseRequestInput) {
  const res = await requireClient().rpc(requestResourceLease, input);
  setResourceSnapshot(res.snapshot);
  return res;
}

export async function transitionLeaseAction(input: {
  leaseId: string;
  action: "release" | "pause" | "resume" | "spill" | "restore";
  target?: string;
}): Promise<ResourceSnapshot> {
  const snap = await requireClient().rpc(transitionResourceLease, input);
  setResourceSnapshot(snap);
  return snap;
}

export async function resolveProposalAction(input: {
  proposalId: string;
  optionId: string;
}): Promise<ResourceSnapshot> {
  const snap = await requireClient().rpc(resolveResourceProposal, input);
  setResourceSnapshot(snap);
  return snap;
}

export async function startSpeculativeAction(input: SpeculativeBranchStartInput) {
  const res = await requireClient().rpc(startSpeculativeBranch, input);
  setResourceSnapshot(res.snapshot);
  return res;
}

export async function updateSpeculativeAction(input: {
  branchId: string;
  status?: SpeculativeBranchStatus;
  evidenceSummary?: string;
}): Promise<ResourceSnapshot> {
  const snap = await requireClient().rpc(updateSpeculativeBranch, input);
  setResourceSnapshot(snap);
  return snap;
}

export function useResourceStore(): ResourceStoreState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
    () => state,
  );
}
