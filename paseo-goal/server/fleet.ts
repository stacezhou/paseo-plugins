import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { HostInfo, LiveSession, LiveSessionStatus } from "../shared/contracts.ts";
import { makeSessionKey } from "../shared/health.ts";

export type PaseoApi = PluginHandlerContext["paseo"];

export interface DiscoveredAgent {
  serverId: string;
  hostLabel: string;
  agentId: string;
  workspaceId: string | null;
  workspaceName: string | null;
  title: string;
  provider: string;
  status: LiveSessionStatus;
  requiresAttention: boolean;
  attentionReason: "finished" | "error" | "permission" | null;
  pendingPermissionId: string | null;
  pendingPermissionTitle: string | null;
  turnStartedAt: string | null;
  lastActivityAt: string | null;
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
  private selfHost: { serverId: string; label: string } = { serverId: "local", label: "本机" };
  private hosts: HostInfo[] = [{ serverId: "local", label: "本机", self: true, status: "online" }];
  private remoteClients = new Map<string, PaseoApi>();

  setLocalPaseo(paseo: PaseoApi | null): void {
    if (paseo) this.localPaseo = paseo;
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

  async syncAllHosts(paseoInput?: PaseoApi): Promise<{
    selfHost: { serverId: string; label: string };
    hosts: HostInfo[];
    discovered: DiscoveredAgent[];
    liveSessions: Record<string, LiveSession>;
  }> {
    const hosts = await this.refreshHostDirectory(paseoInput);
    const discovered: DiscoveredAgent[] = [];
    const liveSessions: Record<string, LiveSession> = {};

    const tasks = hosts
      .filter((h) => h.self || h.status === "online")
      .map(async (host) => {
        const client = await this.getClient(host.serverId);
        if (!client) return;
        try {
          const [agentRes, wsRes] = await Promise.all([
            client.agents.list({ page: { limit: 100 } }).catch(() => ({ entries: [] })),
            client.workspaces.list({ page: { limit: 100 } }).catch(() => ({ entries: [] })),
          ]);

          const wsNames = new Map<string, string>();
          for (const ws of wsRes.entries ?? []) {
            wsNames.set(ws.id, ws.title || ws.name || ws.id);
          }

          for (const entry of agentRes.entries ?? []) {
            const ag = entry.agent;
            if (!ag?.id) continue;
            const rawStatus = normalizeStatus(ag.status);
            const firstPerm = Array.isArray(ag.pendingPermissions) ? ag.pendingPermissions[0] : undefined;
            const hasPerm = Boolean(firstPerm) || ag.attentionReason === "permission";
            const labels = (ag.labels ?? {}) as Record<string, string>;
            const metadata = (ag.metadata ?? {}) as Record<string, unknown>;
            const parentKey = extractParentSessionKey(host.serverId, null, labels);
            const wsId = ag.workspaceId ?? null;
            const wsName = wsId ? (wsNames.get(wsId) ?? null) : null;
            const key = makeSessionKey(host.serverId, ag.id);

            const rec: DiscoveredAgent = {
              serverId: host.serverId,
              hostLabel: host.label,
              agentId: ag.id,
              workspaceId: wsId,
              workspaceName: wsName,
              title: ag.title || `${ag.provider} · ${ag.id.slice(0, 6)}`,
              provider: ag.provider || "",
              status: rawStatus,
              requiresAttention: Boolean(ag.requiresAttention || hasPerm),
              attentionReason: hasPerm ? "permission" : (ag.attentionReason ?? null),
              pendingPermissionId: readString(firstPerm?.id),
              pendingPermissionTitle: readString(firstPerm?.title) ?? readString(firstPerm?.description) ?? null,
              turnStartedAt: ag.activeTurn?.startedAt ?? null,
              lastActivityAt: ag.updatedAt ?? ag.createdAt ?? null,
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
              title: rec.title,
              provider: rec.provider,
              status: rec.status,
              requiresAttention: rec.requiresAttention,
              attentionReason: rec.attentionReason,
              pendingPermissionId: rec.pendingPermissionId,
              pendingPermissionTitle: rec.pendingPermissionTitle,
              turnStartedAt: rec.turnStartedAt,
              lastActivityAt: rec.lastActivityAt,
              lastSummary: null,
              parentSessionKey: rec.parentSessionKey,
              background: rec.background,
            };
          }
        } catch {
          // One unreachable host must not break the rest of the fleet.
        }
      });

    await Promise.all(tasks);
    return { selfHost: this.getSelfHost(), hosts, discovered, liveSessions };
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

  async setAgentGoalMetadata(serverId: string, agentId: string, goalId: string | null): Promise<void> {
    const client = await this.getClient(serverId);
    if (!client) return;
    try {
      await client.agents.ref(agentId).setMetadata({
        "paseo-goal.goalId": goalId,
        "paseo-goal.hubServerId": goalId ? this.selfHost.serverId : null,
      });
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
        "paseo-goal.goalId": options.goalId,
        "paseo-goal.hubServerId": this.selfHost.serverId,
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

  dispose(): void {
    this.remoteClients.clear();
  }
}
