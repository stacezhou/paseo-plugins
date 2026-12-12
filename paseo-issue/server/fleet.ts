import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  buildObservedComputationsPatch,
  GOAL_ID_METADATA_KEY,
  GOAL_LABEL_METADATA_KEY,
  HUB_SERVER_ID_METADATA_KEY,
  PENDING_BIND_METADATA_KEY,
  type SyncedComputationObservation,
} from "../shared/binding-metadata.ts";
import type { BackgroundWorkItem, HostInfo, LiveSession, LiveSessionStatus, NativeHeartbeat } from "../shared/contracts.ts";
import {
  HOST_RESOURCE_TELEMETRY_METADATA_KEY,
  parseHostResourceTelemetry,
  type HostResourceTelemetry,
} from "../shared/resources.ts";
import { makeSessionKey, resolveSessionDisplayTitle } from "../shared/health.ts";
import {
  type BackgroundWorkObservation,
  NativeHeartbeatObserver,
  nativeHeartbeatOutcomeMetadata,
  NATIVE_HEARTBEAT_METADATA_KEY,
} from "./native-heartbeat.ts";

export type PaseoApi = PluginHandlerContext["paseo"];

export interface DiscoveredAgent {
  serverId: string;
  hostLabel: string;
  agentId: string;
  workspaceId: string | null;
  workspaceName: string | null;
  workspaceTitle: string | null;
  agentTitle: string | null;
  branch: string | null;
  title: string;
  provider: string;
  status: LiveSessionStatus;
  requiresAttention: boolean;
  attentionReason: "finished" | "error" | "permission" | null;
  attentionTimestamp: string | null;
  pendingPermissionId: string | null;
  pendingPermissionTitle: string | null;
  turnStartedAt: string | null;
  lastActivityAt: string | null;
  lastError: string | null;
  lastUserMessage: string | null;
  lastUserMessageAt: string | null;
  parentSessionKey: string | null;
  background: boolean;
  labels: Record<string, string>;
  metadata: Record<string, unknown>;
}

const PARENT_AGENT_LABEL = "paseo.parent-agent-id";
const PARENT_SERVER_LABEL = "paseo.parent-server-id";

function normalizeStatus(status: unknown): LiveSessionStatus {
  if (status === "initializing" || status === "idle" || status === "running" || status === "error" || status === "closed") {
    return status;
  }
  return "idle";
}

function readString(val: unknown): string | null {
  return typeof val === "string" && val.trim().length > 0 ? val.trim() : null;
}

function extractWorkspaceTitle(ws: {
  title?: unknown;
  name?: unknown;
  projectDisplayName?: unknown;
  worktreeSlug?: unknown;
}): string | null {
  const explicit = readString(ws.title);
  if (explicit) return explicit;
  const name = readString(ws.name);
  if (!name) return null;
  const proj = readString(ws.projectDisplayName);
  const slug = readString(ws.worktreeSlug);
  if (name !== proj && name !== slug) return name;
  return null;
}

function formatPreviewLine(text: string, maxLen = 160): string {
  const line = text.trim().replace(/\s+/g, " ");
  return line.length > maxLen ? `${line.slice(0, maxLen)}…` : line;
}

function extractLastUserMessageFromEntries(
  entries: ReadonlyArray<{ item?: { type?: string; text?: string } }>,
): string | null {
  for (let i = entries.length - 1; i >= 0; i--) {
    const item = entries[i]?.item;
    if (item?.type === "user_message" && typeof item.text === "string" && item.text.trim().length > 0) {
      return formatPreviewLine(item.text, 160);
    }
  }
  return null;
}

const MAX_USER_MESSAGE_FETCHES_PER_SYNC = 24;
const USER_MESSAGE_FETCH_CONCURRENCY = 4;

export function extractParentSessionKey(
  serverId: string,
  parentAgentId: string | null | undefined,
  labels: Record<string, string> | undefined,
): string | null {
  const pid = readString(parentAgentId) ?? readString(labels?.[PARENT_AGENT_LABEL]);
  if (!pid) return null;
  const pServer = readString(labels?.[PARENT_SERVER_LABEL]) ?? serverId;
  return makeSessionKey(pServer, pid);
}

/**
 * Multi-Host Fleet Federation Adapter.
 * Uses Paseo's native `paseo.hosts.list()` and `paseo.hosts.client(serverId)`
 * so the Hub host can observe & control sessions across all connected Paseo hosts.
 */
export class FleetBridge {
  private localPaseo: PaseoApi | null = null;
  private localOnly = false;
  private selfHost: { serverId: string; label: string } = { serverId: "local", label: "本机" };
  private hosts: HostInfo[] = [{ serverId: "local", label: "本机", self: true, status: "online" }];
  private remoteClients = new Map<string, PaseoApi>();
  private lastUserMessageCache = new Map<string, { stamp: string | null; text: string | null }>();
  private heartbeatObserver = new NativeHeartbeatObserver();
  private heartbeatTurnWork = new Map<string, Promise<BackgroundWorkObservation>>();
  private readonly now: () => Date;

  constructor(options: { now?: () => Date } = {}) {
    this.now = options.now ?? (() => new Date());
  }

  setLocalPaseo(paseo: PaseoApi | null): void {
    if (paseo) this.localPaseo = paseo;
  }

  setLocalOnly(localOnly: boolean): void {
    this.localOnly = localOnly;
  }

  getSelfHost(): { serverId: string; label: string } {
    return { ...this.selfHost };
  }

  listHosts(): HostInfo[] {
    return this.hosts.map((h) => ({ ...h }));
  }

  getHostLabel(serverId: string): string {
    if (serverId === this.selfHost.serverId || serverId === "local") return this.selfHost.label;
    return this.hosts.find((h) => h.serverId === serverId)?.label ?? serverId;
  }

  async refreshHostDirectory(paseoInput?: PaseoApi): Promise<HostInfo[]> {
    const paseo = paseoInput ?? this.localPaseo;
    if (!paseo) return this.listHosts();
    this.localPaseo = paseo;

    try {
      const dir = await paseo.hosts.list();
      const selfId = readString(dir?.self?.serverId) ?? this.selfHost.serverId;
      const selfLabel = readString(dir?.self?.label) ?? this.selfHost.label;
      this.selfHost = { serverId: selfId, label: selfLabel };

      const list: HostInfo[] = [
        { serverId: selfId, label: selfLabel, self: true, status: "online" },
      ];
      const onlineRemoteIds = new Set<string>();

      if (!this.localOnly) {
        for (const h of dir?.hosts ?? []) {
          if (!h.serverId) continue;
          const status =
            h.status === "online" || h.status === "offline" || h.status === "connecting" || h.status === "error" || h.status === "disabled"
              ? h.status
              : "offline";
          list.push({
            serverId: h.serverId,
            label: readString(h.label) ?? h.targetDescription ?? h.serverId,
            self: false,
            status,
          });
          if (status === "online") onlineRemoteIds.add(h.serverId);
        }
      }

      // Drop cached remote clients that went offline
      for (const [sid] of this.remoteClients) {
        if (!onlineRemoteIds.has(sid)) {
          this.remoteClients.delete(sid);
        }
      }

      this.hosts = list;
    } catch {
      // Keep current host directory if hosts RPC is unavailable
    }

    return this.listHosts();
  }

  async getClient(serverId?: string): Promise<PaseoApi | null> {
    if (!this.localPaseo) return null;
    if (!serverId || serverId === "local" || serverId === this.selfHost.serverId) {
      return this.localPaseo;
    }
    const cached = this.remoteClients.get(serverId);
    if (cached) return cached;

    try {
      const remote = await this.localPaseo.hosts.client(serverId);
      this.remoteClients.set(serverId, remote);
      return remote;
    } catch {
      return null;
    }
  }

  async syncAllHosts(paseoInput?: PaseoApi, boundSessionKeys?: ReadonlySet<string>): Promise<{
    selfHost: { serverId: string; label: string };
    hosts: HostInfo[];
    discovered: DiscoveredAgent[];
    liveSessions: Record<string, LiveSession>;
  }> {
    const hosts = await this.refreshHostDirectory(paseoInput);
    const discovered: DiscoveredAgent[] = [];
    const liveSessions: Record<string, LiveSession> = {};
    const scannedServerIds = new Set<string>();
    const pendingHeartbeatFetches: Array<{
      key: string;
      client: PaseoApi;
      rec: DiscoveredAgent;
      activeTurnId: string | null;
    }> = [];
    const pendingUserMessageFetches: Array<{
      key: string;
      client: PaseoApi;
      agentId: string;
      stamp: string | null;
      lastActivityAt: string | null;
      rec: DiscoveredAgent;
    }> = [];

    const tasks = hosts
      .filter((h) => (this.localOnly ? h.self : h.self || h.status === "online"))
      .map(async (host) => {
        let client = await this.getClient(host.serverId);
        if (!client) return;
        try {
          let agentRes: { entries?: Awaited<ReturnType<PaseoApi["agents"]["list"]>>["entries"] };
          try {
            agentRes = await client.agents.list({ page: { limit: 100 } });
          } catch (firstErr) {
            if (host.self) throw firstErr;
            // Relay / remote host channels can close silently across reconnects;
            // evict the stale cached client and open a fresh route once.
            this.remoteClients.delete(host.serverId);
            client = await this.getClient(host.serverId);
            if (!client) return;
            agentRes = await client.agents.list({ page: { limit: 100 } });
          }
          const wsRes = await client.workspaces.list({ page: { limit: 100 } }).catch(() => ({ entries: [] }));
          scannedServerIds.add(host.serverId);

          const wsNames = new Map<string, string>();
          const wsTitles = new Map<string, string | null>();
          const wsBranches = new Map<string, string | null>();
          for (const ws of wsRes.entries ?? []) {
            const explicitTitle = extractWorkspaceTitle(ws);
            wsTitles.set(ws.id, explicitTitle);
            wsNames.set(ws.id, explicitTitle ?? readString(ws.name) ?? ws.id);
            wsBranches.set(ws.id, readString(ws.gitRuntime?.currentBranch));
          }

          const wsAgentCounts = new Map<string, number>();
          for (const entry of agentRes.entries ?? []) {
            const ag = entry.agent;
            if (!ag?.id || ag.background || !ag.workspaceId) continue;
            const labels = (ag.labels ?? {}) as Record<string, string>;
            const parentKey = extractParentSessionKey(
              host.serverId,
              (ag as { parentAgentId?: string | null }).parentAgentId,
              labels,
            );
            if (parentKey) continue;
            wsAgentCounts.set(ag.workspaceId, (wsAgentCounts.get(ag.workspaceId) ?? 0) + 1);
          }

          for (const entry of agentRes.entries ?? []) {
            const ag = entry.agent;
            if (!ag?.id) continue;
            const rawStatus = normalizeStatus(ag.status);
            const firstPerm = Array.isArray(ag.pendingPermissions) ? ag.pendingPermissions[0] : undefined;
            const hasPerm = Boolean(firstPerm) || ag.attentionReason === "permission";
            const labels = (ag.labels ?? {}) as Record<string, string>;
            const metadata = (ag.metadata ?? {}) as Record<string, unknown>;
            const parentKey = extractParentSessionKey(
              host.serverId,
              (ag as { parentAgentId?: string | null }).parentAgentId,
              labels,
            );
            const wsId = ag.workspaceId ?? null;
            const wsTitle = wsId ? (wsTitles.get(wsId) ?? null) : null;
            const wsName = (wsId ? (wsNames.get(wsId) ?? null) : null) ?? readString(entry.project?.workspaceName);
            const agTitle = readString(ag.title);
            const sameWorkspaceAgentCount = wsId ? (wsAgentCounts.get(wsId) ?? 1) : 1;
            const title = resolveSessionDisplayTitle({
              workspaceTitle: wsTitle,
              agentTitle: agTitle,
              workspaceName: wsName,
              sameWorkspaceAgentCount,
              isSubagent: parentKey !== null,
              provider: ag.provider,
              agentId: ag.id,
            });
            const branch =
              readString(entry.project?.checkout?.currentBranch) ??
              (wsId ? (wsBranches.get(wsId) ?? null) : null);
            const key = makeSessionKey(host.serverId, ag.id);
            const lastUserMessageAt = readString(ag.lastUserMessageAt);
            const lastActivityAt = ag.updatedAt ?? ag.createdAt ?? null;
            const cacheStamp = lastUserMessageAt ?? lastActivityAt;
            const cachedUserMsg = this.lastUserMessageCache.get(key);
            const initialUserMsg = cachedUserMsg ? cachedUserMsg.text : null;

            const rec: DiscoveredAgent = {
              serverId: host.serverId,
              hostLabel: host.label,
              agentId: ag.id,
              workspaceId: wsId,
              workspaceName: wsName,
              workspaceTitle: wsTitle,
              agentTitle: agTitle,
              branch,
              title,
              provider: ag.provider || "",
              status: rawStatus,
              requiresAttention: Boolean(ag.requiresAttention || hasPerm),
              attentionReason: hasPerm ? "permission" : (ag.attentionReason ?? null),
              attentionTimestamp: readString((ag as { attentionTimestamp?: unknown }).attentionTimestamp),
              pendingPermissionId: readString(firstPerm?.id),
              pendingPermissionTitle: readString(firstPerm?.title) ?? readString(firstPerm?.description) ?? null,
              turnStartedAt: ag.activeTurn?.startedAt ?? null,
              lastActivityAt,
              lastError: readString((ag as { lastError?: unknown }).lastError),
              lastUserMessage: initialUserMsg,
              lastUserMessageAt,
              parentSessionKey: parentKey,
              background: Boolean(ag.background),
              labels,
              metadata,
            };

            discovered.push(rec);
            liveSessions[key] = {
              key,
              serverId: rec.serverId,
              hostLabel: rec.hostLabel,
              hostOnline: true,
              agentId: rec.agentId,
              workspaceId: rec.workspaceId,
              workspaceName: rec.workspaceName,
              workspaceTitle: rec.workspaceTitle,
              agentTitle: rec.agentTitle,
              branch: rec.branch,
              title: rec.title,
              provider: rec.provider,
              status: rec.status,
              requiresAttention: rec.requiresAttention,
              attentionReason: rec.attentionReason,
              attentionTimestamp: rec.attentionTimestamp,
              pendingPermissionId: rec.pendingPermissionId,
              pendingPermissionTitle: rec.pendingPermissionTitle,
              turnStartedAt: rec.turnStartedAt,
              lastActivityAt: rec.lastActivityAt,
              lastError: rec.lastError,
              lastUserMessage: rec.lastUserMessage,
              lastUserMessageAt: rec.lastUserMessageAt,
              lastSummary: null,
              parentSessionKey: rec.parentSessionKey,
              background: rec.background,
              nativeHeartbeats: [],
              nativeHeartbeatsObservedAt: null,
              backgroundWork: [],
              backgroundWorkObservedAt: null,
            };

            if (!rec.background) pendingHeartbeatFetches.push({
              key, client, rec, activeTurnId: readString(ag.activeTurn?.turnId),
            });

            const needsUserMsgFetch =
              !rec.background &&
              (lastUserMessageAt !== null || rawStatus !== "initializing") &&
              (!cachedUserMsg || cachedUserMsg.stamp !== cacheStamp);
            if (needsUserMsgFetch) {
              pendingUserMessageFetches.push({
                key,
                client,
                agentId: ag.id,
                stamp: cacheStamp,
                lastActivityAt,
                rec,
              });
            }
          }
        } catch {
          // One unreachable host must not break the rest of the fleet.
        }
      });

    await Promise.all(tasks);

    const trackedKeys = boundSessionKeys ? new Set([...boundSessionKeys].map((key) =>
      key.startsWith("local:") ? `${this.selfHost.serverId}:${key.slice("local:".length)}` : key)) : null;
    if (trackedKeys) {
      // Newly discovered children participate before their inherited binding is persisted.
      let changed = true;
      while (changed) {
        changed = false;
        for (const rec of discovered) {
          const key = makeSessionKey(rec.serverId, rec.agentId);
          if (!rec.background && rec.parentSessionKey && trackedKeys.has(rec.parentSessionKey) && !trackedKeys.has(key)) {
            trackedKeys.add(key); changed = true;
          }
        }
      }
    }
    const heartbeatBatch = pendingHeartbeatFetches.filter((item) => !trackedKeys || trackedKeys.has(item.key));
    let heartbeatCursor = 0;
    await Promise.all(Array.from({ length: Math.min(4, heartbeatBatch.length) }, async () => {
      while (heartbeatCursor < heartbeatBatch.length) {
        const { key, client, rec, activeTurnId } = heartbeatBatch[heartbeatCursor++];
        const observedAt = this.now().toISOString();
        try {
          const observed = await this.heartbeatObserver.observeAll(key, client.agents.ref(rec.agentId), {
            lastActivityAt: rec.lastActivityAt, status: rec.status, activeTurnId, metadata: rec.metadata,
          });
          liveSessions[key].nativeHeartbeats = observed.nativeHeartbeats;
          liveSessions[key].backgroundWork = observed.backgroundWork;
        } catch {
          liveSessions[key].nativeHeartbeats = [];
          liveSessions[key].backgroundWork = [];
        }
        liveSessions[key].nativeHeartbeatsObservedAt = observedAt;
        liveSessions[key].backgroundWorkObservedAt = observedAt;
      }
    }));
    this.heartbeatObserver.retain(new Set(heartbeatBatch.map(({ key }) => key)));

    if (pendingUserMessageFetches.length > 0) {
      pendingUserMessageFetches.sort((a, b) => {
        const at = a.lastActivityAt ? Date.parse(a.lastActivityAt) : 0;
        const bt = b.lastActivityAt ? Date.parse(b.lastActivityAt) : 0;
        return (Number.isFinite(bt) ? bt : 0) - (Number.isFinite(at) ? at : 0);
      });
      const batch = pendingUserMessageFetches.slice(0, MAX_USER_MESSAGE_FETCHES_PER_SYNC);
      let cursor = 0;
      const workerCount = Math.min(USER_MESSAGE_FETCH_CONCURRENCY, batch.length);
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (cursor < batch.length) {
            const item = batch[cursor++];
            const result = await this.fetchLastUserMessageFromClient(item.client, item.agentId);
            if (!result.ok) continue;
            this.lastUserMessageCache.set(item.key, { stamp: item.stamp, text: result.text });
            item.rec.lastUserMessage = result.text;
            if (liveSessions[item.key]) {
              liveSessions[item.key].lastUserMessage = result.text;
            }
          }
        }),
      );
    }

    // Evict stale cache entries for hosts that were successfully scanned
    for (const [key] of this.lastUserMessageCache) {
      const sepIdx = key.indexOf(":");
      const sid = sepIdx > 0 ? key.slice(0, sepIdx) : "";
      if (scannedServerIds.has(sid) && !(key in liveSessions)) {
        this.lastUserMessageCache.delete(key);
      }
    }

    return { selfHost: this.getSelfHost(), hosts, discovered, liveSessions };
  }

  async fetchNativeHeartbeatsForTurn(
    serverId: string,
    agentId: string,
    turnId: string | null,
    outcome: "completed" | "failed" | "canceled",
  ): Promise<NativeHeartbeat[]> {
    const observed = await this.fetchBackgroundWorkForTurn(serverId, agentId, turnId, outcome);
    return observed.nativeHeartbeats;
  }

  async fetchBackgroundWorkForTurn(
    serverId: string,
    agentId: string,
    turnId: string | null,
    outcome: "completed" | "failed" | "canceled",
  ): Promise<BackgroundWorkObservation> {
    const key = makeSessionKey(serverId === "local" ? this.selfHost.serverId : serverId, agentId);
    const empty = (): BackgroundWorkObservation => ({ nativeHeartbeats: [], backgroundWork: [] });
    const previous = this.heartbeatTurnWork.get(key) ?? Promise.resolve(empty());
    const pending = previous.catch(empty).then(() => this.readBackgroundWorkForTurn(serverId, agentId, turnId, outcome));
    this.heartbeatTurnWork.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.heartbeatTurnWork.get(key) === pending) this.heartbeatTurnWork.delete(key);
    }
  }

  private async readBackgroundWorkForTurn(
    serverId: string,
    agentId: string,
    turnId: string | null,
    outcome: "completed" | "failed" | "canceled",
  ): Promise<BackgroundWorkObservation> {
    const client = await this.getClient(serverId);
    if (!client) return { nativeHeartbeats: [], backgroundWork: [] };
    const handle = client.agents.ref(agentId);
    const snapshot = await handle.refresh().catch(() => null);
    const agent = snapshot?.agent;
    const key = makeSessionKey(serverId === "local" ? this.selfHost.serverId : serverId, agentId);
    const observed = await this.heartbeatObserver.observeAll(key, handle, {
      lastActivityAt: agent?.updatedAt ?? null,
      status: agent?.status,
      activeTurnId: agent?.activeTurn?.turnId ?? null,
      metadata: (agent?.metadata ?? {}) as Record<string, unknown>,
      ...(turnId ? { turnOutcome: { turnId, kind: outcome } } : {}),
    });
    if (turnId && observed.nativeHeartbeats.some((heartbeat) => heartbeat.lastTurnId === turnId)) {
      // Own metadata is a federation/restart record, validated against native evidence on every read.
      await handle.setMetadata({
        [NATIVE_HEARTBEAT_METADATA_KEY]: nativeHeartbeatOutcomeMetadata(observed.nativeHeartbeats),
      }).catch(() => undefined);
    }
    return observed;
  }

  async approvePermission(serverId: string, agentId: string, requestId?: string): Promise<boolean> {
    const client = await this.getClient(serverId);
    if (!client) throw new Error(`目标主机 ${serverId} 当前离线，无法审批权限。`);
    const handle = client.agents.ref(agentId);

    let targetReqId = requestId;
    if (!targetReqId) {
      const refreshed = await handle.refresh().catch(() => null);
      const pending = refreshed?.agent?.pendingPermissions;
      targetReqId = Array.isArray(pending) ? readString(pending[0]?.id) ?? undefined : undefined;
    }
    if (!targetReqId) return false;

    await handle.respondToPermission({
      requestId: targetReqId,
      response: { behavior: "allow" },
    });
    return true;
  }

  async sendPrompt(serverId: string, agentId: string, text: string): Promise<void> {
    const client = await this.getClient(serverId);
    if (!client) throw new Error(`目标主机 ${serverId} 当前离线，无法发送恢复指令。`);
    await client.agents.ref(agentId).send(text);
  }

  private async fetchLastUserMessageFromClient(
    client: PaseoApi,
    agentId: string,
  ): Promise<{ ok: boolean; text: string | null }> {
    try {
      const res = await client.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: 30,
        wholeTurns: true,
      });
      const entries = (res as { entries?: Array<{ item?: { type?: string; text?: string } }> })?.entries ?? [];
      return { ok: true, text: extractLastUserMessageFromEntries(entries) };
    } catch {
      return { ok: false, text: null };
    }
  }

  async fetchLastUserMessage(serverId: string, agentId: string): Promise<string | null> {
    const client = await this.getClient(serverId);
    if (!client) return null;
    const result = await this.fetchLastUserMessageFromClient(client, agentId);
    if (result.ok) {
      const key = makeSessionKey(serverId, agentId);
      const prev = this.lastUserMessageCache.get(key);
      this.lastUserMessageCache.set(key, { stamp: prev?.stamp ?? null, text: result.text });
      return result.text;
    }
    return null;
  }

  async fetchLastTurnSummary(serverId: string, agentId: string, turnId: string | null): Promise<string | null> {
    const client = await this.getClient(serverId);
    if (!client) return null;
    try {
      const res = await client.agents.ref(agentId).timeline.refetch({
        direction: "tail",
        limit: 8,
        wholeTurns: true,
      });
      const entries = (res as { entries?: Array<{ turnId?: string | null; item?: { type?: string; text?: string } }> })?.entries ?? [];
      for (let i = entries.length - 1; i >= 0; i--) {
        const entry = entries[i];
        if (turnId && entry.turnId && entry.turnId !== turnId) continue;
        if (entry.item?.type === "assistant_message" && typeof entry.item.text === "string" && entry.item.text.trim()) {
          const line = entry.item.text.trim().replace(/\s+/g, " ");
          return line.length > 140 ? `${line.slice(0, 140)}…` : line;
        }
      }
    } catch {
      // Optional summary enrichment only
    }
    return null;
  }

  async setAgentGoalMetadata(
    serverId: string,
    agentId: string,
    goalId: string | null,
    goalLabel?: string | null,
  ): Promise<void> {
    const client = await this.getClient(serverId);
    if (!client) return;
    try {
      await client.agents.ref(agentId).setMetadata({
        [GOAL_ID_METADATA_KEY]: goalId,
        [HUB_SERVER_ID_METADATA_KEY]: goalId ? this.selfHost.serverId : null,
        [GOAL_LABEL_METADATA_KEY]: goalId ? (goalLabel ?? null) : null,
        [PENDING_BIND_METADATA_KEY]: null,
      });
    } catch {
      // Host may not support entityMetadata; safely ignore
    }
  }

  async setAgentObservedComputations(
    serverId: string,
    agentId: string,
    observations: readonly SyncedComputationObservation[],
  ): Promise<void> {
    const client = await this.getClient(serverId);
    if (!client) return;
    try {
      await client.agents.ref(agentId).setMetadata(buildObservedComputationsPatch(observations));
    } catch {
      // Host may not support entityMetadata; safely ignore
    }
  }

  async dispatchSession(options: {
    serverId?: string;
    workspaceId?: string;
    provider?: string;
    title: string;
    prompt: string;
    goalId: string;
  }): Promise<{
    serverId: string;
    hostLabel: string;
    agentId: string;
    workspaceId: string | null;
    workspaceName: string | null;
    title: string;
    provider: string;
  }> {
    const targetServerId = options.serverId && options.serverId !== "local" ? options.serverId : this.selfHost.serverId;
    const client = await this.getClient(targetServerId);
    if (!client) throw new Error(`目标主机 ${targetServerId} 当前离线，无法新开会话。`);

    // Resolve workspace cwd on the target host
    const wsList = await client.workspaces.list({ page: { limit: 50 } }).catch(() => ({ entries: [] }));
    const chosenWs =
      (options.workspaceId ? wsList.entries.find((w) => w.id === options.workspaceId) : undefined) ??
      wsList.entries[0];
    if (!chosenWs) {
      throw new Error("目标主机上没有可用的工作区，请先创建一个工作区后再派发会话。");
    }

    // Resolve an available provider if omitted
    let provider = options.provider;
    if (!provider) {
      const avail = await client.providers.listAvailable().catch(() => null);
      const firstReady = avail?.providers?.find((p) => p.available);
      provider = firstReady?.provider ?? "codex";
    }

    const handle = await client.workspaces.ref(chosenWs.id).agents.create({
      config: { provider },
      title: options.title.slice(0, 58),
      prompt: options.prompt,
      metadata: {
        [GOAL_ID_METADATA_KEY]: options.goalId,
        [HUB_SERVER_ID_METADATA_KEY]: this.selfHost.serverId,
      },
    });

    return {
      serverId: targetServerId,
      hostLabel: this.getHostLabel(targetServerId),
      agentId: handle.id,
      workspaceId: chosenWs.id,
      workspaceName: chosenWs.title || chosenWs.name || chosenWs.id,
      title: options.title.slice(0, 58),
      provider,
    };
  }

  /** Lists enabled/available agent provider IDs on local or federated remote host. */
  async fetchHostAvailableProviders(serverId?: string): Promise<string[]> {
    const client = await this.getClient(serverId);
    if (!client) return [];
    try {
      const avail = await client.providers.listAvailable();
      return (avail?.providers ?? [])
        .filter((p) => p.available)
        .map((p) => p.provider)
        .filter((id): id is string => typeof id === "string" && id.trim().length > 0);
    } catch {
      return [];
    }
  }

  /**
   * Publishes local host hardware telemetry onto an active local workspace's metadata
   * so federated Hub nodes can aggregate remote child host metrics over Paseo federation without SSH.
   */
  async publishLocalHostTelemetry(telemetry: HostResourceTelemetry): Promise<boolean> {
    if (!this.localPaseo) return false;
    try {
      const wsList = await this.localPaseo.workspaces.list({ page: { limit: 20 } });
      const target = wsList.entries[0];
      if (!target) return false;
      const wsRef = this.localPaseo.workspaces.ref(target.id) as {
        update?: (patch: { metadata?: Record<string, unknown> }) => Promise<unknown>;
      };
      if (typeof wsRef?.update !== "function") return false;
      await wsRef.update({
        metadata: {
          [HOST_RESOURCE_TELEMETRY_METADATA_KEY]: telemetry,
        },
      });
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Fetches federated hardware telemetry and installed providers from a remote Paseo child host.
   */
  async fetchRemoteHostTelemetry(serverId: string): Promise<{
    online: boolean;
    hostLabel: string;
    providers: string[];
    telemetry: HostResourceTelemetry | null;
  }> {
    const hostLabel = this.getHostLabel(serverId);
    const knownHost = this.hosts.find((h) => h.serverId === serverId);
    if (knownHost && knownHost.status !== "online") {
      return { online: false, hostLabel, providers: [], telemetry: null };
    }
    const client = await this.getClient(serverId);
    if (!client) {
      return { online: false, hostLabel, providers: [], telemetry: null };
    }

    const [providers, wsList] = await Promise.all([
      this.fetchHostAvailableProviders(serverId),
      client.workspaces.list({ page: { limit: 30 } }).catch(() => ({ entries: [] })),
    ]);

    let latest: HostResourceTelemetry | null = null;
    let latestMs = -1;
    for (const ws of wsList.entries) {
      const meta = (ws as { metadata?: Record<string, unknown> | null }).metadata;
      const parsed = parseHostResourceTelemetry(meta);
      if (!parsed) continue;
      if (parsed.serverId !== serverId && parsed.serverId !== "local") continue;
      const ts = Date.parse(parsed.sampledAt);
      if (Number.isFinite(ts) && ts > latestMs) {
        latestMs = ts;
        latest = parsed;
      }
    }

    return {
      online: true,
      hostLabel,
      providers,
      telemetry: latest,
    };
  }

  dispose(): void {
    this.remoteClients.clear();
    this.lastUserMessageCache.clear();
    this.heartbeatObserver.clear();
  }
}
