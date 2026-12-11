import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalSchema, trackerSnapshotSchema, type TrackerSnapshot } from "../shared/contracts.ts";
import { connectFleetTracker } from "./fleet-connection.ts";
import { FleetStore, mergeFleet } from "./fleet-store.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function hostClient(id: string) {
  const directory = deferred<{ self: { serverId: string; label: string }; hosts: [] }>();
  const initial = deferred<TrackerSnapshot>();
  const ready = deferred<void>();
  let emit!: (snapshot: TrackerSnapshot) => void;
  let released = false;
  let requests = 0;
  const client = {
    paseo: { hosts: { list: () => directory.promise } },
    rpc: () => { requests += 1; return initial.promise; },
    subscribe: (_contract: unknown, _input: unknown, onEvent: typeof emit) => {
      emit = onEvent;
      const release = () => { released = true; };
      return Object.assign(release, { ready: ready.promise, release: async () => release() });
    },
  } as unknown as Parameters<typeof connectFleetTracker>[0];
  const snapshot = (title = `${id} goal`) => trackerSnapshotSchema.parse({
    selfHostId: id, selfHostLabel: `Host ${id}`, hosts: [], liveSessions: {},
    goals: [goalSchema.parse({ id: "same-id", title, createdAt: "2026-12-07", updatedAt: "2026-12-07" })],
  });
  return { client, directory, initial, ready, snapshot, emit: (next: TrackerSnapshot) => emit(next), requests: () => requests, released: () => released };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("fleet installation startup", () => {
  it("loads all hosts even while their host-directory requests remain pending", async () => {
    const store = new FleetStore();
    const a = hostClient("A");
    const b = hostClient("B");
    const disconnectA = connectFleetTracker(a.client, store, () => {});
    const disconnectB = connectFleetTracker(b.client, store, () => {});
    assert.equal(a.requests(), 1);
    assert.equal(b.requests(), 1);
    a.initial.resolve(a.snapshot()); b.initial.resolve(b.snapshot());
    a.ready.resolve(); b.ready.resolve();
    await flush();
    assert.deepEqual(mergeFleet(store.read(), null)?.goals.map((g) => g.title), ["A goal", "B goal"]);
    assert.deepEqual(mergeFleet(store.read(), "B")?.goals.map((g) => g.title), ["B goal"]);
    assert.equal(mergeFleet(store.read(), null)?.goals.length, 2);
    disconnectA(); disconnectB();
    assert.ok(a.released() && b.released());
  });

  it("retains newer subscription data when an initial RPC arrives late and ignores events after disposal", async () => {
    const store = new FleetStore();
    const a = hostClient("A");
    const disconnect = connectFleetTracker(a.client, store, () => {});
    a.emit(a.snapshot("Live"));
    a.initial.resolve(a.snapshot("Stale")); a.ready.resolve();
    await flush();
    assert.equal(mergeFleet(store.read(), null)?.goals[0].title, "Live");
    disconnect();
    a.emit(a.snapshot("Disposed"));
    a.directory.resolve({ self: { serverId: "A", label: "Host A" }, hosts: [] });
    await flush();
    assert.equal(mergeFleet(store.read(), null)?.goals[0].title, "Live");
    assert.throws(() => store.requireHost("A"), /离线/);
  });

  it("reports subscription failures without hiding other hosts", async () => {
    const store = new FleetStore();
    const a = hostClient("A");
    const b = hostClient("B");
    const disconnectA = connectFleetTracker(a.client, store, () => {});
    const disconnectB = connectFleetTracker(b.client, store, () => {});
    a.initial.resolve(a.snapshot()); a.ready.resolve();
    b.directory.resolve({ self: { serverId: "B", label: "Host B" }, hosts: [] });
    b.initial.reject(new Error("RPC offline")); b.ready.reject(new Error("Subscription offline"));
    await flush();
    assert.equal(mergeFleet(store.read(), null)?.goals[0].title, "A goal");
    assert.match(mergeFleet(store.read(), null)?.error ?? "", /Host B.*offline/);
    disconnectA(); disconnectB();
  });
});
