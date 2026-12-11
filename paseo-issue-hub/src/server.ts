import { createHash, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, type WebSocket } from "ws";
import type { FleetBridge } from "../../paseo-issue/server/fleet.ts";
import type { GoalStore } from "../../paseo-issue/server/store.ts";
import { GoalTrackerEngine } from "../../paseo-issue/server/tracker.ts";
import type { TrackerSnapshot } from "../../paseo-issue/shared/contracts.ts";
import {
  clientToHubMessageSchema,
  computeTrackerDelta,
  hostToHubMessageSchema,
  HUB_RPC_DEFINITIONS,
  hubRegisterComputationInputSchema,
  type HubRpcMethod,
  type HubToClientMessage,
  type HubToHostMessage,
} from "../../paseo-issue/shared/hub-protocol.ts";
import { HubHostRegistry } from "./host-registry.ts";

export interface IssueHubServerOptions {
  store: GoalStore;
  password: string;
  hubId?: string;
  hubLabel?: string;
  hostOfflineGraceMs?: number;
  pollIntervalMs?: number;
  broadcastCoalesceMs?: number;
  commandTimeoutMs?: number;
  maxWsPayloadBytes?: number;
  now?: () => Date;
}

export interface IssueHubInstance {
  httpServer: Server;
  tracker: GoalTrackerEngine;
  registry: HubHostRegistry;
  listen(port: number, host?: string): Promise<{ port: number; host: string }>;
  close(): Promise<void>;
}

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB
const DEFAULT_HOST_WS_MAX_PAYLOAD_BYTES = 2 * 1024 * 1024; // 2 MiB
const CLIENT_WS_MAX_PAYLOAD_BYTES = 64 * 1024; // 64 KiB (client only sends auth/ping)

const WEB_ROOT_DIR = fileURLToPath(new URL("../web", import.meta.url));
const WEB_ASSETS: Readonly<Record<string, { file: string; contentType: string }>> = {
  "/": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/index.html": { file: "index.html", contentType: "text/html; charset=utf-8" },
  "/web/styles.css": { file: "styles.css", contentType: "text/css; charset=utf-8" },
  "/web/app.js": { file: "app.js", contentType: "application/javascript; charset=utf-8" },
};

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function verifyPassword(expected: string, candidate: string): boolean {
  if (!expected) return false;
  return timingSafeEqual(sha256(expected), sha256(candidate));
}

function extractBearerToken(req: IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1] : null;
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse): void {
  const origin = req.headers.origin;
  res.setHeader("Access-Control-Allow-Origin", typeof origin === "string" && origin ? origin : "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Vary", "Origin");
}

function extractForwardedPrefix(req: IncomingMessage): string {
  const raw = req.headers["x-forwarded-prefix"];
  const first = (Array.isArray(raw) ? raw[0] : raw)?.split(",")[0]?.trim() ?? "";
  if (!first || first === "/") return "";
  // Allow only safe URL path characters
  if (!/^\/[a-zA-Z0-9/_-]+$/.test(first) || first.includes("..")) return "";
  return first.replace(/\/+$/, "");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.statusCode = status;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.end(body);
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  return JSON.parse(text);
}

function sendWs(ws: WebSocket, msg: HubToClientMessage | HubToHostMessage): void {
  if (ws.readyState === 1) {
    ws.send(JSON.stringify(msg));
  }
}

export async function createIssueHubServer(options: IssueHubServerOptions): Promise<IssueHubInstance> {
  if (!options.password || options.password.trim().length === 0) {
    throw new Error("PASEO_ISSUE_HUB_PASSWORD must be non-empty.");
  }

  const hubId = options.hubId ?? "issue-hub";
  const hubLabel = options.hubLabel ?? "Issue Hub";

  const registry = new HubHostRegistry({
    hubId,
    hubLabel,
    commandTimeoutMs: options.commandTimeoutMs,
    now: options.now,
  });

  const tracker = new GoalTrackerEngine({
    store: options.store,
    fleet: registry as unknown as FleetBridge,
    hostOfflineGraceMs: options.hostOfflineGraceMs,
    now: options.now,
  });
  await tracker.initialize();

  const authedClients = new Set<WebSocket>();
  const broadcastCoalesceMs = options.broadcastCoalesceMs ?? 80;
  let lastBroadcastSnapshot: TrackerSnapshot | null = null;
  let broadcastRevision = 0;
  let pendingSnapshot: TrackerSnapshot | null = null;
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;

  const flushBroadcast = () => {
    broadcastTimer = null;
    const snap = pendingSnapshot;
    pendingSnapshot = null;
    if (!snap || authedClients.size === 0) return;

    let serialized: string;
    if (lastBroadcastSnapshot) {
      const delta = computeTrackerDelta(lastBroadcastSnapshot, snap, broadcastRevision + 1);
      if (!delta) return;
      broadcastRevision += 1;
      lastBroadcastSnapshot = snap;
      serialized = JSON.stringify({ type: "client.delta", delta } satisfies HubToClientMessage);
    } else {
      broadcastRevision += 1;
      lastBroadcastSnapshot = snap;
      serialized = JSON.stringify({
        type: "client.snapshot",
        revision: broadcastRevision,
        snapshot: snap,
      } satisfies HubToClientMessage);
    }

    for (const ws of authedClients) {
      if (ws.readyState === 1) {
        ws.send(serialized);
      }
    }
  };

  const unsubTracker = tracker.subscribe((snapshot: TrackerSnapshot) => {
    if (authedClients.size === 0) return;
    pendingSnapshot = snapshot;
    if (broadcastCoalesceMs <= 0) {
      flushBroadcast();
      return;
    }
    if (!broadcastTimer) {
      broadcastTimer = setTimeout(flushBroadcast, broadcastCoalesceMs);
    }
  });

  const pollIntervalMs = options.pollIntervalMs ?? 12_000;
  const pollTimer = setInterval(() => {
    void tracker.syncFleet().catch(() => undefined);
    void tracker.pollComputations().catch(() => undefined);
  }, pollIntervalMs);

  async function dispatchRpc(method: string, rawInput: unknown): Promise<unknown> {
    if (method === "registerComputation") {
      const parsed = hubRegisterComputationInputSchema.parse(rawInput);
      const { serverId, agentId, ...reg } = parsed;
      // Ensure the host is known when registering computation
      const snap = await tracker.registerComputation(reg, agentId);
      const goal = snap.goals.find((g) => g.id === reg.goalId || g.identifier.toUpperCase() === reg.goalId.toUpperCase());
      const task = goal?.tasks.find((t) => t.id === reg.id && (t.serverId === serverId || t.agentId === agentId))
        ?? goal?.tasks.find((t) => t.id === reg.id);
      return { snapshot: snap, goal: goal ?? null, task: task ?? null };
    }

    if (!(method in HUB_RPC_DEFINITIONS)) {
      throw new Error(`Unknown RPC method: ${method}`);
    }

    const typedMethod = method as HubRpcMethod;
    const def = HUB_RPC_DEFINITIONS[typedMethod];
    const input = def.input.parse(rawInput ?? {});

    switch (typedMethod) {
      case "getSnapshot":
        return tracker.snapshot();
      case "saveGoal":
        return await tracker.saveGoal(input as Parameters<GoalTrackerEngine["saveGoal"]>[0]);
      case "patchGoal":
        return await tracker.patchGoal(input as Parameters<GoalTrackerEngine["patchGoal"]>[0]);
      case "archiveGoal": {
        const { id, archived } = input as { id: string; archived: boolean };
        return await tracker.archiveGoal(id, archived);
      }
      case "removeGoal": {
        const { id, cascade } = input as { id: string; cascade?: boolean };
        return await tracker.removeGoal(id, cascade);
      }
      case "bindSession":
        return await tracker.bindSession(input as Parameters<GoalTrackerEngine["bindSession"]>[0]);
      case "unbindSession": {
        const { goalId, serverId, agentId } = input as { goalId: string; serverId: string; agentId: string };
        return await tracker.unbindSession(goalId, agentId, serverId);
      }
      case "approveSessionPermission": {
        const { serverId, agentId, requestId } = input as { serverId: string; agentId: string; requestId?: string };
        return await tracker.approvePermission(serverId, agentId, requestId);
      }
      case "resumeGoalSession": {
        const { goalId, serverId, agentId, prompt } = input as {
          goalId: string;
          serverId: string;
          agentId: string;
          prompt?: string;
        };
        return await tracker.resumeSession(goalId, serverId, agentId, prompt);
      }
      case "dispatchGoalSession":
        return await tracker.dispatchSession(input as Parameters<GoalTrackerEngine["dispatchSession"]>[0]);
      case "refreshSessions":
        return await tracker.syncFleet();
      case "listGoalTimeline": {
        const { goalId, limit, kind } = input as {
          goalId: string;
          limit?: number;
          kind?: "all" | "comment" | "activity";
        };
        return await tracker.listTimeline(goalId, { limit, kind });
      }
      case "addGoalComment":
        return await tracker.addComment(input as Parameters<GoalTrackerEngine["addComment"]>[0]);
      case "resolveGoalAttention":
        return await tracker.resolveAttention(input as Parameters<GoalTrackerEngine["resolveAttention"]>[0]);
      case "deleteGoalComment": {
        const { goalId, entryId } = input as { goalId: string; entryId: string };
        return await tracker.deleteComment(goalId, entryId);
      }
    }
  }

  const httpServer = createServer(async (req, res) => {
    setCorsHeaders(req, res);

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    const url = new URL(req.url ?? "/", "http://localhost");
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      sendJson(res, 200, { ok: true });
      return;
    }

    // Standalone Web UI static assets (unauthenticated shell; API & WS remain password-protected)
    if ((req.method === "GET" || req.method === "HEAD") && Object.hasOwn(WEB_ASSETS, pathname)) {
      const asset = WEB_ASSETS[pathname];
      try {
        let content: Buffer | string = await readFile(join(WEB_ROOT_DIR, asset.file));
        if (asset.file === "index.html") {
          const prefix = extractForwardedPrefix(req);
          const baseHref = prefix ? `${prefix}/` : "/";
          const injection = `<base href="${baseHref}" />\n  <script>window.__PASEO_BASE_PATH__ = ${JSON.stringify(prefix)};</script>`;
          content = Buffer.from(content.toString("utf8").replace("<!--PASEO_BASE-->", injection), "utf8");
        }
        res.statusCode = 200;
        res.setHeader("Content-Type", asset.contentType);
        res.setHeader("Cache-Control", "no-cache");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Referrer-Policy", "no-referrer");
        if (req.method === "HEAD") {
          res.setHeader("Content-Length", content.byteLength);
          res.end();
        } else {
          res.end(content);
        }
      } catch {
        sendJson(res, 404, { ok: false, error: "Web UI asset not found" });
      }
      return;
    }

    // All /api/* endpoints require Bearer password authentication
    if (pathname.startsWith("/api/")) {
      const token = extractBearerToken(req);
      if (!token || !verifyPassword(options.password, token)) {
        sendJson(res, 401, { ok: false, error: "Unauthorized" });
        return;
      }

      if (req.method === "GET" && pathname === "/api/ping") {
        sendJson(res, 200, {
          ok: true,
          service: "paseo-issue-hub",
          hubId,
          hosts: registry.listHosts(),
          issueCount: tracker.snapshot().goals.length,
        });
        return;
      }

      if (req.method === "POST" && pathname.startsWith("/api/rpc/")) {
        const method = pathname.slice("/api/rpc/".length);
        try {
          const body = await readJsonBody(req);
          const data = await dispatchRpc(method, body);
          sendJson(res, 200, { ok: true, data });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.startsWith("Unknown RPC method") ? 404 : 400;
          sendJson(res, status, { ok: false, error: message });
        }
        return;
      }
    }

    sendJson(res, 404, { ok: false, error: "Not found" });
  });

  const hostMaxPayload = options.maxWsPayloadBytes ?? DEFAULT_HOST_WS_MAX_PAYLOAD_BYTES;
  const clientMaxPayload = Math.min(hostMaxPayload, CLIENT_WS_MAX_PAYLOAD_BYTES);
  const hostWss = new WebSocketServer({ noServer: true, maxPayload: hostMaxPayload, perMessageDeflate: true });
  const clientWss = new WebSocketServer({ noServer: true, maxPayload: clientMaxPayload, perMessageDeflate: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/ws/host") {
      hostWss.handleUpgrade(req, socket, head, (ws) => {
        hostWss.emit("connection", ws, req);
      });
    } else if (url.pathname === "/ws/client") {
      clientWss.handleUpgrade(req, socket, head, (ws) => {
        clientWss.emit("connection", ws, req);
      });
    } else {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
    }
  });

  // ---- /ws/host: Paseo Daemon connections ----
  hostWss.on("connection", (ws) => {
    ws.on("error", () => undefined);
    let authedServerId: string | null = null;
    const authTimer = setTimeout(() => {
      if (!authedServerId) {
        sendWs(ws, { type: "host.auth_error", error: "Authentication timeout" });
        ws.close(4001, "Auth timeout");
      }
    }, 10_000);

    ws.on("message", async (raw) => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      const parsed = hostToHubMessageSchema.safeParse(json);
      if (!parsed.success) return;
      const msg = parsed.data;

      if (msg.type === "ping") {
        if (authedServerId) registry.touchHost(authedServerId);
        sendWs(ws, { type: "pong", ts: msg.ts });
        return;
      }

      if (msg.type === "host.auth") {
        if (!verifyPassword(options.password, msg.password)) {
          sendWs(ws, { type: "host.auth_error", error: "Invalid password" });
          ws.close(4003, "Invalid password");
          return;
        }
        clearTimeout(authTimer);
        if (authedServerId && authedServerId !== msg.serverId) {
          registry.removeHost(authedServerId);
        }
        authedServerId = msg.serverId;
        registry.registerHost(msg.serverId, msg.hostLabel, ws);
        sendWs(ws, { type: "host.auth_ok", hubId, serverId: msg.serverId });
        registry.broadcastDirectHosts();
        void tracker.syncFleet().catch(() => undefined);
        return;
      }

      if (!authedServerId) {
        sendWs(ws, { type: "host.auth_error", error: "Not authenticated" });
        ws.close(4003, "Not authenticated");
        return;
      }

      if (msg.type === "host.sync") {
        const changed = registry.updateHostSync(
          authedServerId,
          msg.agents,
          msg.sessions,
          msg.relayedHosts ?? [],
        );
        if (changed) {
          await tracker.syncFleet().catch(() => undefined);
        }
        return;
      }

      if (msg.type === "host.cmd_result") {
        registry.handleCommandResult(msg.requestId, msg.ok, msg.result, msg.error);
        return;
      }

      if (msg.type === "host.event") {
        registry.touchHost(authedServerId);
        const ev = msg.event;
        const hostLabel = registry.getHostLabel(authedServerId);
        try {
          switch (ev.kind) {
            case "subagent_discovered":
              await tracker.handleSubagentDiscovered({
                serverId: authedServerId,
                hostLabel,
                agentId: ev.agentId,
                workspaceId: ev.workspaceId,
                title: ev.title,
                provider: ev.provider,
                parentSessionKey: ev.parentSessionKey,
                background: ev.background,
              });
              break;
            case "turn_before":
              await tracker.onTurnBefore({
                serverId: authedServerId,
                id: ev.agentId,
                workspaceId: ev.workspaceId,
                title: ev.title,
                provider: ev.provider,
                parentSessionKey: ev.parentSessionKey,
                background: ev.background,
              });
              break;
            case "user_message_updated":
              tracker.updateLiveSessionUserMessage(authedServerId, ev.agentId, ev.text);
              break;
            case "turn_after":
              await tracker.onTurnAfter(
                {
                  serverId: authedServerId,
                  id: ev.agentId,
                  workspaceId: ev.workspaceId,
                  title: ev.title,
                  provider: ev.provider,
                  parentSessionKey: ev.parentSessionKey,
                  background: ev.background,
                  ...(ev.nativeHeartbeats ? { nativeHeartbeats: ev.nativeHeartbeats } : {}),
                  ...(ev.nativeHeartbeatsObservedAt
                    ? { nativeHeartbeatsObservedAt: ev.nativeHeartbeatsObservedAt }
                    : {}),
                  ...(ev.backgroundWork ? { backgroundWork: ev.backgroundWork } : {}),
                  ...(ev.backgroundWorkObservedAt
                    ? { backgroundWorkObservedAt: ev.backgroundWorkObservedAt }
                    : {}),
                },
                ev.outcome,
                ev.summary ?? null,
              );
              break;
            case "permission_before":
              await tracker.onPermissionBefore(authedServerId, ev.agentId, ev.requestId, ev.title, {
                parentSessionKey: ev.parentSessionKey ?? null,
                background: ev.background,
              });
              break;
            case "permission_after":
              await tracker.onPermissionAfter(authedServerId, ev.agentId);
              break;
            case "session_closed":
              await tracker.onSessionClosed(authedServerId, ev.agentId, ev.archived);
              break;
          }
        } catch (err) {
          console.error(
            `[paseo-issue-hub] Failed handling host.event (${ev.kind}) from ${authedServerId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (authedServerId) {
        registry.markHostOffline(authedServerId, ws);
        registry.broadcastDirectHosts();
        void tracker.syncFleet().catch(() => undefined);
      }
    });
  });

  // ---- /ws/client: Frontend UI subscriptions ----
  clientWss.on("connection", (ws) => {
    ws.on("error", () => undefined);
    let authed = false;
    const authTimer = setTimeout(() => {
      if (!authed) {
        sendWs(ws, { type: "client.auth_error", error: "Authentication timeout" });
        ws.close(4001, "Auth timeout");
      }
    }, 10_000);

    ws.on("message", (raw) => {
      let json: unknown;
      try {
        json = JSON.parse(raw.toString("utf8"));
      } catch {
        return;
      }
      const parsed = clientToHubMessageSchema.safeParse(json);
      if (!parsed.success) return;
      const msg = parsed.data;

      if (msg.type === "ping") {
        sendWs(ws, { type: "pong", ts: msg.ts });
        return;
      }

      if (msg.type === "client.auth") {
        if (!verifyPassword(options.password, msg.password)) {
          sendWs(ws, { type: "client.auth_error", error: "Invalid password" });
          ws.close(4003, "Invalid password");
          return;
        }
        clearTimeout(authTimer);
        authed = true;
        // Flush any pending delta for existing clients first so the new client joins cleanly at the latest state.
        if (broadcastTimer) {
          clearTimeout(broadcastTimer);
          flushBroadcast();
        }
        const currentSnap = lastBroadcastSnapshot ?? tracker.snapshot();
        lastBroadcastSnapshot = currentSnap;
        authedClients.add(ws);
        sendWs(ws, { type: "client.auth_ok", hubId });
        sendWs(ws, {
          type: "client.snapshot",
          revision: broadcastRevision,
          snapshot: currentSnap,
        });
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      authedClients.delete(ws);
    });
  });

  return {
    httpServer,
    tracker,
    registry,
    listen(port: number, host = "0.0.0.0") {
      return new Promise((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(port, host, () => {
          httpServer.off("error", reject);
          const addr = httpServer.address();
          const boundPort = typeof addr === "object" && addr ? addr.port : port;
          resolve({ port: boundPort, host });
        });
      });
    },
    async close() {
      clearInterval(pollTimer);
      if (broadcastTimer) {
        clearTimeout(broadcastTimer);
        broadcastTimer = null;
      }
      unsubTracker();
      for (const ws of authedClients) {
        try {
          ws.close(1001, "Server shutting down");
        } catch {
          // Ignore
        }
      }
      authedClients.clear();
      registry.dispose();
      hostWss.close();
      clientWss.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await tracker.dispose();
      await options.store.close();
    },
  };
}
