import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WebSocket } from "ws";
import {
  applyTrackerDelta,
  computeTrackerDelta,
  filterAndPruneAgentsForHubSync,
  type HubDiscoveredAgent,
} from "../../paseo-issue/shared/hub-protocol.ts";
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
      // 1. Unauthenticated /health returns only { ok: true }; /api/ping requires Bearer password
      const healthRes = await fetch(`${baseUrl}/health`);
      assert.equal(healthRes.status, 200);
      const healthJson = await healthRes.json();
      assert.deepEqual(healthJson, { ok: true });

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

      // 4. Create an issue via HTTP RPC and verify WS client receives incremental client.delta
      const updatedDeltaPromise = waitForMessage(
        clientWs,
        (m) =>
          m.type === "client.delta" &&
          Array.isArray((m.delta as { upsertedGoals?: unknown[] })?.upsertedGoals) &&
          (m.delta as { upsertedGoals: unknown[] }).upsertedGoals.length === 1,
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
      await updatedDeltaPromise;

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

  it("closes WebSocket connections exceeding maxPayload with 1009", async () => {
    const store = new SqliteIssueStore(":memory:");
    const hub = await createIssueHubServer({
      store,
      password: "secret-password",
      pollIntervalMs: 60_000,
      maxWsPayloadBytes: 1024,
    });
    const { port } = await hub.listen(0, "127.0.0.1");
    const wsBase = `ws://127.0.0.1:${port}`;

    try {
      for (const path of ["/ws/host", "/ws/client"] as const) {
        const ws = new WebSocket(`${wsBase}${path}`);
        await new Promise<void>((resolve) => ws.once("open", () => resolve()));
        const closeCodePromise = new Promise<number>((resolve) => {
          ws.once("close", (code) => resolve(code));
        });
        ws.send("x".repeat(2048));
        const code = await closeCodePromise;
        assert.equal(code, 1009);
      }
    } finally {
      await hub.close();
    }
  });

  it("deduplicates identical host.sync frames and coalesces burst snapshot broadcasts", async () => {
    const store = new SqliteIssueStore(":memory:");
    const hub = await createIssueHubServer({
      store,
      password: "secret-password",
      pollIntervalMs: 60_000,
      broadcastCoalesceMs: 120,
    });
    const { port } = await hub.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    let hostWs: WebSocket | null = null;
    let clientWs: WebSocket | null = null;

    try {
      hostWs = new WebSocket(`${wsBase}/ws/host`);
      await new Promise<void>((resolve) => hostWs!.once("open", () => resolve()));
      const hostAuthed = waitForMessage(hostWs, (m) => m.type === "host.auth_ok");
      hostWs.send(JSON.stringify({
        type: "host.auth",
        password: "secret-password",
        serverId: "srv_pro",
        hostLabel: "MacBook Pro",
      }));
      await hostAuthed;

      clientWs = new WebSocket(`${wsBase}/ws/client`);
      await new Promise<void>((resolve) => clientWs!.once("open", () => resolve()));
      const initialSnap = waitForMessage(clientWs, (m) => m.type === "client.snapshot");
      clientWs.send(JSON.stringify({ type: "client.auth", password: "secret-password" }));
      await initialSnap;

      let broadcastCount = 0;
      let lastDeltaGoals = 0;
      clientWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          type?: string;
          delta?: { upsertedGoals?: unknown[] };
        };
        if (msg.type === "client.snapshot" || msg.type === "client.delta") {
          broadcastCount += 1;
          if (msg.type === "client.delta") {
            lastDeltaGoals = msg.delta?.upsertedGoals?.length ?? 0;
          }
        }
      });

      // Send 3 identical empty host.sync frames -> should not spam client broadcasts
      for (let i = 0; i < 3; i++) {
        hostWs.send(JSON.stringify({ type: "host.sync", agents: [], sessions: [] }));
      }
      await new Promise((r) => setTimeout(r, 200));
      assert.equal(broadcastCount, 0);

      // Burst 3 rapid issue creates -> should coalesce into 1 client.delta frame
      await Promise.all([1, 2, 3].map((n) =>
        fetch(`${baseUrl}/api/rpc/saveGoal`, {
          method: "POST",
          headers: {
            Authorization: "Bearer secret-password",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ title: `Burst issue ${n}` }),
        }),
      ));
      await new Promise((r) => setTimeout(r, 220));
      assert.equal(broadcastCount, 1);
      assert.equal(lastDeltaGoals, 3);
    } finally {
      hostWs?.close();
      clientWs?.close();
      await hub.close();
    }
  });

  it("prunes unrelated metadata/labels and stale closed agents in host.sync", () => {
    const now = Date.parse("2026-12-11T12:00:00Z");
    const baseAgent = (overrides: Partial<HubDiscoveredAgent>): HubDiscoveredAgent => ({
      serverId: "srv_air",
      hostLabel: "MacBook Air",
      agentId: "a1",
      workspaceId: "ws1",
      workspaceName: "repo",
      workspaceTitle: null,
      agentTitle: null,
      branch: "main",
      title: "Session",
      provider: "codex",
      status: "idle",
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      pendingPermissionId: null,
      pendingPermissionTitle: null,
      turnStartedAt: null,
      lastActivityAt: "2026-12-11T11:00:00Z",
      lastError: null,
      lastUserMessage: null,
      lastUserMessageAt: null,
      parentSessionKey: null,
      background: false,
      labels: { "paseo.parent-agent-id": "p1", "unrelated.label": "huge-noise" },
      metadata: { "paseo-goal.goalId": "goal-1", "huge.other.blob": "x".repeat(5000) },
      ...overrides,
    });

    const active = baseAgent({ agentId: "a-active", status: "running" });
    const staleClosedUnbound = baseAgent({
      agentId: "a-stale",
      status: "closed",
      lastActivityAt: "2026-12-01T00:00:00Z",
      metadata: { "other.key": "val" },
    });
    const staleClosedBound = baseAgent({
      agentId: "a-bound-closed",
      status: "closed",
      lastActivityAt: "2026-12-01T00:00:00Z",
      metadata: { "paseo-goal.goalId": "goal-1" },
    });

    const result = filterAndPruneAgentsForHubSync([active, staleClosedUnbound, staleClosedBound], [], now);
    assert.deepEqual(result.agents.map((a) => a.agentId), ["a-active", "a-bound-closed"]);
    assert.deepEqual(result.agents[0].metadata, { "paseo-goal.goalId": "goal-1" });
    assert.deepEqual(result.agents[0].labels, { "paseo.parent-agent-id": "p1" });

    // Round-trip delta check
    const s1 = {
      selfHostId: "issue-hub",
      selfHostLabel: "Issue Hub",
      hosts: [],
      goals: [],
      liveSessions: {},
      error: null,
    };
    assert.equal(computeTrackerDelta(s1, s1, 1), null);
    const s2 = { ...s1, error: "Temporary warning" };
    const delta = computeTrackerDelta(s1, s2, 1);
    assert.ok(delta);
    assert.deepEqual(applyTrackerDelta(s1, delta), s2);
  });

  it("relays isolated Host B through Host A and routes commands with targetServerId", async () => {
    const store = new SqliteIssueStore(":memory:");
    const hub = await createIssueHubServer({
      store,
      password: "secret-password",
      pollIntervalMs: 60_000,
    });
    const { port } = await hub.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;
    const wsBase = `ws://127.0.0.1:${port}`;

    let hostAWs: WebSocket | null = null;
    try {
      hostAWs = new WebSocket(`${wsBase}/ws/host`);
      await new Promise<void>((resolve) => hostAWs!.once("open", () => resolve()));
      const authed = waitForMessage(hostAWs, (m) => m.type === "host.auth_ok");
      hostAWs.send(JSON.stringify({
        type: "host.auth",
        password: "secret-password",
        serverId: "srv_a",
        hostLabel: "Host A",
      }));
      await authed;

      const forwardedPayloads: Array<Record<string, unknown>> = [];
      hostAWs.on("message", (raw) => {
        const msg = JSON.parse(raw.toString("utf8")) as {
          type?: string;
          requestId?: string;
          command?: string;
          payload?: Record<string, unknown>;
        };
        if (msg.type === "host.cmd_request" && msg.requestId) {
          forwardedPayloads.push(msg.payload ?? {});
          hostAWs!.send(JSON.stringify({ type: "host.cmd_result", requestId: msg.requestId, ok: true, result: true }));
        }
      });

      // Host A reports Host B as a relayed host
      hostAWs.send(JSON.stringify({
        type: "host.sync",
        agents: [],
        sessions: [],
        relayedHosts: [{ serverId: "srv_b", label: "Host B (Intranet)", self: false, status: "online" }],
      }));
      await new Promise((r) => setTimeout(r, 60));

      const pingRes = await fetch(`${baseUrl}/api/ping`, {
        headers: { Authorization: "Bearer secret-password" },
      });
      const ping = (await pingRes.json()) as { hosts: Array<{ serverId: string; label: string; status: string }> };
      assert.ok(ping.hosts.some((h) => h.serverId === "srv_a" && h.status === "online"));
      assert.ok(ping.hosts.some((h) => h.serverId === "srv_b" && h.label === "Host B (Intranet)" && h.status === "online"));

      // Command targeting srv_b is routed via srv_a with targetServerId = "srv_b"
      const approveRes = await fetch(`${baseUrl}/api/rpc/approveSessionPermission`, {
        method: "POST",
        headers: {
          Authorization: "Bearer secret-password",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ serverId: "srv_b", agentId: "ag-b1", requestId: "req-b1" }),
      });
      assert.equal(approveRes.status, 200);
      assert.equal(forwardedPayloads.length, 1);
      assert.equal(forwardedPayloads[0].targetServerId, "srv_b");
      assert.equal(forwardedPayloads[0].agentId, "ag-b1");

      // When Host C connects directly, Host A receives updated host.direct_hosts including srv_c
      const directWithCPromise = waitForMessage(
        hostAWs,
        (m) =>
          m.type === "host.direct_hosts" &&
          Array.isArray(m.directHostIds) &&
          m.directHostIds.includes("srv_c"),
      );
      const hostCWs = new WebSocket(`${wsBase}/ws/host`);
      await new Promise<void>((resolve) => hostCWs.once("open", () => resolve()));
      hostCWs.send(JSON.stringify({
        type: "host.auth",
        password: "secret-password",
        serverId: "srv_c",
        hostLabel: "Host C",
      }));
      const directWithC = await directWithCPromise;
      assert.deepEqual(directWithC.directHostIds, ["srv_a", "srv_c"]);

      // When Host C disconnects, Host A is notified so it can resume fallback relaying if needed
      const directWithoutCPromise = waitForMessage(
        hostAWs,
        (m) =>
          m.type === "host.direct_hosts" &&
          Array.isArray(m.directHostIds) &&
          !m.directHostIds.includes("srv_c"),
      );
      hostCWs.close();
      const directWithoutC = await directWithoutCPromise;
      assert.deepEqual(directWithoutC.directHostIds, ["srv_a"]);
    } finally {
      hostAWs?.close();
      await hub.close();
    }
  });

  it("serves standalone Web UI assets and blocks unknown or traversal paths", async () => {
    const store = new SqliteIssueStore(":memory:");
    const hub = await createIssueHubServer({
      store,
      password: "secret-password",
      pollIntervalMs: 60_000,
    });
    const { port } = await hub.listen(0, "127.0.0.1");
    const baseUrl = `http://127.0.0.1:${port}`;

    try {
      const indexRes = await fetch(`${baseUrl}/`);
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get("content-type") ?? "", /text\/html/);
      assert.equal(indexRes.headers.get("x-content-type-options"), "nosniff");
      const html = await indexRes.text();
      assert.ok(html.includes('<base href="/" />'));
      assert.ok(html.includes('<script type="module" src="web/app.js"></script>'));

      const prefixedRes = await fetch(`${baseUrl}/`, {
        headers: { "X-Forwarded-Prefix": "/issues" },
      });
      assert.equal(prefixedRes.status, 200);
      const prefixedHtml = await prefixedRes.text();
      assert.ok(prefixedHtml.includes('<base href="/issues/" />'));
      assert.ok(prefixedHtml.includes('window.__PASEO_BASE_PATH__ = "/issues"'));

      const headRes = await fetch(`${baseUrl}/`, { method: "HEAD" });
      assert.equal(headRes.status, 200);
      assert.equal(await headRes.text(), "");

      const cssRes = await fetch(`${baseUrl}/web/styles.css`);
      assert.equal(cssRes.status, 200);
      assert.match(cssRes.headers.get("content-type") ?? "", /text\/css/);
      assert.ok((await cssRes.text()).includes("--accent:"));

      const jsRes = await fetch(`${baseUrl}/web/app.js`);
      assert.equal(jsRes.status, 200);
      assert.match(jsRes.headers.get("content-type") ?? "", /application\/javascript/);
      assert.ok((await jsRes.text()).includes("client.delta"));

      const traversalRes = await fetch(`${baseUrl}/web/../src/cli.ts`);
      assert.equal(traversalRes.status, 404);

      const unknownRes = await fetch(`${baseUrl}/web/nonexistent.js`);
      assert.equal(unknownRes.status, 404);
    } finally {
      await hub.close();
    }
  });
});
