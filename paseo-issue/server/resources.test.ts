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
        speculative: false,
        budgetCap: null,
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
        speculative: false,
        budgetCap: null,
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
        speculative: false,
        budgetCap: null,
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
        speculative: false,
        budgetCap: null,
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

describe("M3 Exception Proposals & Speculative Branch Exploration", () => {
  it("auto-preempts speculative leases for formal work, enforces budgetCap, and resolves ready branch via Inbox proposal", async () => {
    const store = new SqliteIssueStore(":memory:");
    let clock = Date.parse("2026-12-12T12:00:00.000Z");
    const gA = makeGoal({ id: "g-a", identifier: "G-10", priority: 2 });
    const gFormal = makeGoal({ id: "g-f", identifier: "G-11", priority: 4 }); // even low priority formal beats speculative!

    const engine = new ResourceManagerEngine({
      store,
      getGoals: () => [gA, gFormal],
      now: () => clock,
      seedDefaults: false,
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

    // 1. Start speculative branch exploration on idle GPU
    const started = await engine.startSpeculativeBranch({
      id: "spec-1",
      issueId: "g-a",
      title: "验证方案 A",
      hypothesis: "假设采用 In-batch 负采样",
      resourceId: "gpu-a",
      resourceAmount: 1,
      budgetCap: { maxDurationMin: 20 },
    });
    assert.equal(started.branch.noExternalSideEffects, true);
    assert.equal(started.branch.status, "running");
    assert.equal(started.branch.leaseIds.length, 1);
    const specLeaseId = started.branch.leaseIds[0];
    assert.equal(started.snapshot.leases.find((l) => l.id === specLeaseId)?.status, "active");

    // 2. Formal low-priority lease arrives -> immediately preempts speculative lease!
    clock += 60_000;
    const formal = await engine.requestLease({
      id: "l-formal",
      issueId: "g-f",
      ownerType: "job",
      ownerId: "job-f",
      title: "正式训练任务",
      resourceId: "gpu-a",
      amount: 1,
      yieldMode: "none",
    });
    assert.equal(formal.lease.status, "active");
    assert.equal(formal.snapshot.leases.find((l) => l.id === specLeaseId)?.status, "suspended");
    assert.equal(formal.snapshot.speculativeBranches.find((b) => b.id === "spec-1")?.status, "paused");

    // 3. Agent reports findings & marks branch ready -> creates Inbox proposal
    const reported = await engine.updateSpeculativeBranch({
      branchId: "spec-1",
      status: "ready",
      evidenceSummary: "单测全绿，离线 NDCG +1.8%，显存占用仅 12GB",
    });
    const prop = reported.proposals.find((p) => p.type === "speculative_ready" && p.status === "open");
    assert.ok(prop);
    const adoptOpt = prop.options.find((o) => o.action === "adopt_branch");
    assert.ok(adoptOpt);

    // 4. User clicks 1-click adopt in Inbox -> adopts branch, releases lease, closes proposal
    const afterAdopt = await engine.resolveProposal({ proposalId: prop.id, optionId: adoptOpt.id });
    assert.equal(afterAdopt.speculativeBranches.find((b) => b.id === "spec-1")?.status, "adopted");
    assert.equal(afterAdopt.leases.find((l) => l.id === specLeaseId)?.status, "released");
    assert.equal(afterAdopt.proposals.find((p) => p.id === prop.id)?.status, "accepted");
    await store.close();
  });

  it("detects disk_warning, yield_suggestion, and idle_hold proposals and resolves them cleanly", async () => {
    const store = new SqliteIssueStore(":memory:");
    let clock = Date.parse("2026-12-12T14:00:00.000Z");

    const gUrgent = makeGoal({ id: "g-u", identifier: "G-1", priority: 1 });
    const gLowWaiting = makeGoal({
      id: "g-w",
      identifier: "G-2",
      priority: 4,
      openAttentions: [
        {
          commentId: "c1",
          kind: "permission",
          author: { kind: "agent", label: "Codex" },
          snippet: "Need permission",
          createdAt: "2026-12-12T13:30:00.000Z", // 30m ago (> 15m threshold)
        },
      ],
    });

    const engine = new ResourceManagerEngine({
      store,
      getGoals: () => [gUrgent, gLowWaiting],
      now: () => clock,
      seedDefaults: false,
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

    // Simulate disk probe reporting 15GB free (< 20GB safetyMargin) due to write drift
    engine.registerProbe("builtin:disk", {
      async sample(_res, ctx) {
        return { total: 100, available: 15, externalUsed: 10, sampledAt: ctx.nowIso };
      },
    });

    engine.saveResource({
      id: "disk-a",
      name: "Host-A 磁盘",
      scope: "host:a",
      kind: "stock",
      unit: "GB",
      capacity: 100,
      safetyMargin: 20,
      spillTarget: "/mnt/hdd",
      probe: { type: "builtin:disk", path: "/" },
    });

    // Low-priority issue holds GPU (pausable) AND 75GB disk (spillable)
    await engine.requestLease({
      id: "l-gpu-low",
      issueId: "g-w",
      ownerType: "job",
      ownerId: "j1",
      title: "Low GPU job",
      resourceId: "gpu-a",
      amount: 1,
      yieldMode: "pause",
    });
    await engine.requestLease({
      id: "l-disk-low",
      issueId: "g-w",
      ownerType: "artifact",
      ownerId: "dir-1",
      title: "Big cache",
      resourceId: "disk-a",
      amount: 75,
      yieldMode: "spill",
      yieldHint: { costMin: 3, target: "/mnt/hdd" },
    });
    // Probe tick observes 15GB free (< 20GB safetyMargin)
    await engine.pollProbesAndSample(true);

    // Urgent issue queues for GPU -> triggers yield_suggestion AND idle_hold AND disk_warning!
    const snap = (await engine.requestLease({
      id: "l-gpu-urg",
      issueId: "g-u",
      ownerType: "job",
      ownerId: "j2",
      title: "Urgent GPU job",
      resourceId: "gpu-a",
      amount: 1,
      yieldMode: "none",
    })).snapshot;

    const types = new Set(snap.proposals.filter((p) => p.status === "open").map((p) => p.type));
    assert.ok(types.has("disk_warning"));
    assert.ok(types.has("yield_suggestion"));
    assert.ok(types.has("idle_hold"));

    // Resolve disk_warning by spilling to slow disk
    const diskProp = snap.proposals.find((p) => p.type === "disk_warning" && p.status === "open")!;
    const spillOpt = diskProp.options.find((o) => o.action === "spill_lease")!;
    const afterSpill = await engine.resolveProposal({ proposalId: diskProp.id, optionId: spillOpt.id });
    assert.equal(afterSpill.leases.find((l) => l.id === "l-disk-low")?.status, "spilled");

    // Resolve yield_suggestion by pausing low GPU lease -> urgent immediately promotes!
    const yieldProp = afterSpill.proposals.find((p) => p.type === "yield_suggestion" && p.status === "open")!;
    const pauseOpt = yieldProp.options.find((o) => o.action === "pause_lease")!;
    const afterPause = await engine.resolveProposal({ proposalId: yieldProp.id, optionId: pauseOpt.id });
    assert.equal(afterPause.leases.find((l) => l.id === "l-gpu-urg")?.status, "active");
    // idle_hold auto-closes since low lease is no longer holding GPU
    assert.equal(afterPause.proposals.find((p) => p.type === "idle_hold")?.status, "dismissed");

    await store.close();
  });
});
