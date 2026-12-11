import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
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

type RpcClient = Pick<PluginClientContext, "rpc" | "subscribe"> & Partial<Pick<PluginClientContext, "paseo">>;

interface ResourceConnection {
  client: RpcClient;
  hostId: string | null;
  connGen: number;
  revision: number;
  actionSeq: number;
  state: ResourceStoreState;
  stopped: boolean;
  dispose: () => void;
}

const EMPTY_STATE: ResourceStoreState = { snapshot: null, error: null, connected: false };
interface ResourceRegistry {
  connections: Map<number, ResourceConnection>;
  hosts: Map<string, ResourceConnection>;
  listeners: Set<() => void>;
  nextConnGen: number;
}

// As with the fleet screen, installations can evaluate separate copies of this bundle.
const REGISTRY = Symbol.for("paseo-issue.resource-store.v1");
const shared = globalThis as unknown as Record<symbol, ResourceRegistry | undefined>;
const registry = shared[REGISTRY] ?? (shared[REGISTRY] = {
  connections: new Map(), hosts: new Map(), listeners: new Set(), nextConnGen: 0,
});
const { connections, hosts, listeners } = registry;
const ResourceHostContext = createContext<string | null>(null);

export function ResourceHostProvider({ hostId, children }: { hostId: string; children: ReactNode }) {
  return createElement(ResourceHostContext.Provider, { value: hostId }, children);
}

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function implicitHostId(): string | null {
  // An unidentified installation must never borrow another installation's client.
  if (hosts.size !== 1 || [...connections.values()].some((entry) => !entry.stopped && entry.hostId === null)) return null;
  return hosts.keys().next().value ?? null;
}

export function useResourceHostId(): string | null {
  const contextHostId = useContext(ResourceHostContext);
  const inferredHostId = useSyncExternalStore(subscribe, implicitHostId, implicitHostId);
  return contextHostId ?? inferredHostId;
}

function isCurrent(entry: ResourceConnection): boolean {
  return !entry.stopped && connections.get(entry.connGen) === entry &&
    (entry.hostId === null || hosts.get(entry.hostId) === entry);
}

function applySnapshot(entry: ResourceConnection, snapshot: ResourceSnapshot): void {
  entry.revision += 1;
  entry.state = { snapshot, error: null, connected: true };
  emit();
}

function fail(entry: ResourceConnection, error: unknown): void {
  if (!isCurrent(entry)) return;
  entry.revision += 1;
  entry.state = { ...entry.state, error: error instanceof Error ? error.message : String(error), connected: false };
  emit();
}

function requireConnection(hostId?: string | null): ResourceConnection {
  const selectedHostId = hostId ?? implicitHostId();
  if (!selectedHostId) throw new Error("请选择已连接的资源主机，无法确定当前 Host。");
  const entry = hosts.get(selectedHostId);
  if (!entry || !isCurrent(entry)) throw new Error(`资源管理器尚未连接（主机 ${selectedHostId} 连接中）。`);
  return entry;
}

export function setResourceSnapshot(snapshot: ResourceSnapshot, hostId?: string): void {
  applySnapshot(requireConnection(hostId), snapshot);
}

export function setResourceError(error: unknown, hostId?: string): void {
  fail(requireConnection(hostId), error);
}

export function clearResourceStore(hostId?: string): void {
  if (hostId) {
    for (const entry of [...connections.values()]) if (entry.hostId === hostId) entry.dispose();
  } else {
    for (const entry of [...connections.values()]) entry.dispose();
  }
}

export function connectResourceTracker(client: RpcClient, hostId?: string): () => void {
  const entry: ResourceConnection = {
    client, hostId: null, connGen: ++registry.nextConnGen, revision: 0, actionSeq: 0,
    state: EMPTY_STATE, stopped: false, dispose: () => {},
  };
  connections.set(entry.connGen, entry);
  let unsubscribe: (() => void) | undefined;
  entry.dispose = () => {
    if (entry.stopped) return;
    entry.stopped = true;
    unsubscribe?.();
    connections.delete(entry.connGen);
    if (entry.hostId && hosts.get(entry.hostId) === entry) hosts.delete(entry.hostId);
    emit();
  };
  const identify = (id: string) => {
    if (entry.stopped || entry.hostId) return;
    entry.hostId = id;
    const current = hosts.get(id);
    if (!current || current.connGen < entry.connGen) hosts.set(id, entry);
    emit();
  };
  if (hostId) identify(hostId);
  else if (client.paseo) {
    void client.paseo.hosts.list().then(({ self }) => identify(self.serverId)).catch((error) => fail(entry, error));
  } else identify("local");

  void client.rpc(getResourceSnapshot, {}).then((snapshot) => {
    if (isCurrent(entry) && entry.revision === 0 && entry.actionSeq === 0) applySnapshot(entry, snapshot);
  }).catch((error) => {
    if (entry.revision === 0 && entry.actionSeq === 0) fail(entry, error);
  });

  const subscription = client.subscribe(subscribeResources, {}, (snapshot) => {
    if (isCurrent(entry)) applySnapshot(entry, snapshot);
  }, {
    onClosed: ({ error }) => fail(entry, error ?? new Error("资源订阅已断开")),
  });
  unsubscribe = subscription;
  void subscription.ready.catch((error) => {
    if (entry.revision === 0) fail(entry, error);
  });
  return entry.dispose;
}

async function runAction<T>(
  hostId: string | undefined,
  invoke: (client: RpcClient) => Promise<T>,
  snapshotOf: (result: T) => ResourceSnapshot,
): Promise<T> {
  const entry = requireConnection(hostId);
  const connGen = entry.connGen;
  const revision = entry.revision;
  const actionSeq = ++entry.actionSeq;
  const result = await invoke(entry.client);
  if (isCurrent(entry) && entry.connGen === connGen && entry.revision === revision && entry.actionSeq === actionSeq) {
    applySnapshot(entry, snapshotOf(result));
  }
  return result;
}

export function saveResourceAction(input: ResourceInput, hostId?: string): Promise<ResourceSnapshot> {
  return runAction(hostId, (client) => client.rpc(saveResource, input), (snap) => snap);
}

export function removeResourceAction(id: string, hostId?: string): Promise<ResourceSnapshot> {
  return runAction(hostId, (client) => client.rpc(removeResource, { id }), (snap) => snap);
}

export function refreshResourcesAction(hostId?: string): Promise<ResourceSnapshot> {
  return runAction(hostId, (client) => client.rpc(refreshResources, {}), (snap) => snap);
}

export function requestLeaseAction(input: LeaseRequestInput, hostId?: string) {
  return runAction(hostId, (client) => client.rpc(requestResourceLease, input), (res) => res.snapshot);
}

export function transitionLeaseAction(input: {
  leaseId: string;
  action: "release" | "pause" | "resume" | "spill" | "restore";
  target?: string;
}, hostId?: string): Promise<ResourceSnapshot> {
  return runAction(hostId, (client) => client.rpc(transitionResourceLease, input), (snap) => snap);
}

export function resolveProposalAction(input: { proposalId: string; optionId: string }, hostId?: string): Promise<ResourceSnapshot> {
  return runAction(hostId, (client) => client.rpc(resolveResourceProposal, input), (snap) => snap);
}

export function startSpeculativeAction(input: SpeculativeBranchStartInput, hostId?: string) {
  return runAction(hostId, (client) => client.rpc(startSpeculativeBranch, input), (res) => res.snapshot);
}

export function updateSpeculativeAction(input: {
  branchId: string;
  status?: SpeculativeBranchStatus;
  evidenceSummary?: string;
}, hostId?: string): Promise<ResourceSnapshot> {
  return runAction(hostId, (client) => client.rpc(updateSpeculativeBranch, input), (snap) => snap);
}

export function useResourceStore(hostId?: string): ResourceStoreState {
  const contextHostId = useResourceHostId();
  const selectedHostId = hostId ?? contextHostId;
  const read = () => selectedHostId ? hosts.get(selectedHostId)?.state ?? EMPTY_STATE : EMPTY_STATE;
  return useSyncExternalStore(subscribe, read, read);
}

export function useResourceActions(hostId?: string) {
  const contextHostId = useResourceHostId();
  const selectedHostId = hostId ?? contextHostId ?? undefined;
  // Resolve the connection when the user acts, not during an initial disconnected render.
  return useMemo(() => ({
    saveResourceAction: (input: ResourceInput) => saveResourceAction(input, selectedHostId),
    removeResourceAction: (id: string) => removeResourceAction(id, selectedHostId),
    refreshResourcesAction: () => refreshResourcesAction(selectedHostId),
    requestLeaseAction: (input: LeaseRequestInput) => requestLeaseAction(input, selectedHostId),
    transitionLeaseAction: (input: Parameters<typeof transitionLeaseAction>[0]) => transitionLeaseAction(input, selectedHostId),
    resolveProposalAction: (input: Parameters<typeof resolveProposalAction>[0]) => resolveProposalAction(input, selectedHostId),
    startSpeculativeAction: (input: SpeculativeBranchStartInput) => startSpeculativeAction(input, selectedHostId),
    updateSpeculativeAction: (input: Parameters<typeof updateSpeculativeAction>[0]) => updateSpeculativeAction(input, selectedHostId),
  }), [selectedHostId]);
}
