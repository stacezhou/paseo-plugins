import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as contracts from "../shared/resources.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
const snapshot = (marker: string) => contracts.resourceSnapshotSchema.parse({
  resources: [], probes: {}, leases: [], queueOrder: {}, samples: [], proposals: [], speculativeBranches: [], updatedAt: marker,
});

function loadStore(sharedGlobal?: Record<symbol, unknown>) {
  const exports: Record<string, any> = {};
  const source = ts.transpileModule(readFileSync(new URL("./resource-store.ts", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  runInNewContext(source, {
    ...(sharedGlobal ? { globalThis: sharedGlobal } : {}),
    exports,
    require(id: string) {
      if (id === "react") return {
        useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
        createContext: (value: unknown) => ({ value, Provider: "Provider" }),
        createElement: (type: unknown, props: unknown, children: unknown) => ({ type, props, children }),
        useContext: (context: { value: unknown }) => context.value,
        useMemo: (create: () => unknown) => create(),
      };
      if (id === "../shared/resources") return contracts;
      throw new Error(`Unexpected import ${id}`);
    },
  });
  return exports;
}

function client(id: string) {
  const initial = deferred<contracts.ResourceSnapshot>();
  const directory = deferred<{ self: { serverId: string; label: string } }>();
  let onEvent!: (snap: contracts.ResourceSnapshot) => void;
  let onClosed!: (value: { error?: Error }) => void;
  let first = true;
  let stopped = false;
  const pending: Array<ReturnType<typeof deferred<contracts.ResourceSnapshot>>> = [];
  const calls: Array<{ name: string; input: unknown }> = [];
  const value = {
    paseo: { hosts: { list: () => directory.promise } },
    rpc(contract: { name: string }, input: unknown) {
      calls.push({ name: contract.name, input });
      if (first) { first = false; return initial.promise; }
      return pending.shift()?.promise ?? Promise.resolve(snapshot(`${id}-action`));
    },
    subscribe(_contract: unknown, _input: unknown, next: typeof onEvent, options: { onClosed: typeof onClosed }) {
      onEvent = next;
      onClosed = options.onClosed;
      const unsubscribe = () => { stopped = true; };
      return Object.assign(unsubscribe, { ready: Promise.resolve() });
    },
  };
  return {
    value, initial, directory, calls,
    emit: (marker: string) => onEvent(snapshot(marker)),
    close: () => onClosed({}),
    stopped: () => stopped,
    pending() { const request = deferred<contracts.ResourceSnapshot>(); pending.push(request); return request; },
  };
}

describe("resource host connection isolation", () => {
  it("keeps snapshots and actions on their explicit host even when subscriptions interleave", async () => {
    const store = loadStore(); const a = client("A"); const b = client("B");
    store.connectResourceTracker(a.value, "A"); store.connectResourceTracker(b.value, "B");
    a.emit("A-live"); b.emit("B-live"); a.emit("A-newer");
    assert.equal(store.useResourceStore("A").snapshot.updatedAt, "A-newer");
    assert.equal(store.useResourceStore("B").snapshot.updatedAt, "B-live");
    await store.refreshResourcesAction("A");
    assert.equal(a.calls.at(-1)?.name, contracts.refreshResources.name);
    assert.equal(b.calls.length, 1);
    assert.equal(store.useResourceStore("B").snapshot.updatedAt, "B-live");
  });

  it("disconnecting or clearing one host preserves another host's actions and snapshot", async () => {
    const store = loadStore(); const a = client("A"); const b = client("B");
    const disconnectA = store.connectResourceTracker(a.value, "A");
    store.connectResourceTracker(b.value, "B"); a.emit("A"); b.emit("B");
    disconnectA(); a.emit("disposed-A");
    assert.equal(store.useResourceStore("A").connected, false);
    assert.equal(store.useResourceStore("B").snapshot.updatedAt, "B");
    await store.refreshResourcesAction("B");
    store.clearResourceStore("A");
    await store.refreshResourcesAction("B");
    assert.equal(store.useResourceStore("B").connected, true);
    assert.equal(a.stopped(), true);
  });

  it("ignores a disposed generation's pending action and late cleanup on a replacement connection", async () => {
    const store = loadStore(); const old = client("old"); const next = client("next");
    const disconnectOld = store.connectResourceTracker(old.value, "A"); old.emit("old");
    const pending = old.pending(); const action = store.refreshResourcesAction("A");
    store.connectResourceTracker(next.value, "A"); next.emit("replacement");
    disconnectOld(); pending.resolve(snapshot("late-old")); await action;
    assert.equal(store.useResourceStore("A").snapshot.updatedAt, "replacement");
    old.emit("old-subscription");
    await store.refreshResourcesAction("A");
    assert.equal(next.calls.at(-1)?.name, contracts.refreshResources.name);
    assert.equal(store.useResourceStore("A").snapshot.updatedAt, "next-action");
  });

  it("does not let an action response replace a newer subscription or newer action", async () => {
    const store = loadStore(); const a = client("A");
    store.connectResourceTracker(a.value, "A"); a.emit("initial");
    const first = a.pending(); const firstAction = store.refreshResourcesAction("A");
    a.emit("new-subscription"); first.resolve(snapshot("old-action")); await firstAction;
    assert.equal(store.useResourceStore("A").snapshot.updatedAt, "new-subscription");
    const older = a.pending(); const olderAction = store.refreshResourcesAction("A");
    const newer = a.pending(); const newerAction = store.refreshResourcesAction("A");
    newer.resolve(snapshot("new-action")); await newerAction;
    older.resolve(snapshot("older-action")); await olderAction;
    assert.equal(store.useResourceStore("A").snapshot.updatedAt, "new-action");
  });

  it("ignores stale initial success and errors after a subscription snapshot", async () => {
    const store = loadStore(); const a = client("A"); const b = client("B");
    store.connectResourceTracker(a.value, "A"); store.connectResourceTracker(b.value, "B");
    a.emit("A-live"); b.emit("B-live");
    a.initial.resolve(snapshot("A-stale")); b.initial.reject(new Error("stale startup error"));
    await flush();
    assert.equal(store.useResourceStore("A").snapshot.updatedAt, "A-live");
    assert.equal(store.useResourceStore("B").error, null);
  });

  it("buffers unidentified hosts and refuses ambiguous implicit actions", async () => {
    const store = loadStore(); const a = client("A"); const b = client("B");
    store.connectResourceTracker(a.value); store.connectResourceTracker(b.value);
    a.emit("A-live"); b.emit("B-live");
    assert.equal(store.useResourceStore("A").snapshot, null);
    await assert.rejects(store.refreshResourcesAction("A"), /未连接|连接中/);
    b.directory.resolve({ self: { serverId: "B", label: "Host B" } }); await flush();
    assert.equal(store.useResourceStore("A").snapshot, null);
    assert.equal(store.useResourceStore("B").snapshot.updatedAt, "B-live");
    a.directory.resolve({ self: { serverId: "A", label: "Host A" } }); await flush();
    await assert.rejects(store.refreshResourcesAction(), /主机|Host/);
    assert.equal(store.useResourceStore("A").snapshot.updatedAt, "A-live");
  });

  it("shares the host registry across separately evaluated installation bundles", async () => {
    const sharedGlobal = {};
    const firstBundle = loadStore(sharedGlobal); const secondBundle = loadStore(sharedGlobal);
    const a = client("A"); const b = client("B");
    firstBundle.connectResourceTracker(a.value, "A"); secondBundle.connectResourceTracker(b.value, "B");
    a.emit("A-live"); b.emit("B-live");
    assert.equal(firstBundle.useResourceStore("B").snapshot.updatedAt, "B-live");
    assert.equal(secondBundle.useResourceStore("A").snapshot.updatedAt, "A-live");
    await firstBundle.refreshResourcesAction("B");
    assert.equal(b.calls.at(-1)?.name, contracts.refreshResources.name);
    secondBundle.clearResourceStore("B");
    assert.equal(firstBundle.useResourceStore("A").connected, true);
    await secondBundle.refreshResourcesAction("A");
    assert.equal(a.calls.at(-1)?.name, contracts.refreshResources.name);
  });

  it("creates host-bound actions while disconnected and resolves their connection only on invocation", async () => {
    const store = loadStore(); const a = client("A"); const b = client("B");
    const boundA = store.useResourceActions("A");
    await assert.rejects(boundA.refreshResourcesAction(), /尚未连接/);
    store.connectResourceTracker(a.value, "A"); store.connectResourceTracker(b.value, "B");
    a.emit("A-live"); b.emit("B-live");
    await boundA.refreshResourcesAction();
    assert.equal(a.calls.at(-1)?.name, contracts.refreshResources.name);
    assert.equal(b.calls.length, 1);
    assert.equal(store.useResourceStore("B").snapshot.updatedAt, "B-live");
  });

  it("does not report a late failed action on a replacement connection", async () => {
    const store = loadStore(); const old = client("old"); const next = client("next");
    store.connectResourceTracker(old.value, "A"); old.emit("old");
    const pending = old.pending(); const action = store.refreshResourcesAction("A");
    store.connectResourceTracker(next.value, "A"); next.emit("replacement");
    pending.reject(new Error("old request failed")); await assert.rejects(action, /old request failed/);
    assert.equal(store.useResourceStore("A").snapshot.updatedAt, "replacement");
    assert.equal(store.useResourceStore("A").error, null);
  });

  it("marks a normally closed subscription disconnected instead of leaving a healthy status", () => {
    const store = loadStore(); const a = client("A");
    store.connectResourceTracker(a.value, "A"); a.emit("live"); a.close();
    assert.equal(store.useResourceStore("A").connected, false);
    assert.match(store.useResourceStore("A").error, /断开/);
  });
});
