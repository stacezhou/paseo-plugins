import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalSchema, liveSessionSchema, trackerSnapshotSchema } from "../shared/contracts.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import { FleetStore, goalKey, goalOwner, localGoalInput, mergeFleet, resolveEffectiveStorageHosts, scopeSnapshot, type TrackerHost } from "./fleet-store.ts";
import { openGoalSession } from "./session-navigation.ts";
import { createFleetGoalActions } from "./fleet-tracker.ts";

const client = () => ({ rpc: async () => { throw new Error("unexpected RPC"); } }) satisfies NonNullable<TrackerHost["client"]>;
const snapshot = (title = "Root") => trackerSnapshotSchema.parse({
  selfHostId: "local",
  selfHostLabel: "Local",
  hosts: [{ serverId: "local", label: "Local", self: true }],
  goals: [
    goalSchema.parse({ id: "root", title, createdAt: "2026-12-07", updatedAt: "2026-12-07" }),
    goalSchema.parse({ id: "child", title: "Child", parentId: "root", dependencies: ["root"], createdAt: "2026-12-07", updatedAt: "2026-12-07" }),
  ],
  liveSessions: {},
});

describe("multi-host goals", () => {
  it("defaults legacy priorities when loading snapshots and merging retained host caches", () => {
    const store = new FleetStore();
    const raw = snapshot();
    delete (raw.goals[0] as Partial<typeof raw.goals[0]>).priority;
    store.register("A", "Host A", client()).update(raw);
    assert.equal(store.read()[0].snapshot!.goals[0].priority, 0);
    // A fleet singleton can retain snapshots produced by an older client bundle.
    delete (store.read()[0].snapshot!.goals[0] as Partial<typeof raw.goals[0]>).priority;
    assert.equal(mergeFleet(store.read(), null)!.goals[0].priority, 0);
    assert.equal(raw.goals[0].priority, undefined, "normalization must not mutate source snapshots");
  });

  it("shows every host by default and isolates colliding goal IDs, trees and dependencies", () => {
    const store = new FleetStore();
    store.register("A", "Host A", client()).update(snapshot("A root"));
    store.register("B", "Host B", client()).update(snapshot("B root"));
    const all = mergeFleet(store.read(), null)!;
    assert.equal(all.goals.length, 4);
    assert.equal(new Set(all.goals.map((g) => g.id)).size, 4);
    assert.equal(all.goals[3].parentId, goalKey("B", "root"));
    assert.deepEqual(all.goals[3].dependencies, [goalKey("B", "root")]);
    const filtered = mergeFleet(store.read(), "B")!;
    assert.equal(filtered.goals.length, 2);
    assert.ok(filtered.goals.every((g) => goalOwner(g.id).hostId === "B"));
    assert.equal(mergeFleet(store.read(), null)?.goals.length, 4);
  });

  it("converts editing and creation relationships back to owner-local IDs", () => {
    const input = { id: goalKey("B", "child"), parentId: goalKey("B", "root"), dependencies: [goalKey("B", "root")], title: "Edit" };
    assert.deepEqual(localGoalInput(input, "B"), { id: "child", parentId: "root", dependencies: ["root"], title: "Edit" });
    assert.deepEqual(localGoalInput({ id: goalKey("B", "child"), parentId: null, dependencies: [] }, "B"), { id: "child", parentId: null, dependencies: [] });
    assert.deepEqual(localGoalInput({ title: "New", description: "", parentId: goalKey("B", "root") }, "B"), { title: "New", description: "", parentId: "root" });
    assert.throws(() => localGoalInput({ ...input, parentId: goalKey("A", "root") }, "B"), /同一主机/);
    assert.throws(() => localGoalInput({ ...input, dependencies: [goalKey("A", "root")] }, "B"), /同一主机/);
  });

  it("normalizes local session references including recovery actions on remote owners", () => {
    const raw = snapshot();
    raw.goals[0].sessions = [
      { serverId: "local", hostLabel: "B", agentId: "agent", workspaceId: null, workspaceName: null, title: "Agent", provider: "codex", role: "primary", boundAt: "2026-12-07" },
      { serverId: "local", hostLabel: "B", agentId: "sub", workspaceId: null, workspaceName: null, title: "Sub", provider: "codex", role: "subagent", parentSessionKey: "local:agent", boundAt: "2026-12-07" },
    ];
    raw.goals[0].excludedSessions = ["local:ignored-sub"];
    raw.goals[0].recovery.pendingCheck = { reason: "session_failed", sessionKey: "local:agent", sessionTitle: "Agent", summary: "Failed", at: "2026-12-07" };
    raw.goals[0].recovery.dismissedErrors = { "local:agent": "2026-12-07T01:00:00Z" };
    raw.liveSessions["local:agent"] = liveSessionSchema.parse({ key: "local:agent", serverId: "local", agentId: "agent", status: "idle", parentSessionKey: "local:parent" });
    const scoped = scopeSnapshot("B", raw);
    assert.equal(scoped.goals[0].sessions[0].serverId, "B");
    assert.equal(scoped.goals[0].sessions[1].parentSessionKey, "B:agent");
    assert.deepEqual(scoped.goals[0].excludedSessions, ["B:ignored-sub"]);
    assert.equal(scoped.goals[0].recovery.dismissedErrors["B:agent"], "2026-12-07T01:00:00Z");
    assert.equal(scoped.liveSessions["B:agent"].parentSessionKey, "B:parent");
    const radar = evaluateGoalRadar(scoped.goals, scoped.liveSessions, Date.parse("2026-12-07"));
    assert.equal(radar.get(goalKey("B", "root"))?.decision?.serverId, "B");
    assert.equal(raw.goals[0].sessions[0].serverId, "local", "source snapshot stays local");
  });

  it("keeps KR IDs local to their goal and preserves exact deadlines when editing a remote host", async () => {
    const store = new FleetStore();
    const raw = snapshot();
    raw.goals[0].keyResults = [{ id: "latency", title: "P95 <= 200ms", kind: "metric", currentValue: 300, targetValue: 200, comparison: "lte", unit: "ms", completed: false, completedAt: null, dueAt: "2026-12-08T14:00:00+08:00" }];
    let sent: unknown;
    const remote = { rpc: (async (_contract: unknown, input: unknown) => { sent = input; return raw; }) as NonNullable<TrackerHost["client"]>["rpc"] };
    store.register("B", "Remote", remote).update(raw);
    const goal = store.read()[0].snapshot!.goals[0];
    assert.equal(goal.keyResults[0].id, "latency");
    const patch = { id: goal.id, keyResults: [{ ...goal.keyResults[0], currentValue: 200 }], dueAt: "2026-12-09T10:00:00Z" };
    await createFleetGoalActions(store, "A", null).patchGoal(patch);
    assert.deepEqual(sent, { ...patch, id: "root" });
    assert.equal(raw.goals[0].keyResults[0].currentValue, 300, "scoping/editing does not mutate the source snapshot");
  });

  it("keeps mutation results after errors, retires old registrations, and rejects offline writes", () => {
    const store = new FleetStore();
    const firstClient = client();
    const first = store.register("B", "Host B", firstClient);
    first.update(snapshot("Old"));
    store.apply("B", firstClient, snapshot("Edited"));
    first.fail(new Error("Transient"));
    assert.equal(store.read()[0].snapshot?.goals[0].title, "Edited");
    first.dispose();
    assert.equal(store.read()[0].snapshot?.goals[0].title, "Edited");
    assert.throws(() => store.requireHost("B"), /离线/);
    const nextClient = client();
    const replacement = store.register("B", "Host B", nextClient);
    replacement.update(snapshot("Reconnected"));
    first.update(snapshot("Stale subscription"));
    first.dispose();
    store.apply("B", firstClient, snapshot("Stale RPC"));
    assert.equal(store.requireHost("B").client, nextClient);
    assert.equal(store.read()[0].snapshot?.goals[0].title, "Reconnected");
  });

  it("retains other hosts when one host fails and marks disconnected telemetry offline", () => {
    const store = new FleetStore();
    store.register("A", "Host A", client()).update(snapshot());
    const b = store.register("B", "Host B", client());
    const raw = snapshot();
    raw.liveSessions["local:agent"] = liveSessionSchema.parse({ key: "local:agent", serverId: "local", agentId: "agent", status: "running" });
    b.update(raw);
    b.dispose();
    const all = mergeFleet(store.read(), null)!;
    assert.equal(all.goals.length, 4);
    assert.equal(all.liveSessions["B:agent"].hostOnline, false);
    assert.match(all.error!, /Host B.*离线/);
    assert.equal(mergeFleet(store.read(), "A")?.error, null);
  });

  it("does not change row ordering when a host publishes a new snapshot", () => {
    const store = new FleetStore();
    const a = store.register("A", "A", client());
    store.register("B", "B", client()).update(snapshot());
    a.update(snapshot());
    assert.deepEqual(store.read().map((h) => h.hostId), ["A", "B"]);
  });

  it("routes all goal actions to their owner and sends only local IDs over RPC", async () => {
    const store = new FleetStore();
    const calls: Array<{ hostId: string; method: string; input: unknown }> = [];
    for (const hostId of ["A", "B"]) {
      const hostClient = {
        rpc: (async (contract: { name: string }, input: unknown) => {
          calls.push({ hostId, method: contract.name, input });
          if (contract.name === "goal.timeline.list") {
            return {
              total: 1,
              entries: [
                {
                  id: "cmt-1",
                  goalId: "child",
                  kind: "comment",
                  createdAt: "2026-12-07T00:00:00Z",
                  updatedAt: null,
                  author: { kind: "agent", label: "Codex", serverId: "local", agentId: "ag-1" },
                  body: "hello",
                },
              ],
            };
          }
          if (contract.name === "goal.comment.add") {
            return {
              snapshot: snapshot(),
              entry: {
                id: "cmt-2",
                goalId: "child",
                kind: "comment",
                createdAt: "2026-12-07T00:01:00Z",
                updatedAt: null,
                author: { kind: "human", label: "我" },
                body: "looks good",
              },
            };
          }
          return snapshot();
        }) as NonNullable<TrackerHost["client"]>["rpc"],
      };
      store.register(hostId, hostId, hostClient).update(snapshot());
    }
    const actions = createFleetGoalActions(store, "A", null);
    const key = goalKey("B", "child");
    await actions.saveGoal({ title: "New root", description: "", labels: ["紧急"] });
    await createFleetGoalActions(store, "A", "B").saveGoal({ title: "Filtered root", description: "" });
    await actions.saveGoal({ title: "Subgoal", description: "", parentId: key });
    await actions.patchGoal({ id: key, title: "Edited", labels: ["bug", "阻塞"], dependencies: [goalKey("B", "root")] });
    await actions.archiveGoal(key, true);
    await actions.removeGoal(key, true);
    await actions.bindSession({ goalId: key, serverId: "C", agentId: "session" });
    await actions.unbindSession(key, "session", "C");
    await actions.approvePermission(key, "C", "session", "permission");
    await actions.resumeSession(key, "C", "session", "Continue");
    await actions.dispatchSession({ goalId: key, serverId: "C" });
    const timeline = await actions.listTimeline(key);
    assert.equal(timeline.entries[0].goalId, key);
    assert.equal(timeline.entries[0].kind === "comment" ? timeline.entries[0].author.serverId : "", "B");
    const added = await actions.addComment({ goalId: key, body: "looks good", nextStatus: "done" });
    assert.equal(added.entry.goalId, key);
    await actions.deleteComment(key, "cmt-2");
    assert.equal(calls[0].hostId, "A");
    assert.deepEqual(calls[0].input, { title: "New root", description: "", labels: ["紧急"] });
    assert.ok(calls.slice(1).every((call) => call.hostId === "B"));
    assert.deepEqual(calls[2].input, { title: "Subgoal", description: "", parentId: "child" });
    assert.deepEqual(calls[3].input, { id: "child", title: "Edited", labels: ["bug", "阻塞"], dependencies: ["root"] });
    assert.deepEqual(calls[8].input, { serverId: "C", agentId: "session", requestId: "permission" });
    assert.deepEqual(calls[10].input, { goalId: "child", serverId: "C" });
    assert.deepEqual(calls[11].input, { goalId: "child" });
    assert.deepEqual(calls[12].input, { goalId: "child", body: "looks good", nextStatus: "done" });
    assert.deepEqual(calls[13].input, { goalId: "child", entryId: "cmt-2" });
    assert.equal(store.read()[1].snapshot?.goals[0].id, goalKey("B", "root"));
    await actions.refreshSessions();
    assert.deepEqual(calls.slice(-2).map((call) => call.hostId), ["A", "B"]);
    await createFleetGoalActions(store, "A", "B").refreshSessions();
    assert.equal(calls.at(-1)?.hostId, "B");
  });

  it("deduplicates snapshots proxied from the same central Issue Hub across multiple daemons", () => {
    const store = new FleetStore();
    const hubSnap = trackerSnapshotSchema.parse({
      selfHostId: "issue-hub",
      selfHostLabel: "Issue Hub",
      hosts: [
        { serverId: "srv_a", label: "Host A", self: false, status: "online" },
        { serverId: "srv_b", label: "Host B", self: false, status: "online" },
      ],
      goals: [
        goalSchema.parse({ id: "g1", identifier: "G-1", title: "Shared Issue 1", createdAt: "2026-12-07", updatedAt: "2026-12-07" }),
        goalSchema.parse({ id: "g2", identifier: "G-2", title: "Shared Issue 2", createdAt: "2026-12-07", updatedAt: "2026-12-07" }),
      ],
      liveSessions: {},
      error: null,
    });
    const dummyClient = { rpc: (async () => hubSnap) as NonNullable<TrackerHost["client"]>["rpc"] };
    store.register("srv_a", "Host A", dummyClient).update(hubSnap);
    store.register("srv_b", "Host B", dummyClient).update(hubSnap);
    const isolated = store.register("srv_isolated", "Host Isolated", dummyClient);
    isolated.fail(new Error("fetch failed"));

    const merged = mergeFleet(store.read(), null);
    assert.ok(merged);
    assert.equal(merged.goals.length, 2);
    assert.equal(merged.error, null);
    assert.deepEqual(
      merged.goals.map((g) => g.title),
      ["Shared Issue 1", "Shared Issue 2"],
    );
    assert.equal(resolveEffectiveStorageHosts(store.read()).length, 1);
  });

  it("collapses managed empty child host B under Paseo Federation Hub A so no host selector is needed", () => {
    const store = new FleetStore();
    const hubASnap = trackerSnapshotSchema.parse({
      selfHostId: "srv_a",
      selfHostLabel: "Host A",
      hosts: [
        { serverId: "srv_a", label: "Host A", self: true, status: "online" },
        { serverId: "srv_b", label: "Host B", self: false, status: "online" },
      ],
      goals: [
        goalSchema.parse({ id: "g1", identifier: "G-1", title: "Federated Issue", createdAt: "2026-12-07", updatedAt: "2026-12-07" }),
      ],
      liveSessions: {},
      error: null,
    });
    const childBSnap = trackerSnapshotSchema.parse({
      selfHostId: "srv_b",
      selfHostLabel: "Host B",
      hosts: [{ serverId: "srv_b", label: "Host B", self: true, status: "online" }],
      goals: [],
      liveSessions: {},
      error: null,
    });
    const dummyClient = { rpc: (async () => hubASnap) as NonNullable<TrackerHost["client"]>["rpc"] };
    store.register("srv_a", "Host A", dummyClient).update(hubASnap);
    store.register("srv_b", "Host B", dummyClient).update(childBSnap);

    const effective = resolveEffectiveStorageHosts(store.read());
    assert.deepEqual(effective.map((h) => h.hostId), ["srv_a"]);
    // Even when opened from Host B, creating a new goal routes to Federation Hub A automatically.
    const actionsFromB = createFleetGoalActions(store, "srv_b", null);
    assert.equal(actionsFromB.createHostId, "srv_a");
  });
});

describe("goal session navigation", () => {
  it("preserves sidebar filters while retaining the destination host", () => {
    const calls: unknown[] = [];
    const navigation = { openAgent: (input: unknown) => calls.push(input), openWorkspace: () => {} };
    openGoalSession(navigation, "remote-B", "agent");
    openGoalSession(navigation, "local", "local-agent");
    openGoalSession(undefined, "remote-B", "agent");
    assert.deepEqual(calls, [
      { agentId: "agent", serverId: "remote-B" },
      { agentId: "local-agent", serverId: undefined },
    ]);
  });
});
