import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { saveGoal, type TrackerSnapshot } from "../../paseo-issue/shared/contracts.ts";
import { toHubWebSocketUrl, validateHubUrl } from "../../paseo-issue/shared/hub-protocol.ts";
import { FleetStore } from "../../paseo-issue/client/fleet-store.ts";
import { connectDirectIssueHub, ISSUE_HUB_HOST_ID, pingIssueHub } from "../../paseo-issue/client/hub-connection.ts";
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

      // Create an issue through FleetStore's Hub RPC adapter
      const hubHost = fleetStore.requireHost(ISSUE_HUB_HOST_ID);
      const saved = await hubHost.client.rpc(saveGoal, { title: "Direct Hub UI Issue" });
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
});
