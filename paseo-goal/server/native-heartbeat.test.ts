import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  collectBackgroundWork,
  collectNativeHeartbeats,
  NativeHeartbeatObserver,
  NATIVE_HEARTBEAT_METADATA_KEY,
} from "./native-heartbeat.ts";

const startedAt = "2026-12-10T10:00:00Z";
const wakeAt = "2026-12-10T10:05:00Z";
const inventory = [{ id: "heartbeat:hb", kind: "heartbeat", description: "Watch CI", startedAt }];
const marker = (run = "run-1", turnId = "turn-1", seq = 1) => ({
  turnId, seqStart: seq, timestamp: wakeAt,
  item: { type: "tool_call", name: "heartbeat", callId: `paseo-system:${run}`, status: "completed", error: null,
    detail: { type: "plain_text", text: `Schedule "Watch CI" fired (id=hb, run=${run}).\nCheck CI.` } },
});

describe("native heartbeat evidence", () => {
  it("requires native inventory and a matching native marker, not ordinary chat or tool completion", () => {
    const evidence = collectNativeHeartbeats(inventory, [marker()]);
    assert.equal(evidence[0].id, "heartbeat:hb");
    assert.equal(evidence[0].lastOutcome, "unknown");
    assert.equal(evidence[0].lastWakeAt, wakeAt);
    assert.equal(collectNativeHeartbeats([], [marker()]).length, 0);
    assert.equal(collectNativeHeartbeats([{ ...inventory[0], kind: "shell" }], [marker()]).length, 0);
    const fake = { ...marker(), item: { ...marker().item, callId: "provider-call" } };
    assert.equal(collectNativeHeartbeats(inventory, [fake])[0].lastRunId, null);
    assert.equal(collectNativeHeartbeats(inventory, [{ item: { type: "user_message", text: marker().item.detail.text } }])[0].lastRunId, null);
  });

  it("matches completed, failed and canceled outcomes to the exact latest heartbeat turn", () => {
    for (const kind of ["completed", "failed", "canceled"] as const) {
      assert.equal(collectNativeHeartbeats(inventory, [marker()], { turnOutcome: { turnId: "turn-1", kind } })[0].lastOutcome, kind);
      assert.equal(collectNativeHeartbeats(inventory, [marker()], { turnOutcome: { turnId: "another", kind } })[0].lastOutcome, "unknown");
    }
    assert.equal(collectNativeHeartbeats(inventory, [marker()], { activeTurnId: "turn-1" })[0].lastOutcome, "running");
  });

  it("rehydrates plugin outcomes only when inventory and latest run and turn still match", () => {
    const completed = collectNativeHeartbeats(inventory, [marker()], { turnOutcome: { turnId: "turn-1", kind: "completed" } });
    const metadata = { [NATIVE_HEARTBEAT_METADATA_KEY]: { version: 1, results: completed } };
    assert.equal(collectNativeHeartbeats(inventory, [marker()], { metadata })[0].lastOutcome, "completed");
    assert.equal(collectNativeHeartbeats(inventory, [marker(), marker("run-2", "turn-2", 2)], { metadata })[0].lastOutcome, "unknown");
    assert.equal(collectNativeHeartbeats(inventory, [], { metadata })[0].lastOutcome, "unknown");
    assert.equal(collectNativeHeartbeats(inventory, [{ ...marker(), item: { type: "error", message: "failed" } }], { metadata })[0].lastOutcome, "unknown");
  });

  it("polls inventory, caches unchanged timelines, and drops evidence immediately on removal or read failure", async () => {
    let items = inventory;
    let entries = [marker()];
    let reads = 0;
    let failed = false;
    const handle = { backgroundWork: { list: async () => items }, timeline: { refetch: async () => {
      reads++;
      if (failed) throw new Error("offline");
      return { entries };
    } } };
    const observer = new NativeHeartbeatObserver();
    const first = await observer.observe("host:agent", handle, { lastActivityAt: wakeAt, turnOutcome: { turnId: "turn-1", kind: "completed" } });
    assert.equal(first[0].lastOutcome, "completed");
    assert.equal((await observer.observe("host:agent", handle, { lastActivityAt: wakeAt }))[0].lastOutcome, "completed");
    assert.equal(reads, 1);
    entries = [marker(), marker("run-2", "turn-2", 2)];
    assert.equal((await observer.observe("host:agent", handle, { lastActivityAt: "later" }))[0].lastOutcome, "unknown");
    failed = true;
    assert.deepEqual(await observer.observe("host:agent", handle, { lastActivityAt: "failed" }), []);
    failed = false;
    entries = [marker()];
    assert.equal((await observer.observe("host:agent", handle, { lastActivityAt: wakeAt }))[0].lastOutcome, "unknown");
    items = [];
    assert.deepEqual(await observer.observe("host:agent", handle, { lastActivityAt: wakeAt }), []);
  });

  it("reads at most three bounded whole-turn pages and follows older cursors", async () => {
    const calls: unknown[] = [];
    const handle = { backgroundWork: { list: async () => inventory }, timeline: { refetch: async (options: unknown) => {
      calls.push(options);
      return { entries: [], hasOlder: true, startCursor: { epoch: "epoch", seq: 100 - calls.length } };
    } } };
    assert.equal((await new NativeHeartbeatObserver().observe("host:agent", handle))[0].lastOutcome, "unknown");
    assert.equal(calls.length, 3);
    assert.deepEqual(calls[0], { direction: "tail", limit: 100, wholeTurns: true });
    assert.deepEqual(calls[1], { direction: "before", limit: 100, wholeTurns: true, cursor: { epoch: "epoch", seq: 99 } });
  });

  it("serializes overlapping scans and turn results without losing the newer confirmed outcome", async () => {
    let releaseScan!: () => void;
    let markScanStarted!: () => void;
    const scanStarted = new Promise<void>((resolve) => { markScanStarted = resolve; });
    const scanBlocked = new Promise<void>((resolve) => { releaseScan = resolve; });
    let reads = 0;
    const handle = { backgroundWork: { list: async () => inventory }, timeline: { refetch: async () => {
      reads++;
      if (reads === 1) { markScanStarted(); await scanBlocked; }
      return { entries: [marker()] };
    } } };
    const observer = new NativeHeartbeatObserver();
    const olderScan = observer.observe("host:agent", handle, { lastActivityAt: "old" });
    await scanStarted;
    const completedTurn = observer.observe("host:agent", handle, {
      lastActivityAt: "new", turnOutcome: { turnId: "turn-1", kind: "completed" },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(reads, 1, "the hook read must wait for the earlier scan");
    observer.retain(new Set());
    releaseScan();
    await olderScan;
    assert.equal((await completedTurn)[0].lastOutcome, "completed");
    assert.equal((await observer.observe("host:agent", handle, { lastActivityAt: "new" }))[0].lastOutcome, "completed");
    assert.equal(reads, 2, "the latest successful result remains cached");
  });

  it("collects non-heartbeat background work of any kind without fetching timeline when no heartbeats exist", async () => {
    const items = [
      { id: "heartbeat:hb", kind: "heartbeat", description: "Watch CI", startedAt },
      { id: "bash-1", kind: "shell", description: "Run tests", command: "npm test", startedAt },
      { id: "watch-1", kind: "monitor", description: "PR #42", startedAt },
      { id: "bg-2", kind: "eval", description: "Custom job", startedAt },
      { id: "bad", kind: "", description: "Missing kind", startedAt },
    ];
    assert.deepEqual(collectBackgroundWork(items), [
      { id: "bash-1", kind: "shell", description: "Run tests", command: "npm test", startedAt },
      { id: "watch-1", kind: "monitor", description: "PR #42", startedAt },
      { id: "bg-2", kind: "eval", description: "Custom job", startedAt },
    ]);

    let timelineCalls = 0;
    const observer = new NativeHeartbeatObserver();
    const observed = await observer.observeAll("host:agent", {
      backgroundWork: { list: async () => items.slice(1) },
      timeline: { refetch: async () => { timelineCalls++; return { entries: [], hasOlder: false }; } },
    });
    assert.equal(timelineCalls, 0);
    assert.deepEqual(observed.nativeHeartbeats, []);
    assert.equal(observed.backgroundWork.length, 3);
  });
});
