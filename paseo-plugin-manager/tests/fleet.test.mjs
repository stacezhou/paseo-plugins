import test from "node:test";
import assert from "node:assert/strict";
import { runFleet } from "../server/fleet.mjs";

const host = serverId => ({
  serverId, enabled: true, status: "online", targetDescription: "tcp://" + serverId + ":6767",
});
const options = { self: host("A"), targets: {}, id: "fixture" };

test("only checks the requested plugin on unique online destinations", async () => {
  const rows = [];
  const hosts = [host("A"), host("B"), host("B"), { ...host("C"), status: "offline" }];
  const calls = [];
  await runFleet({ ...options, hosts, check: true, report: (_, status) => rows.push(status) },
    async args => {
      calls.push(args);
      if (args[0] === "daemon") return host("B");
      if (args[1] === "ls") return [{ id: "fixture" }];
      return [{ id: "fixture", outcome: "update" }];
    });
  assert.equal(calls.length, 3);
  assert.deepEqual(calls[2], ["plugin", "update", "fixture", "--check", "--host", "tcp://B:6767"]);
  assert.deepEqual(rows.sort(), ["skipped", "skipped", "skipped", "update available"]);
});

test("wrong identity and missing plugins never receive an update, other nodes still succeed", async () => {
  const rows = {};
  const updates = [];
  await runFleet({ ...options, hosts: ["B", "C", "D"].map(host), check: false,
    report: (target, status) => { rows[target.serverId] = status; },
  }, async args => {
    const id = args.at(-1).split("/")[2].split(":")[0];
    if (args[0] === "daemon") return host(id === "B" ? "A" : id);
    if (args[1] === "ls") return id === "C" ? [] : [{ id: "fixture" }];
    updates.push(args);
    return [{ id: "fixture", outcome: "updated" }];
  });
  assert.deepEqual(updates, [["plugin", "update", "fixture", "--yes", "--host", "tcp://D:6767"]]);
  assert.deepEqual(rows, { B: "failed", C: "skipped (not installed)", D: "updated" });
});

for (const transport of ["ssh", "relay"]) {
  test(transport + " routes by server ID through A without dialing the display address", async () => {
    const destination = { ...host("B"), targetDescription: transport + "://redacted" };
    const statuses = [];
    const applied = [];
    let closed = 0;
    const open = async (origin, serverId) => {
      assert.equal(origin.serverId, "A");
      assert.equal(serverId, "B");
      return {
        connect: async () => {},
        getLastServerInfoMessage: () => host("B"),
        listPlugins: async () => [{ id: "fixture" }],
        previewPluginUpdates: async ({ pluginId }) => [
          { id: "other", outcome: "update", proposal: "wrong" },
          { id: pluginId, outcome: "update", proposal: "requested" },
        ],
        applyPluginUpdates: async proposals => {
          applied.push(...proposals);
          return [{ id: "fixture", outcome: "updated" }];
        },
        close: async () => { closed++; },
      };
    };
    for (const check of [true, false]) {
      await runFleet({ ...options, hosts: [destination], check,
        report: (_, status) => statuses.push(status),
      }, async () => assert.fail("unexpected CLI call"), open);
    }
    assert.deepEqual(statuses, ["update available", "updated"]);
    assert.deepEqual(applied, ["requested"]);
    assert.equal(closed, 2);
  });
}

test("routed identity mismatch closes the channel before listing or changing plugins", async () => {
  const rows = [];
  let closed = false;
  await runFleet({ ...options, hosts: [{ ...host("B"), targetDescription: "relay://example/B" }],
    check: false, report: (_, status, detail) => rows.push([status, detail]),
  }, undefined, async () => ({
    connect: async () => {},
    getLastServerInfoMessage: () => host("C"),
    close: async () => { closed = true; },
  }));
  assert.deepEqual(rows, [["failed", "Remote serverId mismatch"]]);
  assert.ok(closed);
});
