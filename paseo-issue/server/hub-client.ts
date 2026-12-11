import type {
  ComputationRegistration,
  Goal,
  TrackerSnapshot,
} from "../shared/contracts.ts";
import {
  applyTrackerDelta,
  computeWsRotateDelayMs,
  DEFAULT_WS_MAX_LIFETIME_MS,
  filterAndPruneAgentsForHubSync,
  HUB_RPC_DEFINITIONS,
  REMOTE_CONTROL_HOST_COMMANDS,
  hubPingOutputSchema,
  hubRpcEnvelopeSchema,
  hubToClientMessageSchema,
  hubToHostMessageSchema,
  normalizeHubUrl,
  toHubWebSocketUrl,
  validateHubUrl,
  type HostCommandName,
  type HostToHubMessage,
  type HubConnectionConfig,
  type HubPingOutput,
  type HubRpcMethod,
} from "../shared/hub-protocol.ts";
import type { SyncedComputationObservation } from "../shared/binding-metadata.ts";
import type { FleetBridge, PaseoApi } from "./fleet.ts";

export function isHubConfigured(config: HubConnectionConfig | null | undefined): config is HubConnectionConfig {
  return Boolean(config && normalizeHubUrl(config.hubUrl).length > 0 && config.password.length > 0);
}

/**
 * Lightweight HTTP RPC client for calling `paseo-issue-hub`.
 */
export class HubRpcClient {
  readonly hubUrl: string;
  readonly password: string;

  constructor(config: HubConnectionConfig) {
    this.hubUrl = validateHubUrl(config.hubUrl);
    this.password = config.password;
  }

  async ping(): Promise<HubPingOutput> {
    const res = await fetch(`${this.hubUrl}/api/ping`, {
      method: "GET",
      headers: { Authorization: `Bearer ${this.password}` },
    });
    if (!res.ok) {
      throw new Error(`Issue Hub ping failed (${res.status})`);
    }
    const json = await res.json();
    return hubPingOutputSchema.parse(json);
  }

  async call<M extends HubRpcMethod>(method: M, input: unknown = {}): Promise<unknown> {
    let res: Response;
    try {
      res = await fetch(`${this.hubUrl}/api/rpc/${method}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.password}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(input ?? {}),
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        `无法连接 Issue Hub (${this.hubUrl})：${detail}。若此主机处于隔离网络，请清空该主机的 Hub 地址并改由可联网主机开启「联邦中继」。`,
      );
    }
    const text = await res.text();
    let parsedJson: unknown;
    try {
      parsedJson = text ? JSON.parse(text) : {};
    } catch {
      throw new Error(`Issue Hub returned non-JSON (${res.status}): ${text.slice(0, 120)}`);
    }
    const envelope = hubRpcEnvelopeSchema.safeParse(parsedJson);
    if (!envelope.success) {
      throw new Error(`Issue Hub returned unexpected response (${res.status})`);
    }
    if (!envelope.data.ok) {
      throw new Error(envelope.data.error);
    }
    const def = HUB_RPC_DEFINITIONS[method];
    return def.output.parse(envelope.data.data);
  }

  async registerComputation(input: ComputationRegistration & { serverId: string; agentId: string }): Promise<{
    snapshot: TrackerSnapshot;
    goal: Goal | null;
  }> {
    const res = await fetch(`${this.hubUrl}/api/rpc/registerComputation`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.password}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    });
    const json = await res.json();
    const envelope = hubRpcEnvelopeSchema.parse(json);
    if (!envelope.ok) throw new Error(envelope.error);
    return envelope.data as { snapshot: TrackerSnapshot; goal: Goal | null };
  }
}

/**
 * Subscribe to real-time TrackerSnapshot broadcasts from `paseo-issue-hub` over /ws/client.
 */
export function subscribeHubClientSnapshots(
  config: HubConnectionConfig,
  onSnapshot: (snapshot: TrackerSnapshot) => void,
  onError?: (error: Error) => void,
  options?: { maxConnectionLifetimeMs?: number },
): () => void {
  const maxLifetimeMs = options?.maxConnectionLifetimeMs ?? DEFAULT_WS_MAX_LIFETIME_MS;
  let stopped = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let rotateTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let latestSnapshot: TrackerSnapshot | null = null;

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  };

  const connect = () => {
    if (stopped) return;
    let url: string;
    try {
      url = toHubWebSocketUrl(config.hubUrl, "/ws/client");
    } catch (err) {
      onError?.(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const socket = new WebSocket(url);
    ws = socket;

    socket.addEventListener("open", () => {
      if (stopped) {
        socket.close();
        return;
      }
      socket.send(JSON.stringify({ type: "client.auth", password: config.password }));
    });

    socket.addEventListener("message", (ev) => {
      if (stopped) return;
      let json: unknown;
      try {
        json = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      const parsed = hubToClientMessageSchema.safeParse(json);
      if (!parsed.success) return;
      const msg = parsed.data;
      if (msg.type === "client.auth_ok") {
        attempt = 0;
        if (pingTimer) clearInterval(pingTimer);
        pingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          }
        }, 45_000);
        if (rotateTimer) clearTimeout(rotateTimer);
        if (maxLifetimeMs > 0) {
          rotateTimer = setTimeout(() => {
            rotateTimer = null;
            if (!stopped && ws === socket && socket.readyState === WebSocket.OPEN) {
              socket.close(1000, "Scheduled connection rotation");
            }
          }, computeWsRotateDelayMs(maxLifetimeMs));
        }
      } else if (msg.type === "client.auth_error") {
        onError?.(new Error(msg.error));
        stopped = true;
        socket.close();
      } else if (msg.type === "client.snapshot") {
        latestSnapshot = msg.snapshot;
        onSnapshot(msg.snapshot);
      } else if (msg.type === "client.delta") {
        if (latestSnapshot) {
          latestSnapshot = applyTrackerDelta(latestSnapshot, msg.delta);
          onSnapshot(latestSnapshot);
        }
      }
    });

    socket.addEventListener("error", () => {
      onError?.(new Error("Issue Hub WebSocket connection error"));
    });

    socket.addEventListener("close", () => {
      if (pingTimer) {
        clearInterval(pingTimer);
        pingTimer = null;
      }
      if (rotateTimer) {
        clearTimeout(rotateTimer);
        rotateTimer = null;
      }
      if (ws === socket) ws = null;
      scheduleReconnect();
    });
  };

  connect();

  return () => {
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (pingTimer) clearInterval(pingTimer);
    if (rotateTimer) clearTimeout(rotateTimer);
    ws?.close();
    ws = null;
  };
}

export type HubHostEvent = Extract<HostToHubMessage, { type: "host.event" }>["event"];

/**
 * Daemon-side outbound WebSocket agent that connects to `paseo-issue-hub` (/ws/host),
 * pushes local-only sessions & lifecycle events, and executes Hub-dispatched commands.
 */
export class HubDaemonAgent {
  private readonly config: HubConnectionConfig;
  private readonly fleet: FleetBridge;
  private readonly getPaseo: () => PaseoApi | null;
  private readonly activeSyncIntervalMs: number;
  private readonly idleSyncIntervalMs: number;
  private readonly maxConnectionLifetimeMs: number;
  private readonly allowRemoteControl: boolean;
  private readonly relayConnectedHosts: boolean;
  private ws: WebSocket | null = null;
  private authed = false;
  private authedServerId = "";
  private stopped = false;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncTimer: ReturnType<typeof setTimeout> | null = null;
  private debouncedSyncTimer: ReturnType<typeof setTimeout> | null = null;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private rotateTimer: ReturnType<typeof setTimeout> | null = null;
  private attempt = 0;
  private serverId = "local";
  private hostLabel = "本机";
  private lastSyncPayload = "";
  private hasActiveSessions = false;
  private paseoNotified = false;
  private directHubHostIds = new Set<string>();

  constructor(options: {
    config: HubConnectionConfig;
    fleet: FleetBridge;
    getPaseo: () => PaseoApi | null;
    syncIntervalMs?: number;
    idleSyncIntervalMs?: number;
    maxConnectionLifetimeMs?: number;
    allowRemoteControl?: boolean;
    relayConnectedHosts?: boolean;
  }) {
    this.config = options.config;
    this.fleet = options.fleet;
    this.getPaseo = options.getPaseo;
    this.activeSyncIntervalMs = options.syncIntervalMs ?? 10_000;
    this.idleSyncIntervalMs = options.idleSyncIntervalMs ?? 60_000;
    this.maxConnectionLifetimeMs = options.maxConnectionLifetimeMs ?? DEFAULT_WS_MAX_LIFETIME_MS;
    this.allowRemoteControl = Boolean(options.allowRemoteControl);
    this.relayConnectedHosts = Boolean(options.relayConnectedHosts);
  }

  getIdentity(): { serverId: string; hostLabel: string } {
    return { serverId: this.serverId, hostLabel: this.hostLabel };
  }

  isConnected(): boolean {
    return this.authed && this.ws?.readyState === WebSocket.OPEN;
  }

  private scheduleNextSync(): void {
    if (this.stopped) return;
    if (this.syncTimer) clearTimeout(this.syncTimer);
    const delay = this.hasActiveSessions ? this.activeSyncIntervalMs : this.idleSyncIntervalMs;
    this.syncTimer = setTimeout(() => {
      this.syncTimer = null;
      void this.pushLocalSync()
        .catch(() => undefined)
        .finally(() => this.scheduleNextSync());
    }, delay);
  }

  start(): void {
    this.stopped = false;
    void this.connect();
    this.scheduleNextSync();
  }

  stop(): void {
    this.stopped = true;
    this.authed = false;
    this.authedServerId = "";
    this.lastSyncPayload = "";
    this.directHubHostIds.clear();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.syncTimer) {
      clearTimeout(this.syncTimer);
      this.syncTimer = null;
    }
    if (this.debouncedSyncTimer) {
      clearTimeout(this.debouncedSyncTimer);
      this.debouncedSyncTimer = null;
    }
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.rotateTimer) {
      clearTimeout(this.rotateTimer);
      this.rotateTimer = null;
    }
    this.ws?.close();
    this.ws = null;
  }

  private requestDebouncedSync(delayMs = 400): void {
    if (this.stopped) return;
    if (this.debouncedSyncTimer) clearTimeout(this.debouncedSyncTimer);
    this.debouncedSyncTimer = setTimeout(() => {
      this.debouncedSyncTimer = null;
      void this.pushLocalSync().catch(() => undefined);
    }, delayMs);
  }

  private sendAuthIfOpen(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const authMsg: HostToHubMessage = {
      type: "host.auth",
      password: this.config.password,
      serverId: this.serverId,
      hostLabel: this.hostLabel,
    };
    this.ws.send(JSON.stringify(authMsg));
  }

  notifyPaseoReady(paseo: PaseoApi): void {
    if (this.stopped) return;
    const firstTime = !this.paseoNotified;
    this.paseoNotified = true;
    if (!firstTime && this.authedServerId && this.authedServerId !== "local") return;
    void (async () => {
      const id = await this.ensureIdentity(paseo);
      if (this.stopped) return;
      if (this.ws && this.ws.readyState === WebSocket.OPEN && id.serverId !== this.authedServerId) {
        this.sendAuthIfOpen();
      } else if (this.authed) {
        await this.pushLocalSync(paseo, true).catch(() => undefined);
      }
    })();
  }

  sendEvent(event: HubHostEvent): void {
    if (!this.authed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (event.kind === "turn_before") {
      this.hasActiveSessions = true;
      this.scheduleNextSync();
    }
    const msg: HostToHubMessage = { type: "host.event", event };
    this.ws.send(JSON.stringify(msg));
    if (event.kind !== "user_message_updated") {
      this.requestDebouncedSync(400);
    }
  }

  async ensureIdentity(paseoInput?: PaseoApi | null): Promise<{ serverId: string; hostLabel: string }> {
    const paseo = paseoInput ?? this.getPaseo();
    if (paseo) {
      await this.fleet.refreshHostDirectory(paseo).catch(() => undefined);
    }
    const self = this.fleet.getSelfHost();
    if (self.serverId && self.serverId !== "local") {
      this.serverId = self.serverId;
      this.hostLabel = self.label;
    }
    return { serverId: this.serverId, hostLabel: this.hostLabel };
  }

  async pushLocalSync(paseoInput?: PaseoApi | null, force = false): Promise<boolean> {
    if (!this.authed || !this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    const paseo = paseoInput ?? this.getPaseo();
    if (!paseo) return false;
    const res = await this.fleet.syncAllHosts(paseo);
    const selfId = res.selfHost.serverId;
    if (selfId && selfId !== "local") {
      this.serverId = selfId;
      this.hostLabel = res.selfHost.label;
    }
    // Report either this daemon's own agents/sessions, or (when relayConnectedHosts is enabled)
    // also include Paseo-federated remote hosts that are NOT already directly connected to Hub.
    const shouldIncludeServer = (sid: string): boolean => {
      if (sid === selfId || sid === "local") return true;
      if (!this.relayConnectedHosts) return false;
      return !this.directHubHostIds.has(sid);
    };
    const selectedAgents = res.discovered.filter((a) => shouldIncludeServer(a.serverId));
    const selectedSessions = Object.values(res.liveSessions).filter((s) => shouldIncludeServer(s.serverId));
    const { agents: localAgents, sessions: localSessions } = filterAndPruneAgentsForHubSync(
      selectedAgents,
      selectedSessions,
    );
    const relayedHosts = this.relayConnectedHosts
      ? res.hosts
          .filter(
            (h) =>
              !h.self &&
              h.serverId !== selfId &&
              h.serverId !== "local" &&
              !this.directHubHostIds.has(h.serverId),
          )
          .map((h) => ({ ...h, self: false }))
      : undefined;
    this.hasActiveSessions = localSessions.some(
      (s) => s.status === "running" || s.status === "initializing",
    );

    const msg: HostToHubMessage = {
      type: "host.sync",
      agents: localAgents,
      sessions: localSessions,
      ...(relayedHosts ? { relayedHosts } : {}),
    };
    const serialized = JSON.stringify(msg);
    if (!force && serialized === this.lastSyncPayload) {
      return false;
    }
    this.lastSyncPayload = serialized;
    this.ws.send(serialized);
    return true;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.attempt, 5));
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delay);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    await this.ensureIdentity();
    let url: string;
    try {
      url = toHubWebSocketUrl(this.config.hubUrl, "/ws/host");
    } catch {
      return;
    }

    const socket = new WebSocket(url);
    this.ws = socket;

    socket.addEventListener("open", () => {
      if (this.stopped) {
        socket.close();
        return;
      }
      const authMsg: HostToHubMessage = {
        type: "host.auth",
        password: this.config.password,
        serverId: this.serverId,
        hostLabel: this.hostLabel,
      };
      socket.send(JSON.stringify(authMsg));
    });

    socket.addEventListener("message", async (ev) => {
      if (this.stopped) return;
      let json: unknown;
      try {
        json = JSON.parse(typeof ev.data === "string" ? ev.data : String(ev.data));
      } catch {
        return;
      }
      const parsed = hubToHostMessageSchema.safeParse(json);
      if (!parsed.success) return;
      const msg = parsed.data;

      if (msg.type === "host.auth_ok") {
        this.authed = true;
        this.authedServerId = msg.serverId;
        this.attempt = 0;
        this.lastSyncPayload = "";
        if (this.pingTimer) clearInterval(this.pingTimer);
        this.pingTimer = setInterval(() => {
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "ping", ts: Date.now() }));
          }
        }, 45_000);
        if (this.rotateTimer) clearTimeout(this.rotateTimer);
        if (this.maxConnectionLifetimeMs > 0) {
          this.rotateTimer = setTimeout(() => {
            this.rotateTimer = null;
            if (!this.stopped && this.ws === socket && socket.readyState === WebSocket.OPEN) {
              socket.close(1000, "Scheduled connection rotation");
            }
          }, computeWsRotateDelayMs(this.maxConnectionLifetimeMs));
        }
        void this.pushLocalSync(undefined, true).catch(() => undefined);
        return;
      }

      if (msg.type === "host.auth_error") {
        console.error(`[paseo-issue] Issue Hub auth failed: ${msg.error}`);
        this.stopped = true;
        socket.close();
        return;
      }

      if (msg.type === "host.direct_hosts") {
        const nextSet = new Set(msg.directHostIds);
        const changed =
          nextSet.size !== this.directHubHostIds.size ||
          msg.directHostIds.some((id) => !this.directHubHostIds.has(id));
        this.directHubHostIds = nextSet;
        if (changed && this.relayConnectedHosts) {
          this.requestDebouncedSync(200);
        }
        return;
      }

      if (msg.type === "host.cmd_request") {
        await this.executeCommand(socket, msg.requestId, msg.command, msg.payload);
      }
    });

    socket.addEventListener("close", () => {
      this.authed = false;
      this.authedServerId = "";
      this.directHubHostIds.clear();
      if (this.pingTimer) {
        clearInterval(this.pingTimer);
        this.pingTimer = null;
      }
      if (this.rotateTimer) {
        clearTimeout(this.rotateTimer);
        this.rotateTimer = null;
      }
      if (this.ws === socket) this.ws = null;
      this.scheduleReconnect();
    });

    socket.addEventListener("error", () => {
      // Close event handles reconnect
    });
  }

  private async executeCommand(
    socket: WebSocket,
    requestId: string,
    command: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const reply = (ok: boolean, result?: unknown, error?: string) => {
      if (socket.readyState !== WebSocket.OPEN) return;
      const msg: HostToHubMessage = {
        type: "host.cmd_result",
        requestId,
        ok,
        ...(ok ? { result } : { error: error ?? "Command failed" }),
      };
      socket.send(JSON.stringify(msg));
    };

    try {
      if (REMOTE_CONTROL_HOST_COMMANDS.has(command as HostCommandName) && !this.allowRemoteControl) {
        reply(
          false,
          undefined,
          `主机 ${this.hostLabel} 未开启 Issue Hub 远程控制，已拒绝执行 ${command}。如需启用，请在该主机的 Issue Hub 设置中打开「允许 Hub 远程控制本机」或设置 PASEO_ISSUE_HUB_ALLOW_REMOTE_CONTROL=true。`,
        );
        return;
      }

      const selfId = this.fleet.getSelfHost().serverId;
      const requestedTarget = typeof payload.targetServerId === "string" && payload.targetServerId.trim()
        ? payload.targetServerId.trim()
        : selfId;
      const isRelayedTarget = requestedTarget !== selfId && requestedTarget !== "local";
      if (isRelayedTarget && !this.relayConnectedHosts) {
        reply(false, undefined, `主机 ${this.hostLabel} 未开启联邦中继，拒绝转发命令到 ${requestedTarget}。`);
        return;
      }
      const targetServerId = isRelayedTarget ? requestedTarget : selfId;

      switch (command) {
        case "approvePermission": {
          const ok = await this.fleet.approvePermission(
            targetServerId,
            String(payload.agentId),
            typeof payload.requestId === "string" ? payload.requestId : undefined,
          );
          reply(true, ok);
          break;
        }
        case "sendPrompt": {
          await this.fleet.sendPrompt(targetServerId, String(payload.agentId), String(payload.text ?? ""));
          reply(true, null);
          break;
        }
        case "dispatchSession": {
          const res = await this.fleet.dispatchSession({
            serverId: targetServerId,
            workspaceId: typeof payload.workspaceId === "string" ? payload.workspaceId : undefined,
            provider: typeof payload.provider === "string" ? payload.provider : undefined,
            title: String(payload.title ?? ""),
            prompt: String(payload.prompt ?? ""),
            goalId: String(payload.goalId ?? ""),
          });
          reply(true, res);
          break;
        }
        case "setAgentGoalMetadata": {
          await this.fleet.setAgentGoalMetadata(
            targetServerId,
            String(payload.agentId),
            typeof payload.goalId === "string" ? payload.goalId : null,
            typeof payload.goalLabel === "string" ? payload.goalLabel : null,
          );
          reply(true, null);
          break;
        }
        case "setAgentObservedComputations": {
          await this.fleet.setAgentObservedComputations(
            targetServerId,
            String(payload.agentId),
            (Array.isArray(payload.observations) ? payload.observations : []) as SyncedComputationObservation[],
          );
          reply(true, null);
          break;
        }
        case "fetchLastUserMessage": {
          const text = await this.fleet.fetchLastUserMessage(targetServerId, String(payload.agentId));
          reply(true, text);
          break;
        }
        case "fetchLastTurnSummary": {
          const text = await this.fleet.fetchLastTurnSummary(
            targetServerId,
            String(payload.agentId),
            typeof payload.turnId === "string" ? payload.turnId : null,
          );
          reply(true, text);
          break;
        }
        case "observeTurnBackgroundWork": {
          const outcome = payload.outcome === "failed" || payload.outcome === "canceled" ? payload.outcome : "completed";
          const res = await this.fleet.fetchBackgroundWorkForTurn(
            targetServerId,
            String(payload.agentId),
            typeof payload.turnId === "string" ? payload.turnId : null,
            outcome,
          );
          reply(true, res);
          break;
        }
        case "syncNow": {
          await this.pushLocalSync(undefined, true);
          reply(true, null);
          break;
        }
        default:
          reply(false, undefined, `Unsupported host command: ${command}`);
      }
    } catch (err) {
      reply(false, undefined, err instanceof Error ? err.message : String(err));
    }
  }
}
