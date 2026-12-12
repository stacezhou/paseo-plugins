import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalSchema, liveSessionSchema, type Goal } from "../shared/contracts.ts";
import { countOpenInboxItems } from "../shared/inbox.ts";
import {
  buildResourceHistoryBuckets,
  computeEffectiveIssuePriority,
  computeResourceCapacityView,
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
      identifier: "R-1",
      name: "Host-A 磁盘",
      scope: "host:a",
      kind: "stock",
      unit: "GB",
      capacity: 100,
      safetyMargin: 20,
      spillTarget: "/mnt/hdd",
      agentProviders: [],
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

  it("assigns monotonic R-1/R-2 identifiers, supports paseo_host and api_quota, and logs resource activity history", async () => {
    const store = new SqliteIssueStore(":memory:");
    const g1 = makeGoal({ id: "g-1", identifier: "G-1", priority: 1 });
    const engine = new ResourceManagerEngine({
      store,
      getGoals: () => [g1],
      seedDefaults: false,
    });
    engine.initialize();

    const s1 = engine.saveResource({
      name: "主力开发机",
      kind: "paseo_host",
      scope: "host:mac",
      unit: "GB",
      capacity: 500,
      safetyMargin: 30,
      agentProviders: ["codex", "antigravity"],
    });
    const hostRes = s1.resources[0];
    assert.equal(hostRes.identifier, "R-1");
    assert.equal(hostRes.probe.type, "builtin:paseo-host");

    const s2 = engine.saveResource({
      name: "OpenAI API 额度",
      kind: "api_quota",
      scope: "global",
      unit: "%",
      capacity: 100,
      safetyMargin: 10,
      resetAt: "2026-12-13T00:00:00.000Z",
      probe: { type: "command", command: "echo '{\"total\":100,\"available\":60}'" },
    });
    const quotaRes = s2.resources[1];
    assert.equal(quotaRes.identifier, "R-2");

    // Request lease by short identifier R-1 and release it
    const req = await engine.requestLease({
      issueId: "G-1",
      resourceId: "R-1",
      title: "数据集缓存",
      ownerType: "artifact",
      ownerId: "dir-data",
      amount: 40,
    });
    assert.equal(req.lease.resourceId, hostRes.id);
    assert.equal(req.lease.status, "active");

    const afterRel = await engine.transitionLease({ leaseId: req.lease.id, action: "release" });
    const acts = afterRel.activities.filter((a) => a.resourceId === hostRes.id);
    const kinds = acts.map((a) => a.kind);
    assert.ok(kinds.includes("resource_saved"));
    assert.ok(kinds.includes("lease_requested"));
    assert.ok(kinds.includes("lease_activated"));
    assert.ok(kinds.includes("lease_released"));

    await store.close();
  });

  it("respects per-resource probe.intervalMs and allows manual forceSample override", async () => {
    const store = new SqliteIssueStore(":memory:");
    let clock = Date.parse("2026-12-12T10:00:00.000Z");
    const counts: Record<string, number> = { fast: 0, slow: 0 };

    const engine = new ResourceManagerEngine({
      store,
      getGoals: () => [],
      now: () => clock,
      seedDefaults: false,
    });
    engine.initialize();
    engine.registerProbe("command", {
      async sample(res, ctx) {
        counts[res.id] = (counts[res.id] ?? 0) + 1;
        return { total: 100, available: 80, sampledAt: ctx.nowIso };
      },
    });

    engine.saveResource({
      id: "fast",
      name: "高频额度",
      kind: "api_quota",
      scope: "global",
      unit: "%",
      capacity: 100,
      safetyMargin: 10,
      probe: { type: "command", command: "echo fast", intervalMs: 10_000 },
    });
    engine.saveResource({
      id: "slow",
      name: "低频额度",
      kind: "api_quota",
      scope: "global",
      unit: "%",
      capacity: 100,
      safetyMargin: 10,
      probe: { type: "command", command: "echo slow", intervalMs: 300_000 },
    });

    await engine.pollProbesAndSample(false);
    assert.deepEqual(counts, { fast: 1, slow: 1 });

    // Advance 60s: fast (>=10s) polls again, slow (<300s) is skipped
    clock += 60_000;
    await engine.pollProbesAndSample(false);
    assert.deepEqual(counts, { fast: 2, slow: 1 });

    // Manual forceSample=true polls both immediately
    clock += 1_000;
    await engine.pollProbesAndSample(true);
    assert.deepEqual(counts, { fast: 3, slow: 2 });

    await store.close();
  });

  it("aggregates remote child host telemetry via Paseo federation and fails closed when offline", async () => {
    const store = new SqliteIssueStore(":memory:");
    let clock = Date.parse("2026-12-12T10:00:00.000Z");
    let remoteOnline = true;
    const published: string[] = [];

    const engine = new ResourceManagerEngine({
      store,
      getGoals: () => [],
      now: () => clock,
      seedDefaults: false,
      federation: {
        getSelfHostId: () => "srv-hub",
        getSelfHostLabel: () => "MacBook Pro",
        fetchHostAvailableProviders: async () => ["codex"],
        publishLocalHostTelemetry: async (t) => {
          published.push(t.serverId);
          return true;
        },
        fetchRemoteHostTelemetry: async (serverId) => {
          if (!remoteOnline) {
            return { online: false, hostLabel: "ram-m13-h20", providers: [], telemetry: null };
          }
          return {
            online: true,
            hostLabel: "ram-m13-h20",
            providers: ["codex", "cursor"],
            telemetry: {
              serverId,
              hostLabel: "ram-m13-h20",
              sampledAt: new Date(clock - 10_000).toISOString(),
              hostMetrics: {
                cpuCores: 64,
                cpuLoadPct: 35,
                memTotalGb: 512,
                memFreeGb: 320,
                diskTotalGb: 2000,
                diskFreeGb: 1200,
                gpuTotal: 8,
                gpuAvailable: 5,
                agentProviders: ["codex"],
              },
            },
          };
        },
      },
    });
    engine.initialize();

    engine.saveResource({
      id: "hub-host",
      name: "Hub 本机",
      kind: "paseo_host",
      scope: "host:srv-hub",
      hostId: "srv-hub",
      unit: "GB",
      capacity: 200,
      safetyMargin: 20,
      probe: { type: "builtin:paseo-host", path: "/" },
    });
    engine.saveResource({
      id: "h20-host",
      name: "ram-m13-h20",
      kind: "paseo_host",
      scope: "host:srv-h20",
      hostId: "srv-h20",
      unit: "卡",
      capacity: 8,
      safetyMargin: 0,
      probe: { type: "builtin:paseo-host" },
    });

    const snap1 = await engine.pollProbesAndSample(true);
    assert.ok(published.includes("srv-hub"));
    const h20Probe = snap1.probes["h20-host"];
    assert.equal(h20Probe?.total, 8);
    assert.equal(h20Probe?.available, 5);
    assert.equal(h20Probe?.meta?.source, "federated");
    assert.deepEqual(h20Probe?.hostMetrics?.agentProviders, ["codex", "cursor"]);

    // Remote host goes offline -> fails closed with error
    remoteOnline = false;
    clock += 60_000;
    const snap2 = await engine.pollProbesAndSample(true);
    assert.match(snap2.probes["h20-host"]?.error ?? "", /离线/);

    await store.close();
  });
});


describe("Resource safety regressions", () => {
  it("counts review, permission and error Inbox items, deduplicates covered kinds and excludes archived/done live attention", async (t) => {
    const now = "2026-12-12T00:00:00.000Z";
    const goal = (id: string, extra: Record<string, unknown> = {}) => goalSchema.parse({
      id, title: id, status: "in_progress", createdAt: now, updatedAt: now, ...extra,
    });
    const bound = (agentId: string) => ({ serverId: "local", agentId, role: "primary", boundAt: now });
    const live = (agentId: string, error = false) => liveSessionSchema.parse({
      key: `local:${agentId}`, serverId: "local", agentId, title: agentId, provider: "codex",
      hostLabel: "Local", hostOnline: true, workspaceId: null, workspaceName: null,
      status: error ? "error" : "idle", isRunning: false, attentionReason: error ? "error" : "permission",
      pendingPermissionId: error ? null : `permission-${agentId}`, pendingPermissionTitle: null,
      lastActivityAt: now, lastSummary: null,
    });
    const review = goal("review", { status: "in_review" });
    const permission = goal("permission", { sessions: [bound("perm")], openAttentions: [{
      commentId: "permission-comment", kind: "permission", author: { kind: "system", label: "System" },
      snippet: "Approve", createdAt: now,
    }] });
    const failed = goal("failed", { sessions: [bound("err")] });
    const multiple = goal("multiple", { status: "in_review", sessions: [bound("multi")] });
    const done = goal("done", { status: "done", sessions: [bound("perm")] });
    const archived = goal("archived", { status: "in_review", archivedAt: now });
    let goals = [review, permission, failed, multiple, done, archived];
    const sessions = Object.fromEntries([live("perm"), live("err", true), live("multi")].map((s) => [s.key, s]));
    assert.equal(countOpenInboxItems([review], {}), 1);
    assert.equal(countOpenInboxItems(goals, sessions), 5);
    const store = new SqliteIssueStore(":memory:");
    t.after(() => store.close());
    const engine = new ResourceManagerEngine({ store, getGoals: () => goals, seedDefaults: false,
      getOpenInboxCount: () => countOpenInboxItems(goals, sessions) });
    engine.initialize();
    engine.saveResource({ id: "inbox", name: "Inbox", kind: "human", unit: "项", capacity: 1, probe: { type: "builtin:paseo-inbox" } });
    assert.equal((await engine.pollProbesAndSample()).probes.inbox.meta?.openInboxCount, "5");
    goals = [done, archived];
    const empty = await engine.pollProbesAndSample();
    assert.equal(empty.probes.inbox.meta?.openInboxCount, "0");
    assert.equal(empty.probes.inbox.available, 1);
  });

  function fixture(options: { capacity?: number; goals?: Goal[]; driver?: Record<string, (...args: any[]) => Promise<void>> } = {}) {
    const store = new SqliteIssueStore(":memory:");
    let clock = Date.parse("2026-12-12T00:00:00Z");
    const calls: string[] = [];
    const driver = Object.fromEntries(["acquire", "release", "pause", "resume", "spill", "restore"].map((action) => [action,
      async (lease: ResourceLease) => { calls.push(`${action}:${lease.id}`); await options.driver?.[action]?.(lease); },
    ]));
    const engine = new ResourceManagerEngine({ store, getGoals: () => options.goals ?? [], now: () => clock, seedDefaults: false, driver });
    engine.initialize();
    engine.saveResource({ id: "r", name: "Resource", kind: "capacity", capacity: options.capacity ?? 1, unit: "卡", probe: { type: "builtin:manual" } });
    const request = (id: string, extra: Record<string, unknown> = {}) => engine.requestLease({ id, issueId: "g", ownerType: "job", ownerId: id, title: id, resourceId: "r", amount: 1, yieldMode: "pause", ...extra });
    return { engine, store, calls, request, advance: (minutes: number) => { clock += minutes * 60_000; } };
  }

  it("does not return capacity or invoke release for queued, suspended, or spilled leases", async (t) => {
    const { engine, store, calls, request } = fixture(); t.after(() => store.close());
    await engine.pollProbesAndSample(true);
    await request("a"); await request("b"); await request("c");
    await engine.transitionLease({ leaseId: "b", action: "release" });
    assert.equal(engine.snapshot().leases.find((l) => l.id === "c")?.status, "queued");
    assert.equal(engine.snapshot().probes.r.available, 0);
    assert.ok(!calls.includes("release:b"));
    await engine.transitionLease({ leaseId: "a", action: "pause" });
    const available = engine.snapshot().probes.r.available;
    await engine.transitionLease({ leaseId: "a", action: "release" });
    assert.equal(engine.snapshot().probes.r.available, available);
    assert.ok(!calls.includes("release:a"));
    engine.saveResource({ id: "r", name: "Resource", kind: "capacity", capacity: 1, unit: "卡", spillTarget: "/tmp/spill" });
    await engine.transitionLease({ leaseId: "c", action: "spill" });
    await request("d");
    await engine.transitionLease({ leaseId: "c", action: "release" });
    assert.equal(engine.snapshot().probes.r.available, 0);
    assert.ok(!calls.includes("release:c"));
  });

  for (const [yieldAction, activation] of [["pause", "resume"], ["spill", "restore"]] as const) {
    for (const queued of [false, true]) {
      it(`uses only ${activation} after ${queued ? "queued" : "immediate"} reactivation`, async (t) => {
        const { engine, store, calls, request } = fixture(); t.after(() => store.close());
        engine.saveResource({ id: "r", name: "Resource", kind: "capacity", capacity: 1, unit: "卡", spillTarget: "/tmp/spill" });
        await engine.pollProbesAndSample(true); await request("a");
        await engine.transitionLease({ leaseId: "a", action: yieldAction });
        if (queued) await request("b");
        await engine.transitionLease({ leaseId: "a", action: activation });
        if (queued) {
          assert.equal(store.listResourceLeases().find((l) => l.id === "a")?.pendingActivation, activation);
          await engine.transitionLease({ leaseId: "b", action: "release" });
        }
        assert.deepEqual(calls.filter((c) => c.endsWith(":a")), ["acquire:a", `${yieldAction}:a`, `${activation}:a`]);
        assert.equal(engine.snapshot().leases.find((l) => l.id === "a")?.pendingActivation, undefined);
      });
    }
  }

  it("rejects missing or blank spill targets without changing the active lease", async (t) => {
    const { engine, store, calls, request } = fixture(); t.after(() => store.close());
    await engine.pollProbesAndSample(true); await request("a");
    await assert.rejects(engine.transitionLease({ leaseId: "a", action: "spill", target: "  " }), /未配置慢盘转存目标路径，无法执行转存/);
    assert.equal(engine.snapshot().leases[0].status, "active");
    assert.equal(engine.snapshot().probes.r.available, 0);
    assert.ok(!calls.includes("spill:a"));
  });

  it("serializes concurrent requests and drains without duplicate acquisition", async (t) => {
    let finishAcquire!: () => void;
    const acquiring = new Promise<void>((resolve) => { finishAcquire = resolve; });
    const { engine, store, calls, request } = fixture({ driver: { acquire: async () => acquiring } }); t.after(() => store.close());
    const first = request("a"); const second = request("b"); const drain = engine.drainQueue("r");
    await Promise.resolve(); finishAcquire();
    await Promise.all([first, second, drain]);
    assert.deepEqual(calls, ["acquire:a"]);
    assert.deepEqual(engine.snapshot().leases.map((l) => l.status), ["active", "queued"]);
  });

  it("releases active leases before removal, preserving the resource if a release fails", async (t) => {
    let failing = true;
    const { engine, store, calls, request } = fixture({ driver: { release: async () => { if (failing) throw new Error("release failed"); } } }); t.after(() => store.close());
    await request("a"); await request("b");
    await assert.rejects(engine.removeResource("r"), /release failed/);
    assert.equal(engine.snapshot().resources.length, 1);
    assert.equal(engine.snapshot().leases[0].status, "active");
    failing = false; await engine.removeResource("r");
    assert.equal(engine.snapshot().resources.length, 0); assert.equal(engine.snapshot().leases.length, 0);
    assert.ok(!calls.includes("release:b"));
  });

  it("does not recreate a deleted resource from an overlapping probe poll", async (t) => {
    const { engine, store } = fixture(); t.after(() => store.close());
    let finishSample!: () => void;
    const samplePending = new Promise<void>((resolve) => { finishSample = resolve; });
    engine.registerProbe("command", { sample: async (_resource, ctx) => { await samplePending; return { total: 1, available: 1, sampledAt: ctx.nowIso }; } });
    engine.saveResource({ id: "r", name: "Resource", kind: "capacity", capacity: 1, unit: "卡", probe: { type: "command", command: "probe" } });
    const poll = engine.pollProbesAndSample(true);
    let removed = false;
    const removal = engine.removeResource("r").then(() => { removed = true; });
    await Promise.resolve(); await Promise.resolve();
    assert.equal(removed, false);
    finishSample(); await Promise.all([poll, removal]);
    assert.equal(engine.snapshot().resources.length, 0); assert.equal(engine.snapshot().probes.r, undefined);
  });

  it("fails closed for failed automated probes and recovers after a healthy sample", async (t) => {
    const { engine, store, request } = fixture(); t.after(() => store.close());
    let healthy = false;
    engine.registerProbe("command", { sample: async (_resource, ctx) => { if (!healthy) throw new Error("bad probe"); return { total: 1, available: 1, sampledAt: ctx.nowIso }; } });
    engine.saveResource({ id: "r", name: "Resource", kind: "capacity", capacity: 1, unit: "卡", probe: { type: "command", command: "probe" } });
    await engine.pollProbesAndSample(true); await request("a");
    const cap = computeResourceCapacityView(engine.snapshot().resources[0], engine.snapshot().probes.r, engine.snapshot().leases);
    assert.equal(cap.probeHealthy, false); assert.equal(cap.admittable, 0); assert.equal(engine.snapshot().leases[0].status, "queued");
    healthy = true; await engine.pollProbesAndSample(true); assert.equal(engine.snapshot().leases[0].status, "active");
  });

  it("resolves case-insensitive identifiers and rejects unknown issues without persisting records", async (t) => {
    const { engine, store, request } = fixture({ capacity: 3, goals: [makeGoal({ id: "g", identifier: "G-1", priority: 1 })] }); t.after(() => store.close());
    assert.equal((await request("a", { issueId: "g-1" })).lease.issueId, "g");
    const { branch } = await engine.startSpeculativeBranch({ issueId: "g-1", title: "Explore", hypothesis: "H", resourceId: "r" });
    assert.equal(branch.issueId, "g");
    await assert.rejects(request("unknown", { issueId: "missing" }), /未找到 Issue/);
    await assert.rejects(engine.startSpeculativeBranch({ issueId: '["host","g"]', title: "Explore", hypothesis: "H" }), /未找到 Issue/);
    assert.equal(engine.snapshot().leases.length, 2); assert.equal(engine.snapshot().speculativeBranches.length, 1);
  });

  it("reopens resolved conditions and limits manual dismissals to a 30 minute cooldown", async (t) => {
    const { engine, store, advance } = fixture(); t.after(() => store.close());
    let available = 0;
    engine.registerProbe("builtin:disk", { sample: async (_resource, ctx) => ({ total: 100, available, sampledAt: ctx.nowIso }) });
    engine.saveResource({ id: "disk", name: "Disk", kind: "stock", capacity: 100, unit: "GB", safetyMargin: 20, probe: { type: "builtin:disk" } });
    await engine.pollProbesAndSample(true);
    const first = engine.snapshot().proposals.find((p) => p.type === "disk_warning")!;
    available = 100; await engine.pollProbesAndSample(true);
    available = 0; await engine.pollProbesAndSample(true);
    const second = engine.snapshot().proposals.find((p) => p.type === "disk_warning" && p.status === "open")!;
    assert.notEqual(second.id, first.id);
    await engine.resolveProposal({ proposalId: second.id, optionId: second.options.find((o) => o.action === "dismiss")!.id });
    advance(29); await engine.pollProbesAndSample(true);
    assert.equal(engine.snapshot().proposals.filter((p) => p.status === "open").length, 0);
    advance(1); await engine.pollProbesAndSample(true);
    assert.equal(engine.snapshot().proposals.filter((p) => p.status === "open" && p.type === "disk_warning").length, 1);
  });

  it("pauses timed-out branches with and without leases and syncs resumed lease state", async (t) => {
    const { engine, store, advance } = fixture(); t.after(() => store.close());
    const a = await engine.startSpeculativeBranch({ id: "with-resource", issueId: "g", title: "A", hypothesis: "H", resourceId: "r", budgetCap: { maxDurationMin: 1 } });
    await engine.startSpeculativeBranch({ id: "without-resource", issueId: "g", title: "B", hypothesis: "H", budgetCap: { maxDurationMin: 1 } });
    await engine.transitionLease({ leaseId: a.branch.leaseIds[0], action: "pause" });
    await engine.transitionLease({ leaseId: a.branch.leaseIds[0], action: "resume" });
    assert.equal(engine.snapshot().speculativeBranches.find((b) => b.id === "with-resource")?.status, "running");
    advance(2); await engine.pollProbesAndSample(true);
    assert.ok(engine.snapshot().speculativeBranches.every((b) => b.status === "paused"));
    assert.equal(engine.snapshot().leases[0].status, "suspended");
    await assert.rejects(engine.transitionLease({ leaseId: a.branch.leaseIds[0], action: "resume" }), /探索预算/);
  });

  it("rejects stock disk budgets above the cap, including non-GB resources, and pauses over-budget persisted leases", async (t) => {
    const { engine, store, request } = fixture(); t.after(() => store.close());
    engine.saveResource({ id: "r", name: "Disk", kind: "stock", capacity: 10_000, unit: "MB", probe: { type: "builtin:manual" } });
    await assert.rejects(request("large", { amount: 2048, speculative: true, budgetCap: { maxDurationMin: 30, maxDiskGb: 1 } }), /磁盘预算/);
    await request("small", { amount: 512, speculative: true, budgetCap: { maxDurationMin: 30, maxDiskGb: 1 } });
    engine.saveResource({ id: "r", name: "Disk", kind: "stock", capacity: 10_000, unit: "GB", probe: { type: "builtin:manual" } });
    await engine.pollProbesAndSample(true);
    assert.equal(engine.snapshot().leases[0].status, "suspended");
  });

  it("preserves queued resume/restore intent across reload and retries a failed driver without leaking the lock", async (t) => {
    for (const [yieldAction, activation] of [["pause", "resume"], ["spill", "restore"]] as const) {
      const { engine, store, request } = fixture(); t.after(() => store.close());
      engine.saveResource({ id: "r", name: "Resource", kind: "capacity", capacity: 1, unit: "卡", spillTarget: "/tmp/spill" });
      await engine.pollProbesAndSample(true); await request("a");
      await engine.transitionLease({ leaseId: "a", action: yieldAction }); await request("b");
      await engine.transitionLease({ leaseId: "a", action: activation });
      let fail = true; const calls: string[] = [];
      const recovered = new ResourceManagerEngine({ store, getGoals: () => [], seedDefaults: false, driver: {
        acquire: async (l) => { calls.push(`acquire:${l.id}`); },
        [activation]: async (l: ResourceLease) => { calls.push(`${activation}:${l.id}`); if (fail) throw new Error("activation failed"); },
      } });
      recovered.initialize();
      await assert.rejects(recovered.transitionLease({ leaseId: "b", action: "release" }), /activation failed/);
      assert.equal(recovered.snapshot().leases.find((l) => l.id === "a")?.status, "queued");
      assert.equal(store.listResourceLeases().find((l) => l.id === "a")?.pendingActivation, activation);
      fail = false; await recovered.drainQueue("r");
      assert.equal(recovered.snapshot().leases.find((l) => l.id === "a")?.status, "active");
      assert.deepEqual(calls, [`${activation}:a`, `${activation}:a`]);
    }
  });

  it("does not repeat successful releases after partial deletion failure", async (t) => {
    let fail = true;
    const { engine, store, calls, request } = fixture({ capacity: 2, driver: { release: async (l: ResourceLease) => { if (l.id === "b" && fail) throw new Error("release b failed"); } } }); t.after(() => store.close());
    await request("a"); await request("b"); await request("c");
    await assert.rejects(engine.removeResource("r"), /release b failed/);
    assert.deepEqual(engine.snapshot().leases.map((l) => l.status), ["released", "active", "queued"]);
    fail = false; await engine.removeResource("r");
    assert.deepEqual(calls.filter((c) => c.startsWith("release:")), ["release:a", "release:b", "release:b"]);
    assert.equal(engine.snapshot().resources.length, 0);
  });

  it("keeps expired sibling leases queued instead of reacquiring during budget pause", async (t) => {
    const { engine, store, advance } = fixture(); t.after(() => store.close());
    const { branch } = await engine.startSpeculativeBranch({ id: "parent", issueId: "g", title: "Explore", hypothesis: "H", resourceId: "r", budgetCap: { maxDurationMin: 1 } });
    await engine.requestLease({ id: "sibling", issueId: "g", ownerType: "job", ownerId: branch.id, title: "Sibling", resourceId: "r", amount: 1 });
    advance(1); await engine.pollProbesAndSample(true);
    assert.equal(engine.snapshot().speculativeBranches[0].status, "paused");
    assert.deepEqual(engine.snapshot().leases.map((l) => l.status), ["suspended", "queued"]);
    assert.equal(engine.snapshot().probes.r.available, 1);
  });

  it("applies a branch disk budget cumulatively and rejects unknown storage units", async (t) => {
    const { engine, store } = fixture(); t.after(() => store.close());
    engine.saveResource({ id: "disk", name: "Disk", kind: "stock", capacity: 10, unit: "GiB", probe: { type: "builtin:manual" } });
    const { branch } = await engine.startSpeculativeBranch({ id: "disk-parent", issueId: "g", title: "Explore", hypothesis: "H", resourceId: "disk", resourceAmount: 0.75, budgetCap: { maxDurationMin: 30, maxDiskGb: 1 } });
    await assert.rejects(engine.requestLease({ issueId: "g", ownerType: "job", ownerId: branch.id, title: "Too much", resourceId: "disk", amount: 0.5 }), /磁盘预算/);
    engine.saveResource({ id: "unknown", name: "Disk", kind: "stock", capacity: 10, unit: "块", probe: { type: "builtin:manual" } });
    await assert.rejects(engine.requestLease({ issueId: "g", ownerType: "job", ownerId: "other", title: "Unknown", resourceId: "unknown", amount: 0.5, budgetCap: { maxDurationMin: 30, maxDiskGb: 1 } }), /磁盘预算无法换算单位/);
  });


  it("reserves disk budgets before awaiting drivers across different resource locks", async (t) => {
    let finish!: () => void;
    const acquiring = new Promise<void>((resolve) => { finish = resolve; });
    const { engine, store, calls } = fixture({ driver: { acquire: async () => acquiring } }); t.after(() => store.close());
    for (const id of ["one", "two"]) engine.saveResource({ id, name: id, kind: "stock", capacity: 10, unit: "GB", probe: { type: "builtin:manual" } });
    const request = (resourceId: string) => engine.requestLease({ id: resourceId, issueId: "g", ownerType: "job", ownerId: "same-owner", title: resourceId, resourceId, amount: 0.75, budgetCap: { maxDurationMin: 30, maxDiskGb: 1 } });
    const one = request("one");
    const two = assert.rejects(request("two"), /磁盘预算/);
    await Promise.resolve(); finish(); await Promise.all([one, two]);
    assert.equal(engine.snapshot().leases.length, 1);
    assert.deepEqual(calls, ["acquire:one"]);
  });

  it("pauses every active lease of a branch whose cumulative disk use exceeds its budget", async (t) => {
    const { engine, store } = fixture(); t.after(() => store.close());
    engine.saveResource({ id: "disk", name: "Disk", kind: "stock", capacity: 10, unit: "GB", probe: { type: "builtin:manual" } });
    const { branch } = await engine.startSpeculativeBranch({ id: "parent", issueId: "g", title: "Explore", hypothesis: "H", resourceId: "disk", resourceAmount: 0.4, budgetCap: { maxDurationMin: 30, maxDiskGb: 1 } });
    await engine.requestLease({ id: "sibling", issueId: "g", ownerType: "job", ownerId: branch.id, title: "Sibling", resourceId: "disk", amount: 0.4 });
    // Simulate persisted accounting drift from an external consumer or older version.
    const persisted = store.listResourceLeases();
    for (const lease of persisted) { lease.amount = 0.6; store.upsertResourceLease(lease); }
    const recovered = new ResourceManagerEngine({ store, getGoals: () => [], seedDefaults: false }); recovered.initialize();
    await recovered.pollProbesAndSample(true);
    assert.equal(recovered.snapshot().speculativeBranches[0].status, "paused");
    assert.deepEqual(recovered.snapshot().leases.map((l) => l.status), ["suspended", "suspended"]);
  });

  it("preserves dismissal cooldown over reload and expires it at exactly 30 minutes", async (t) => {
    const { engine, store } = fixture(); t.after(() => store.close());
    engine.saveResource({ id: "disk", name: "Disk", kind: "stock", capacity: 10, unit: "GB", safetyMargin: 20, probe: { type: "builtin:manual" } });
    await engine.pollProbesAndSample(true);
    const prop = engine.snapshot().proposals.find((p) => p.type === "disk_warning")!;
    await engine.resolveProposal({ proposalId: prop.id, optionId: prop.options.find((o) => o.action === "dismiss")!.id });
    let elapsedMs = 29 * 60_000 + 59_999;
    const recovered = new ResourceManagerEngine({ store, getGoals: () => [], seedDefaults: false, now: () => Date.parse(prop.updatedAt) + elapsedMs });
    recovered.initialize(); await recovered.pollProbesAndSample(true);
    assert.equal(recovered.snapshot().proposals.filter((p) => p.status === "open").length, 0);
    elapsedMs += 1; await recovered.pollProbesAndSample(true);
    assert.equal(recovered.snapshot().proposals.filter((p) => p.status === "open").length, 1);
  });


  it("does not let an expired queued head reserve capacity ahead of valid work", async (t) => {
    const { engine, store, request, advance } = fixture(); t.after(() => store.close());
    await engine.pollProbesAndSample(true); await request("formal");
    await engine.startSpeculativeBranch({ id: "expired", issueId: "g", title: "Expired", hypothesis: "H", resourceId: "r", budgetCap: { maxDurationMin: 1 } });
    advance(2); await engine.pollProbesAndSample(true);
    const { branch } = await engine.startSpeculativeBranch({ id: "valid", issueId: "g", title: "Valid", hypothesis: "H", resourceId: "r", budgetCap: { maxDurationMin: 30 } });
    const after = await engine.transitionLease({ leaseId: "formal", action: "release" });
    assert.equal(after.leases.find((l) => l.id === branch.leaseIds[0])?.status, "active");
    assert.equal(after.queueOrder.r[0].canAdmitNow, false);
    assert.match(after.queueOrder.r[0].reason, /预算/);
  });

  for (const status of ["ready", "adopted", "discarded"] as const) {
    it(`does not acquire a queued sibling while marking a branch ${status}`, async (t) => {
      const { engine, store, calls } = fixture(); t.after(() => store.close());
      const { branch } = await engine.startSpeculativeBranch({ id: "parent", issueId: "g", title: "Explore", hypothesis: "H", resourceId: "r" });
      await engine.requestLease({ id: "sibling", issueId: "g", ownerType: "job", ownerId: branch.id, title: "Sibling", resourceId: "r", amount: 1 });
      await engine.updateSpeculativeBranch({ branchId: branch.id, status });
      assert.ok(!calls.includes("acquire:sibling"));
      assert.equal(engine.snapshot().leases.find((l) => l.id === "sibling")?.status, "released");
      await assert.rejects(engine.requestLease({ issueId: "g", ownerType: "job", ownerId: branch.id, title: "Late", resourceId: "r", amount: 1 }), /探索分支已结束/);
    });
  }

});
