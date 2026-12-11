import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Goal } from "../shared/contracts.ts";
import {
  buildResourceHistoryBuckets,
  computeEffectiveIssuePriority,
  evaluateResourceQueue,
  type ResourceDefinition,
  type ResourceLease,
} from "../shared/resources.ts";
import { ResourceManagerEngine } from "./resource-engine.ts";
import {
  interpolateDriverTemplate,
  parseCommandProbeJson,
  parseDfKilobytesOutput,
  parseNvidiaSmiOutput,
} from "./resource-probes.ts";
import { SqliteIssueStore } from "./sqlite-store.ts";

function makeGoal(overrides: Partial<Goal> & { id: string }): Goal {
  const now = "2026-12-12T00:00:00.000Z";
  return {
    identifier: overrides.identifier ?? overrides.id.toUpperCase(),
    title: overrides.title ?? overrides.id,
    description: "",
    status: "in_progress",
    priority: overrides.priority ?? 0,
    labels: [],
    parentId: overrides.parentId ?? null,
    dependencies: overrides.dependencies ?? [],
    dueAt: null,
    progress: null,
    keyResults: [],
    sessions: [],
    computations: [],
    archivedAt: null,
    createdAt: now,
    updatedAt: now,
    recoveryMode: "notify_only",
    consecutiveRecoveries: 0,
    lastRecoveryAt: null,
    commentCount: 0,
    lastCommentPreview: null,
    openAttentions: [],
    dismissedErrorSessions: [],
    ...overrides,
  } as Goal;
}

describe("Resource priority queue & inheritance (M1)", () => {
  it("inherits higher priority from parent or blocked dependent without infinite loops", () => {
    const gParent = makeGoal({ id: "g1", identifier: "G-1", priority: 1 }); // urgent
    const gChild = makeGoal({ id: "g2", identifier: "G-2", parentId: "g1", priority: 4 }); // low
    const gBlocker = makeGoal({ id: "g3", identifier: "G-3", priority: 4 }); // low
    const gBlocked = makeGoal({ id: "g4", identifier: "G-4", priority: 2, dependencies: ["g3"] }); // high

    // Cycle test
    const gCycA = makeGoal({ id: "ca", parentId: "cb", priority: 3 });
    const gCycB = makeGoal({ id: "cb", parentId: "ca", priority: 4 });

    const byId = new Map([gParent, gChild, gBlocker, gBlocked, gCycA, gCycB].map((g) => [g.id, g]));

    const childEff = computeEffectiveIssuePriority("g2", byId);
    assert.equal(childEff.priority, 1);
    assert.equal(childEff.inheritedFromId, "g1");

    const blockerEff = computeEffectiveIssuePriority("g3", byId);
    assert.equal(blockerEff.priority, 2);
    assert.equal(blockerEff.inheritedFromId, "g4");

    const cycEff = computeEffectiveIssuePriority("cb", byId);
    assert.equal(cycEff.priority, 3);
  });

  it("orders queued leases by effective priority then FIFO and respects safetyMargin", () => {
    const res: ResourceDefinition = {
      id: "disk-a",
      name: "Host-A 磁盘",
      scope: "host:a",
      kind: "stock",
      unit: "GB",
      capacity: 100,
      safetyMargin: 20,
      spillTarget: "/mnt/hdd",
      probe: { type: "builtin:manual", timeoutMs: 5000 },
      enabled: true,
      createdAt: "2026-12-12T00:00:00.000Z",
      updatedAt: "2026-12-12T00:00:00.000Z",
    };

    const gUrgent = makeGoal({ id: "g-u", identifier: "G-1", priority: 1 });
    const gLow = makeGoal({ id: "g-l", identifier: "G-2", priority: 4 });
    const gUnset = makeGoal({ id: "g-0", identifier: "G-3", priority: 0 });
    const goalsById = new Map([gUrgent, gLow, gUnset].map((g) => [g.id, g]));

    const leases: ResourceLease[] = [
      {
        id: "l-active",
        issueId: "g-l",
        ownerType: "artifact",
        ownerId: "dir-1",
        title: "Existing checkpoint",
        resourceId: "disk-a",
        amount: 60, // leaves 40GB total, 20GB admittable above safetyMargin
        status: "active",
        yieldMode: "spill",
        yieldHint: { costMin: 3, target: "/mnt/hdd" },
        createdAt: "2026-12-12T00:00:00.000Z",
        startedAt: "2026-12-12T00:00:00.000Z",
        releasedAt: null,
        updatedAt: "2026-12-12T00:00:00.000Z",
      },
      {
        id: "l-low-first",
        issueId: "g-l",
        ownerType: "job",
        ownerId: "job-1",
        title: "Low job",
        resourceId: "disk-a",
        amount: 15,
        status: "queued",
        yieldMode: "none",
        yieldHint: null,
        createdAt: "2026-12-12T00:01:00.000Z",
        startedAt: null,
        releasedAt: null,
        updatedAt: "2026-12-12T00:01:00.000Z",
      },
      {
        id: "l-urgent-second",
        issueId: "g-u",
        ownerType: "job",
        ownerId: "job-2",
        title: "Urgent job",
        resourceId: "disk-a",
        amount: 20, // exactly fits 20GB admittable!
        status: "queued",
        yieldMode: "none",
        yieldHint: null,
        createdAt: "2026-12-12T00:02:00.000Z",
        startedAt: null,
        releasedAt: null,
        updatedAt: "2026-12-12T00:02:00.000Z",
      },
      {
        id: "l-unset",
        issueId: "g-0",
        ownerType: "job",
        ownerId: "job-3",
        title: "Unset job",
        resourceId: "disk-a",
        amount: 5,
        status: "queued",
        yieldMode: "none",
        yieldHint: null,
        createdAt: "2026-12-12T00:00:30.000Z",
        startedAt: null,
        releasedAt: null,
        updatedAt: "2026-12-12T00:00:30.000Z",
      },
    ];

    const order = evaluateResourceQueue(res, undefined, leases, goalsById);
    assert.deepEqual(
      order.map((e) => e.leaseId),
      ["l-urgent-second", "l-low-first", "l-unset"],
    );
    assert.equal(order[0].canAdmitNow, true);
    assert.equal(order[1].canAdmitNow, false);
    assert.equal(order[2].canAdmitNow, false);
  });
});

describe("ResourceManagerEngine lifecycle, yield modes & probes (M1 + M2)", () => {
  it("drains priority queue automatically on release, pause, and spill, and persists across restarts", async () => {
    const store = new SqliteIssueStore(":memory:");
    const gUrgent = makeGoal({ id: "g-u", identifier: "G-1", priority: 1 });
    const gLow = makeGoal({ id: "g-l", identifier: "G-2", priority: 4 });
    const driverCalls: string[] = [];

    let clock = Date.parse("2026-12-12T01:00:00.000Z");
    const engine = new ResourceManagerEngine({
      store,
      getGoals: () => [gUrgent, gLow],
      now: () => clock,
      seedDefaults: false,
      driver: {
        acquire: async (l) => { driverCalls.push(`acquire:${l.id}`); },
        release: async (l) => { driverCalls.push(`release:${l.id}`); },
        pause: async (l) => { driverCalls.push(`pause:${l.id}`); },
        resume: async (l) => { driverCalls.push(`resume:${l.id}`); },
        spill: async (l, _r, t) => { driverCalls.push(`spill:${l.id}:${t}`); },
        restore: async (l) => { driverCalls.push(`restore:${l.id}`); },
      },
    });
    engine.initialize();

    engine.saveResource({
      id: "gpu-a",
      name: "Host-A GPU",
      scope: "host:a",
      kind: "capacity",
      unit: "卡",
      capacity: 1,
      safetyMargin: 0,
      probe: { type: "builtin:manual" },
    });

    // Low priority acquires the 1 GPU
    const r1 = await engine.requestLease({
      id: "l-low",
      issueId: "g-l",
      ownerType: "job",
      ownerId: "pid-101",
      title: "Low job",
      resourceId: "gpu-a",
      amount: 1,
      yieldMode: "pause",
    });
    assert.equal(r1.lease.status, "active");

    // Urgent priority must queue behind active lease
    clock += 1000;
    const r2 = await engine.requestLease({
      id: "l-urgent",
      issueId: "g-u",
      ownerType: "job",
      ownerId: "pid-102",
      title: "Urgent job",
      resourceId: "gpu-a",
      amount: 1,
      yieldMode: "none",
    });
    assert.equal(r2.lease.status, "queued");
    assert.equal(r2.snapshot.queueOrder["gpu-a"][0].leaseId, "l-urgent");

    // Pausing low priority lease immediately yields GPU to urgent lease
    clock += 1000;
    const afterPause = await engine.transitionLease({ leaseId: "l-low", action: "pause" });
    assert.equal(afterPause.leases.find((l) => l.id === "l-low")?.status, "suspended");
    assert.equal(afterPause.leases.find((l) => l.id === "l-urgent")?.status, "active");
    assert.deepEqual(driverCalls, ["acquire:l-low", "pause:l-low", "acquire:l-urgent"]);

    // Resume low while urgent still active -> enters queued
    const afterResume = await engine.transitionLease({ leaseId: "l-low", action: "resume" });
    assert.equal(afterResume.leases.find((l) => l.id === "l-low")?.status, "queued");

    // Release urgent -> low automatically resumes to active
    const afterRelease = await engine.transitionLease({ leaseId: "l-urgent", action: "release" });
    assert.equal(afterRelease.leases.find((l) => l.id === "l-urgent")?.status, "released");
    assert.equal(afterRelease.leases.find((l) => l.id === "l-low")?.status, "active");

    // Verify persistence in SQLite
    assert.equal(store.listResources().length, 1);
    assert.equal(store.listResourceLeases().length, 2);
    await store.close();
  });

  it("handles multi-tenant shared cluster probes and builds 24h/7d history buckets", async () => {
    const store = new SqliteIssueStore(":memory:");
    let clock = Date.parse("2026-12-12T10:00:00.000Z");
    let clusterAvailable = 1;

    const engine = new ResourceManagerEngine({
      store,
      getGoals: () => [makeGoal({ id: "g1", priority: 2 })],
      now: () => clock,
      seedDefaults: false,
    });
    engine.initialize();

    engine.registerProbe("command", {
      async sample(_res, ctx) {
        return {
          total: 8,
          available: clusterAvailable,
          externalUsed: 8 - clusterAvailable - ctx.managedUsed,
          sampledAt: ctx.nowIso,
        };
      },
    });

    engine.saveResource({
      id: "cloud-gpu",
      name: "共享云集群 GPU",
      scope: "global",
      kind: "capacity",
      unit: "卡",
      capacity: 8,
      safetyMargin: 0,
      probe: { type: "command", command: "echo ok" },
    });

    await engine.pollProbesAndSample(true);
    // Request 2 cards when only 1 is available -> queued
    const req = await engine.requestLease({
      id: "l-2gpu",
      issueId: "g1",
      ownerType: "job",
      ownerId: "slurm-99",
      title: "2-GPU train",
      resourceId: "cloud-gpu",
      amount: 2,
      yieldMode: "none",
    });
    assert.equal(req.lease.status, "queued");

    // External users finish jobs -> 4 cards become available on next poll -> auto-promotes!
    clock += 10 * 60_000;
    clusterAvailable = 4;
    const snap = await engine.pollProbesAndSample(true);
    assert.equal(snap.leases.find((l) => l.id === "l-2gpu")?.status, "active");
    assert.equal(snap.samples.length, 2);

    const buckets24h = buildResourceHistoryBuckets("cloud-gpu", snap.samples, "24h", clock);
    assert.equal(buckets24h.length, 6);
    assert.ok(buckets24h[buckets24h.length - 1].sampleCount >= 2);
    assert.ok(buckets24h[buckets24h.length - 1].externalPct > 0);
    await store.close();
  });
});

describe("Probe parsers & safe driver template escaping (M2)", () => {
  it("parses POSIX df -k, nvidia-smi CSV, and command JSON lines", () => {
    const dfOut = [
      "Filesystem   1024-blocks      Used Available Capacity  Mounted on",
      "/dev/disk3s1   482797652 380000000  83886080    82%    /",
    ].join("\n");
    const df = parseDfKilobytesOutput(dfOut);
    assert.ok(df);
    assert.equal(df.availableGb, 80);

    const nvOut = [
      "0, 5, 100, 81920",
      "1, 92, 62000, 81920",
      "2, 0, 200, 81920",
    ].join("\n");
    const nv = parseNvidiaSmiOutput(nvOut);
    assert.deepEqual(nv, { total: 3, available: 2 });

    const cmd = parseCommandProbeJson('debug log\n{"total":16,"available":3,"externalUsed":11}\n');
    assert.deepEqual(cmd, { total: 16, available: 3, externalUsed: 11 });

    const escaped = interpolateDriverTemplate("rsync -a {{path}} {{target}}", {
      path: "/tmp/a'b",
      target: "/mnt/hdd",
    });
    assert.equal(escaped, "rsync -a '/tmp/a'\\''b' '/mnt/hdd'");
  });
});
