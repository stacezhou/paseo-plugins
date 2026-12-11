import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { saveGoal, type TrackerSnapshot } from "../../paseo-issue/shared/contracts.ts";
import {
  computeWsRotateDelayMs,
  DEFAULT_WS_MAX_LIFETIME_MS,
  toHubWebSocketUrl,
  validateHubUrl,
} from "../../paseo-issue/shared/hub-protocol.ts";
import { FleetStore } from "../../paseo-issue/client/fleet-store.ts";
import { createFleetGoalActions } from "../../paseo-issue/client/fleet-tracker.ts";
import { connectDirectIssueHub, ISSUE_HUB_HOST_ID, pingIssueHub } from "../../paseo-issue/client/hub-connection.ts";
import type { FleetBridge } from "../../paseo-issue/server/fleet.ts";
import { HubDaemonAgent } from "../../paseo-issue/server/hub-client.ts";
import { SqliteIssueStore } from "../src/sqlite-store.ts";
import { createIssueHubServer } from "../src/server.ts";

describe("end-to-end Issue Hub + frontend direct client", () => {
  it("enforces HTTPS/WSS for public domains while allowing localhost http/ws", () => {
    assert.equal(validateHubUrl("issues.example.com/"), "https://issues.example.com");
    assert.equal(toHubWebSocketUrl("https://issues.example.com", "/ws/host"), "wss://issues.example.com/ws/host");
    assert.equal(toHubWebSocketUrl("https://issues.example.com", "/ws/client"), "wss://issues.example.com/ws/client");
    assert.throws(() => validateHubUrl("http://issues.example.com"), /https:\/\//);
    assert.equal(validateHubUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
    assert.equal(toHubWebSocketUrl("http://127.0.0.1:8787", "/ws/client"), "ws://127.0.0.1:8787/ws/client");
  });

  it("connects FleetStore directly to paseo-issue-hub, hides local hosts, and syncs live mutations", async () => {
    const store = new SqliteIssueStore(":memory:");
    const hub = await createIssueHubServer({
      store,
      password: "e2e-password",
      pollIntervalMs: 60_000,
    });
    const { port } = await hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${port}`;

    const fleetStore = new FleetStore();
    // Pre-register a local daemon host to verify exclusive Hub mode hides it cleanly
    const localReg = fleetStore.register("srv_local", "Local Mac", null);
    assert.equal(fleetStore.read().length, 1);

    const snapshots: TrackerSnapshot[] = [];
    const disconnect = connectDirectIssueHub({ hubUrl, password: "e2e-password" }, fleetStore, (snap) => {
      snapshots.push(snap);
    });

    try {
      // Only the unified Issue Hub host should be visible
      assert.deepEqual(
        fleetStore.read().map((h) => h.hostId),
        [ISSUE_HUB_HOST_ID],
      );

      const ping = await pingIssueHub({ hubUrl, password: "e2e-password" });
      assert.equal(ping.ok, true);
      assert.equal(ping.service, "paseo-issue-hub");

      // Create an issue through createFleetGoalActions using a Paseo host ID (e.g. srv_YLJ564_44OKU)
      // while Hub exclusive mode is active — must route cleanly to issue-hub instead of throwing "离线".
      const actions = createFleetGoalActions(fleetStore, "srv_YLJ564_44OKU", null);
      assert.equal(actions.createHostId, ISSUE_HUB_HOST_ID);
      const saved = await actions.saveGoal({ title: "Direct Hub UI Issue", description: "" });
      assert.equal(saved.goals.length, 1);
      assert.equal(saved.goals[0].identifier, "G-1");

      // Wait for coalesced WS snapshot broadcast to land
      await new Promise((r) => setTimeout(r, 320));
      const latest = fleetStore.read()[0]?.snapshot;
      assert.ok(latest);
      assert.equal(latest.goals.length, 1);
      assert.equal(latest.goals[0].title, "Direct Hub UI Issue");
      assert.ok(snapshots.length >= 1);
    } finally {
      disconnect();
      // Local host becomes visible again after disconnecting Hub mode
      assert.ok(fleetStore.read().some((h) => h.hostId === "srv_local"));
      localReg.dispose();
      await hub.close();
    }
  });

  it("blocks remote control commands by default on HubDaemonAgent and allows them when opted in", async () => {
    const store = new SqliteIssueStore(":memory:");
    const hub = await createIssueHubServer({
      store,
      password: "e2e-password",
      pollIntervalMs: 60_000,
    });
    const { port } = await hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${port}`;

    const calls: string[] = [];
    const makeMockFleet = (serverId: string, label: string): FleetBridge =>
      ({
        getSelfHost: () => ({ serverId, label }),
        refreshHostDirectory: async () => [],
        syncAllHosts: async () => ({
          selfHost: { serverId, label },
          hosts: [],
          discovered: [],
          liveSessions: {},
        }),
        approvePermission: async () => {
          calls.push(`${serverId}:approvePermission`);
          return true;
        },
        sendPrompt: async () => {
          calls.push(`${serverId}:sendPrompt`);
        },
        dispatchSession: async () => {
          calls.push(`${serverId}:dispatchSession`);
          return {
            serverId,
            hostLabel: label,
            agentId: "agent-new",
            workspaceId: null,
            workspaceName: null,
            title: "t",
            provider: "codex",
          };
        },
        setAgentGoalMetadata: async () => {
          calls.push(`${serverId}:setAgentGoalMetadata`);
        },
      }) as unknown as FleetBridge;

    const lockedAgent = new HubDaemonAgent({
      config: { hubUrl, password: "e2e-password" },
      fleet: makeMockFleet("srv_locked", "Locked Mac"),
      getPaseo: () => null,
      syncIntervalMs: 60_000,
    });
    const unlockedAgent = new HubDaemonAgent({
      config: { hubUrl, password: "e2e-password" },
      fleet: makeMockFleet("srv_unlocked", "Unlocked Mac"),
      getPaseo: () => null,
      syncIntervalMs: 60_000,
      allowRemoteControl: true,
    });

    lockedAgent.start();
    unlockedAgent.start();

    try {
      // Wait for both daemons to authenticate
      const deadline = Date.now() + 3000;
      while ((!lockedAgent.isConnected() || !unlockedAgent.isConnected()) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(lockedAgent.isConnected(), true);
      assert.equal(unlockedAgent.isConnected(), true);

      // Default (allowRemoteControl=false): high-privilege commands are rejected
      await assert.rejects(
        () => hub.registry.approvePermission("srv_locked", "agent-1", "req-1"),
        /未开启 Issue Hub 远程控制/,
      );
      await assert.rejects(
        () => hub.registry.sendPrompt("srv_locked", "agent-1", "hello"),
        /未开启 Issue Hub 远程控制/,
      );
      await assert.rejects(
        () =>
          hub.registry.dispatchSession({
            serverId: "srv_locked",
            title: "t",
            prompt: "p",
            goalId: "goal-1",
          }),
        /未开启 Issue Hub 远程控制/,
      );
      assert.deepEqual(
        calls.filter((c) => c.startsWith("srv_locked:")),
        [],
      );

      // Safe metadata sync command still works even when remote control is off
      await hub.registry.setAgentGoalMetadata("srv_locked", "agent-1", "goal-1", "G-1");
      assert.ok(calls.includes("srv_locked:setAgentGoalMetadata"));

      // Opted-in (allowRemoteControl=true): control commands succeed
      const approved = await hub.registry.approvePermission("srv_unlocked", "agent-1", "req-1");
      assert.equal(approved, true);
      await hub.registry.sendPrompt("srv_unlocked", "agent-1", "hello");
      const dispatched = await hub.registry.dispatchSession({
        serverId: "srv_unlocked",
        title: "t",
        prompt: "p",
        goalId: "goal-1",
      });
      assert.equal(dispatched.agentId, "agent-new");
      assert.ok(calls.includes("srv_unlocked:approvePermission"));
      assert.ok(calls.includes("srv_unlocked:sendPrompt"));
      assert.ok(calls.includes("srv_unlocked:dispatchSession"));
    } finally {
      lockedAgent.stop();
      unlockedAgent.stop();
      await hub.close();
    }
  });

  it("rotates WebSocket connections periodically with jitter and reconnects seamlessly", async () => {
    assert.equal(DEFAULT_WS_MAX_LIFETIME_MS, 5 * 60 * 60 * 1000);
    for (let i = 0; i < 20; i += 1) {
      const delay = computeWsRotateDelayMs(10_000, 0.1);
      assert.ok(delay >= 9_000 && delay <= 11_000, `expected jittered delay in [9000, 11000], got ${delay}`);
    }

    const store = new SqliteIssueStore(":memory:");
    const hub = await createIssueHubServer({
      store,
      password: "e2e-password",
      pollIntervalMs: 60_000,
    });
    const { port } = await hub.listen(0, "127.0.0.1");
    const hubUrl = `http://127.0.0.1:${port}`;

    let upgrades = 0;
    hub.httpServer.on("upgrade", () => {
      upgrades += 1;
    });

    const fleet = {
      getSelfHost: () => ({ serverId: "srv_rot", label: "Rotate Mac" }),
      refreshHostDirectory: async () => [],
      syncAllHosts: async () => ({
        selfHost: { serverId: "srv_rot", label: "Rotate Mac" },
        hosts: [],
        discovered: [],
        liveSessions: {},
      }),
    } as unknown as FleetBridge;

    const agent = new HubDaemonAgent({
      config: { hubUrl, password: "e2e-password" },
      fleet,
      getPaseo: () => null,
      syncIntervalMs: 60_000,
      maxConnectionLifetimeMs: 80,
    });
    agent.start();

    try {
      const deadline = Date.now() + 3000;
      while (upgrades < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.ok(upgrades >= 2, `expected at least 2 WS connections after rotation, got ${upgrades}`);
      // Wait for the rotated connection to finish auth
      const authDeadline = Date.now() + 2000;
      while (!agent.isConnected() && Date.now() < authDeadline) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(agent.isConnected(), true);
    } finally {
      agent.stop();
      await hub.close();
    }
  });
});
