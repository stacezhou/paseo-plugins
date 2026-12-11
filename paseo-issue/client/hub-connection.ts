import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { TrackerSnapshot } from "../shared/contracts.ts";
import {
  applyTrackerDelta,
  computeWsRotateDelayMs,
  DEFAULT_WS_MAX_LIFETIME_MS,
  HUB_RPC_DEFINITIONS,
  hubPingOutputSchema,
  hubRpcEnvelopeSchema,
  hubToClientMessageSchema,
  toHubWebSocketUrl,
  validateHubUrl,
  type HubConnectionConfig,
  type HubPingOutput,
  type HubRpcMethod,
} from "../shared/hub-protocol.ts";
import type { FleetStore, TrackerHost } from "./fleet-store.ts";

export const ISSUE_HUB_HOST_ID = "issue-hub";

const CONTRACT_TO_METHOD = new Map<unknown, HubRpcMethod>(
  (Object.entries(HUB_RPC_DEFINITIONS) as Array<[HubRpcMethod, unknown]>).map(([name, contract]) => [contract, name]),
);

async function invokeHubRpc(config: HubConnectionConfig, method: HubRpcMethod, input: unknown): Promise<unknown> {
  const baseUrl = validateHubUrl(config.hubUrl);
  const res = await fetch(`${baseUrl}/api/rpc/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.password}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(input ?? {}),
  });
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : {};
  } catch {
    throw new Error(`Issue Hub 返回了非 JSON 响应 (${res.status})`);
  }
  const envelope = hubRpcEnvelopeSchema.safeParse(json);
  if (!envelope.success) {
    throw new Error(`Issue Hub 响应格式异常 (${res.status})`);
  }
  if (!envelope.data.ok) {
    throw new Error(envelope.data.error);
  }
  return HUB_RPC_DEFINITIONS[method].output.parse(envelope.data.data);
}

export async function pingIssueHub(config: HubConnectionConfig): Promise<HubPingOutput> {
  const baseUrl = validateHubUrl(config.hubUrl);
  const res = await fetch(`${baseUrl}/api/ping`, {
    method: "GET",
    headers: { Authorization: `Bearer ${config.password}` },
  });
  if (res.status === 401) {
    throw new Error("密码校验失败 (401 Unauthorized)");
  }
  if (!res.ok) {
    throw new Error(`连接失败 (HTTP ${res.status})`);
  }
  return hubPingOutputSchema.parse(await res.json());
}

function createHubRpcAdapter(config: HubConnectionConfig): NonNullable<TrackerHost["client"]> {
  const rpc: PluginClientContext["rpc"] = (async (contract: unknown, input: unknown) => {
    const method = CONTRACT_TO_METHOD.get(contract);
    if (!method) {
      throw new Error("Unsupported Issue Hub RPC contract");
    }
    return await invokeHubRpc(config, method, input);
  }) as PluginClientContext["rpc"];
  return { rpc };
}

/**
 * Connects the frontend plugin directly to `paseo-issue-hub` via HTTPS RPC + WSS subscription,
 * registering a single unified virtual host (`issue-hub`) in `FleetStore`.
 */
export function connectDirectIssueHub(
  config: HubConnectionConfig,
  store: FleetStore,
  onSnapshot: (snapshot: TrackerSnapshot) => void,
  options?: { maxConnectionLifetimeMs?: number },
): () => void {
  const safeUrl = validateHubUrl(config.hubUrl);
  const normalized: HubConnectionConfig = { hubUrl: safeUrl, password: config.password };
  const maxLifetimeMs = options?.maxConnectionLifetimeMs ?? DEFAULT_WS_MAX_LIFETIME_MS;

  let stopped = false;
  let ws: WebSocket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let rotateTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let revision = 0;
  let latestSnapshot: TrackerSnapshot | null = null;

  const clientAdapter = createHubRpcAdapter(normalized);
  const registration = store.register(ISSUE_HUB_HOST_ID, "Issue Hub", clientAdapter);
  store.setExclusiveHost(ISSUE_HUB_HOST_ID);

  const apply = (snapshot: TrackerSnapshot) => {
    if (stopped) return;
    latestSnapshot = snapshot;
    onSnapshot(snapshot);
    registration.update(snapshot);
  };

  // Immediate initial fetch over HTTPS
  void invokeHubRpc(normalized, "getSnapshot", {})
    .then((snap) => {
      if (revision === 0) apply(snap as TrackerSnapshot);
    })
    .catch((err) => {
      if (!stopped) registration.fail(err);
    });

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(attempt, 5));
    attempt += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connectWs();
    }, delay);
  };

  const connectWs = () => {
    if (stopped) return;
    let wsUrl: string;
    try {
      wsUrl = toHubWebSocketUrl(normalized.hubUrl, "/ws/client");
    } catch (err) {
      registration.fail(err);
      return;
    }

    const socket = new WebSocket(wsUrl);
    ws = socket;

    socket.addEventListener("open", () => {
      if (stopped) {
        socket.close();
        return;
      }
      socket.send(JSON.stringify({ type: "client.auth", password: normalized.password }));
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
        registration.fail(new Error(msg.error));
        stopped = true;
        socket.close();
      } else if (msg.type === "client.snapshot") {
        revision += 1;
        apply(msg.snapshot);
      } else if (msg.type === "client.delta") {
        revision += 1;
        if (latestSnapshot) {
          apply(applyTrackerDelta(latestSnapshot, msg.delta));
        } else {
          void invokeHubRpc(normalized, "getSnapshot", {})
            .then((snap) => apply(snap as TrackerSnapshot))
            .catch(() => undefined);
        }
      }
    });

    socket.addEventListener("error", () => {
      if (!stopped) registration.fail(new Error("Issue Hub WebSocket 连接异常"));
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

  connectWs();

  return () => {
    stopped = true;
    if (reconnectTimer) clearTimeout(reconnectTimer);
    if (pingTimer) clearInterval(pingTimer);
    if (rotateTimer) clearTimeout(rotateTimer);
    ws?.close();
    ws = null;
    store.setExclusiveHost(null);
    registration.dispose();
  };
}

/**
 * Process-wide singleton coordinator so multiple mounted host instances in Paseo UI
 * share a single direct connection to `paseo-issue-hub`.
 */
let activeHubKey = "";
let activeHubCleanup: (() => void) | null = null;

export function syncDirectIssueHubConnection(
  config: HubConnectionConfig | null | undefined,
  store: FleetStore,
  onSnapshot: (snapshot: TrackerSnapshot) => void,
): void {
  const rawUrl = config?.hubUrl?.trim() ?? "";
  const password = config?.password ?? "";
  if (!rawUrl || !password) {
    if (activeHubCleanup) {
      activeHubCleanup();
      activeHubCleanup = null;
      activeHubKey = "";
    }
    return;
  }

  let safeUrl: string;
  try {
    safeUrl = validateHubUrl(rawUrl);
  } catch {
    return;
  }

  const nextKey = `${safeUrl}\0${password}`;
  if (nextKey === activeHubKey && activeHubCleanup) return;

  if (activeHubCleanup) {
    activeHubCleanup();
    activeHubCleanup = null;
  }

  activeHubKey = nextKey;
  activeHubCleanup = connectDirectIssueHub({ hubUrl: safeUrl, password }, store, onSnapshot);
}
