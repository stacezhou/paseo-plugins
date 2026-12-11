import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import { SqliteIssueStore } from "../src/sqlite-store.ts";
import { createIssueHubServer } from "../src/server.ts";

function waitForMessage(ws: WebSocket, predicate: (msg: Record<string, unknown>) => boolean, timeoutMs = 3000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Timed out waiting for WS message"));
    }, timeoutMs);
    const onMessage = (raw: WebSocket.RawData) => {
      const msg = JSON.parse(raw.toString("utf8")) as Record<string, unknown>;
      if (predicate(msg)) {
        cleanup();
        resolve(msg);
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
    };
    ws.on("message", onMessage);
  });
}

describe("paseo-issue-hub server", () => {
  it("handles auth, multi-host WS sync, client live broadcasts, and cross-host commands", async () => {
    const store = new SqliteIssueStore(":memory:");
    const hub = await createIssueHubServer({
      store,
      password: "secret-password",
      pollIntervalMs: 60_000,
    });
    const { port } = await hub.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    let hostWs: WebSocket | null = null;
    let clientWs: WebSocket | null = null;

    try {
      // 1. Unauthenticated /health works; /api/ping requires Bearer password
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = (await healthRes.json()) as { ok: boolean; service: string };
      assert.equal(healthJson.ok, true);
      assert.equal(healthJson.service, "paseo-issue-hub");

      const unauthed = await fetch(`${baseUrl}/api/ping`);
      assert.equal(unauthed.status, 401);

      const pingRes = await fetch(`${baseUrl}/api/ping`, {
        headers: { Authorization: "Bearer secret-password" },
      });
      assert.equal(pingRes.status, 200);

      // 2. Connect a mock Paseo daemon over /ws/host
      hostWs = new WebSocket(`${wsBase}/ws/host`);
      await new Promise<void>((resolve) => hostWs!.once("open", () => resolve()));
      const hostAuthed = waitForMessage(hostWs, (m) => m.type === "host.auth_ok");
      hostWs.send(JSON.stringify({
        type: "host.auth",
        password: "secret-password",
        serverId: "srv_air",
        hostLabel: "MacBook Air",
      }));
      await hostAuthed;

      // Handle Hub -> Daemon command requests
      const receivedCommands: string[] = [];
      hostWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          type?: string;
          requestId?: string;
          command?: string;
          payload?: Record<string, unknown>;
        };
        if (msg.type === "host.cmd_request" && msg.requestId && msg.command) {
          receivedCommands.push(msg.command);
          if (msg.command === "approvePermission") {
            hostWs!.send(JSON.stringify({ type: "host.cmd_result", requestId: msg.requestId, ok: true, result: true }));
          } else {
            hostWs!.send(JSON.stringify({ type: "host.cmd_result", requestId: msg.requestId, ok: true, result: null }));
          }
        }
      });

      // 3. Connect a frontend client over /ws/client
      clientWs = new WebSocket(`${wsBase}/ws/client`);
      await new Promise<void>((resolve) => clientWs!.once("open", () => resolve()));
      const initialSnapPromise = waitForMessage(clientWs, (m) => m.type === "client.snapshot");
      clientWs.send(JSON.stringify({ type: "client.auth", password: "secret-password" }));
      const initialSnap = await initialSnapPromise;
      assert.equal(initialSnap.type, "client.snapshot");

      // 4. Create an issue via HTTP RPC and verify WS client receives updated snapshot
      const updatedSnapPromise = waitForMessage(
        clientWs,
        (m) => m.type === "client.snapshot" && Array.isArray((m.snapshot as { goals?: unknown[] })?.goals) && (m.snapshot as { goals: unknown[] }).goals.length === 1,
      );
      const saveRes = await fetch(`${baseUrl}/api/rpc/saveGoal`, {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-password",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ title: "Cross-host issue from Air" }),
      });
      assert.equal(saveRes.status, 200);
      const saveBody = (await saveRes.json()) as { ok: boolean; data: { goals: Array<{ id: string; identifier: string }> } };
      assert.equal(saveBody.ok, true);
      assert.equal(saveBody.data.goals[0].identifier, "G-1");
      await updatedSnapPromise;

      // 5. Approve permission via Hub RPC -> routed to srv_air over WS
      const approveRes = await fetch(`${baseUrl}/api/rpc/approveSessionPermission`, {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-password",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ serverId: "srv_air", agentId: "agent-1", requestId: "req-1" }),
      });
      assert.equal(approveRes.status, 200);
      assert.ok(receivedCommands.includes("approvePermission"));
    } finally {
      hostWs?.close();
      clientWs?.close();
      await hub.close();
    }
  });
});
