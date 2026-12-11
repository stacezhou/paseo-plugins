import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { SyncedComputationObservation } from "../../paseo-issue/shared/binding-metadata.ts";
import type { HostInfo, LiveSession } from "../../paseo-issue/shared/contracts.ts";
import type { DiscoveredAgent } from "../../paseo-issue/server/fleet.ts";
import type { BackgroundWorkObservation } from "../../paseo-issue/server/native-heartbeat.ts";
import type {
  HostCommandName,
  HubDiscoveredAgent,
  HubToHostMessage,
} from "../../paseo-issue/shared/hub-protocol.ts";

interface PendingCommand {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface HostRecord {
  serverId: string;
  label: string;
  status: HostInfo["status"];
  ws: WebSocket | null;
  lastSeenAt: number;
  lastSyncDigest: string;
  agents: HubDiscoveredAgent[];
  sessions: LiveSession[];
  relayedHosts: HostInfo[];
}

export interface HubHostRegistryOptions {
  hubId?: string;
  hubLabel?: string;
  commandTimeoutMs?: number;
  now?: () => Date;
}

/**
 * Hub-side replacement for FleetBridge.
 * Each connected Paseo daemon registers over an outbound WebSocket (/ws/host),
 * pushes its local agents & live sessions, and executes Hub-dispatched commands.
 */
export class HubHostRegistry {
  private readonly hubId: string;
  private readonly hubLabel: string;
  private readonly commandTimeoutMs: number;
  private readonly now: () => Date;
  private readonly hosts = new Map<string, HostRecord>();
  private readonly pending = new Map<string, PendingCommand>();

  constructor(options: HubHostRegistryOptions = {}) {
    this.hubId = options.hubId ?? "issue-hub";
    this.hubLabel = options.hubLabel ?? "Issue Hub";
    this.commandTimeoutMs = options.commandTimeoutMs ?? 20_000;
    this.now = options.now ?? (() => new Date());
  }

  getSelfHost(): { serverId: string; label: string } {
    return { serverId: this.hubId, label: this.hubLabel };
  }

  listHosts(): HostInfo[] {
    const map = new Map<string, HostInfo>();
    // Direct connections always take precedence over relayed host records.
    for (const rec of this.hosts.values()) {
      map.set(rec.serverId, {
        serverId: rec.serverId,
        label: rec.label,
        self: false,
        status: rec.status,
      });
    }
    for (const rec of this.hosts.values()) {
      for (const relayed of rec.relayedHosts) {
        if (map.has(relayed.serverId)) continue;
        map.set(relayed.serverId, {
          serverId: relayed.serverId,
          label: relayed.label,
          self: false,
          status: rec.status === "online" ? relayed.status : "offline",
        });
      }
    }
    return Array.from(map.values());
  }

  getHostLabel(serverId: string): string {
    if (serverId === this.hubId || serverId === "local") return this.hubLabel;
    const direct = this.hosts.get(serverId);
    if (direct) return direct.label;
    for (const rec of this.hosts.values()) {
      const relayed = rec.relayedHosts.find((h) => h.serverId === serverId);
      if (relayed) return relayed.label;
    }
    return serverId;
  }

  async refreshHostDirectory(): Promise<HostInfo[]> {
    return this.listHosts();
  }

  listDirectOnlineHostIds(): string[] {
    const ids: string[] = [];
    for (const rec of this.hosts.values()) {
      if (rec.status === "online" && rec.ws && rec.ws.readyState === 1) {
        ids.push(rec.serverId);
      }
    }
    return ids.sort();
  }

  broadcastDirectHosts(): void {
    const directHostIds = this.listDirectOnlineHostIds();
    const serialized = JSON.stringify({
      type: "host.direct_hosts",
      directHostIds,
    } satisfies HubToHostMessage);
    for (const rec of this.hosts.values()) {
      if (rec.status === "online" && rec.ws && rec.ws.readyState === 1) {
        rec.ws.send(serialized);
      }
    }
  }

  registerHost(serverId: string, label: string, ws: WebSocket): void {
    const prev = this.hosts.get(serverId);
    if (prev?.ws && prev.ws !== ws) {
      try {
        prev.ws.close(1000, "Replaced by newer connection");
      } catch {
        // Ignore close errors
      }
    }
    this.hosts.set(serverId, {
      serverId,
      label: label || prev?.label || serverId,
      status: "online",
      ws,
      lastSeenAt: this.now().getTime(),
      lastSyncDigest: "",
      agents: prev?.agents ?? [],
      sessions: prev?.sessions ?? [],
      relayedHosts: prev?.relayedHosts ?? [],
    });
  }

  removeHost(serverId: string): void {
    this.hosts.delete(serverId);
  }

  markHostOffline(serverId: string, ws?: WebSocket): void {
    const rec = this.hosts.get(serverId);
    if (!rec) return;
    if (ws && rec.ws && rec.ws !== ws) return;
    rec.status = "offline";
    rec.ws = null;
  }

  touchHost(serverId: string): void {
    const rec = this.hosts.get(serverId);
    if (rec) rec.lastSeenAt = this.now().getTime();
  }

  updateHostSync(
    serverId: string,
    agents: HubDiscoveredAgent[],
    sessions: LiveSession[],
    relayedHosts: HostInfo[] = [],
  ): boolean {
    const rec = this.hosts.get(serverId);
    if (!rec) return false;
    rec.lastSeenAt = this.now().getTime();
    const wasOffline = rec.status !== "online";
    rec.status = "online";
    const digest = JSON.stringify({ agents, sessions, relayedHosts });
    if (!wasOffline && digest === rec.lastSyncDigest) {
      return false;
    }
    rec.lastSyncDigest = digest;
    rec.agents = agents;
    rec.sessions = sessions;
    rec.relayedHosts = relayedHosts;
    return true;
  }

  handleCommandResult(requestId: string, ok: boolean, result: unknown, error?: string): void {
    const pending = this.pending.get(requestId);
    if (!pending) return;
    this.pending.delete(requestId);
    clearTimeout(pending.timer);
    if (ok) pending.resolve(result);
    else pending.reject(new Error(error || "Remote host command failed"));
  }

  private resolveCommandRoute(serverId: string): { rec: HostRecord; relayed: boolean } | null {
    const direct = this.hosts.get(serverId);
    if (direct && direct.status === "online" && direct.ws && direct.ws.readyState === 1) {
      return { rec: direct, relayed: false };
    }
    for (const rec of this.hosts.values()) {
      if (rec.status !== "online" || !rec.ws || rec.ws.readyState !== 1) continue;
      if (rec.relayedHosts.some((h) => h.serverId === serverId && h.status === "online")) {
        return { rec, relayed: true };
      }
    }
    return null;
  }

  async sendCommand<T = unknown>(
    serverId: string,
    command: HostCommandName,
    payload: Record<string, unknown>,
  ): Promise<T> {
    const route = this.resolveCommandRoute(serverId);
    if (!route) {
      throw new Error(`目标主机 ${serverId} 当前离线，无法执行 ${command}。`);
    }
    const { rec, relayed } = route;
    const requestId = `cmd-${randomUUID()}`;
    const message: HubToHostMessage = {
      type: "host.cmd_request",
      requestId,
      command,
      payload: relayed ? { ...payload, targetServerId: serverId } : payload,
    };

    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new Error(`主机 ${rec.label} 执行 ${command} 超时。`));
      }, this.commandTimeoutMs);

      this.pending.set(requestId, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      rec.ws!.send(JSON.stringify(message), (err) => {
        if (err) {
          this.pending.delete(requestId);
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  async syncAllHosts(): Promise<{
    selfHost: { serverId: string; label: string };
    hosts: HostInfo[];
    discovered: DiscoveredAgent[];
    liveSessions: Record<string, LiveSession>;
  }> {
    const directOnlineIds = new Set<string>();
    for (const rec of this.hosts.values()) {
      if (rec.status === "online") directOnlineIds.add(rec.serverId);
    }

    const discovered: DiscoveredAgent[] = [];
    const liveSessions: Record<string, LiveSession> = {};
    for (const rec of this.hosts.values()) {
      if (rec.status !== "online") continue;
      for (const a of rec.agents) {
        // Prefer direct host telemetry if that host is also directly connected to Hub.
        if (a.serverId !== rec.serverId && directOnlineIds.has(a.serverId)) continue;
        discovered.push(a);
      }
      for (const s of rec.sessions) {
        if (s.serverId !== rec.serverId && directOnlineIds.has(s.serverId)) continue;
        liveSessions[s.key] = s;
      }
    }
    return {
      selfHost: this.getSelfHost(),
      hosts: this.listHosts(),
      discovered,
      liveSessions,
    };
  }

  async fetchBackgroundWorkForTurn(
    serverId: string,
    agentId: string,
    turnId: string | null,
    outcome: "completed" | "failed" | "canceled",
  ): Promise<BackgroundWorkObservation> {
    try {
      const res = await this.sendCommand<BackgroundWorkObservation>(serverId, "observeTurnBackgroundWork", {
        agentId,
        turnId,
        outcome,
      });
      return res ?? { nativeHeartbeats: [], backgroundWork: [] };
    } catch {
      return { nativeHeartbeats: [], backgroundWork: [] };
    }
  }

  async approvePermission(serverId: string, agentId: string, requestId?: string): Promise<boolean> {
    return await this.sendCommand<boolean>(serverId, "approvePermission", {
      agentId,
      ...(requestId ? { requestId } : {}),
    });
  }

  async sendPrompt(serverId: string, agentId: string, text: string): Promise<void> {
    await this.sendCommand<void>(serverId, "sendPrompt", { agentId, text });
  }

  async fetchLastUserMessage(serverId: string, agentId: string): Promise<string | null> {
    try {
      return await this.sendCommand<string | null>(serverId, "fetchLastUserMessage", { agentId });
    } catch {
      return null;
    }
  }

  async fetchLastTurnSummary(serverId: string, agentId: string, turnId: string | null): Promise<string | null> {
    try {
      return await this.sendCommand<string | null>(serverId, "fetchLastTurnSummary", { agentId, turnId });
    } catch {
      return null;
    }
  }

  async setAgentGoalMetadata(
    serverId: string,
    agentId: string,
    goalId: string | null,
    goalLabel?: string | null,
  ): Promise<void> {
    try {
      await this.sendCommand<void>(serverId, "setAgentGoalMetadata", {
        agentId,
        goalId,
        goalLabel: goalLabel ?? null,
      });
    } catch {
      // Host offline or unsupported; ignore safely
    }
  }

  async setAgentObservedComputations(
    serverId: string,
    agentId: string,
    observations: readonly SyncedComputationObservation[],
  ): Promise<void> {
    try {
      await this.sendCommand<void>(serverId, "setAgentObservedComputations", {
        agentId,
        observations,
      });
    } catch {
      // Ignore safely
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
    let targetServerId = options.serverId && options.serverId !== "local" ? options.serverId : undefined;
    if (!targetServerId) {
      const firstOnline = Array.from(this.hosts.values()).find((h) => h.status === "online");
      if (!firstOnline) throw new Error("当前没有在线的 Paseo 主机，无法派发会话。");
      targetServerId = firstOnline.serverId;
    }
    return await this.sendCommand(targetServerId, "dispatchSession", {
      workspaceId: options.workspaceId,
      provider: options.provider,
      title: options.title,
      prompt: options.prompt,
      goalId: options.goalId,
    });
  }

  dispose(): void {
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error("Issue Hub shutting down"));
      this.pending.delete(id);
    }
    for (const rec of this.hosts.values()) {
      try {
        rec.ws?.close(1001, "Server shutting down");
      } catch {
        // Ignore
      }
      rec.ws = null;
      rec.status = "offline";
    }
  }
}
