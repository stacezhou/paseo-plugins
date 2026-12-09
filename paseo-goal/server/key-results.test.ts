import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { goalInputSchema, goalPatchSchema, goalSchema, type KeyResultInput } from "../shared/contracts.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import { MemoryGoalStore, openGoalStore } from "./store.ts";
import { GoalTrackerEngine } from "./tracker.ts";

describe("Key results", () => {
  it("automatically checks metric thresholds and reopens regressions without mixing execution progress", async () => {
    let clock = "2026-12-07T08:00:00.000Z";
    const tracker = new GoalTrackerEngine({ store: new MemoryGoalStore(), now: () => new Date(clock) });
    await tracker.initialize();
    await tracker.saveGoal({ id: "goal", title: "Performance", description: "", progress: 20,
      keyResults: [
        { id: "latency", title: "P95 latency", kind: "metric", comparison: "lte", currentValue: 500, targetValue: 200, unit: "ms" },
        { id: "throughput", title: "Throughput", kind: "metric", currentValue: 100, targetValue: 1000, unit: "rps" },
      ],
    });
    await tracker.saveGoal({ id: "child", title: "Optimize SQL", description: "", parentId: "goal", progress: 30 });
    assert.deepEqual(tracker.snapshot().goals[0].keyResults.map((result) => result.completed), [false, false]);

    clock = "2026-12-07T09:00:00.000Z";
    await tracker.patchGoal({ id: "goal", keyResults: [
      { id: "latency", title: "P95 latency", currentValue: 200 },
      { id: "throughput", title: "Throughput", currentValue: 1000 },
    ] });
    let goal = tracker.snapshot().goals[0];
    assert.deepEqual(goal.keyResults.map((result) => result.completed), [true, true]);
    assert.deepEqual(goal.keyResults.map((result) => result.completedAt), [clock, clock]);
    assert.equal(goal.keyResults[0].kind, "metric");
    assert.equal(goal.keyResults[0].comparison, "lte");
    assert.equal(goal.status, "todo");
    assert.equal(goal.progress, 20);
    assert.equal(evaluateGoalRadar(tracker.snapshot().goals, {}, Date.parse(clock)).get("goal")?.progress, 30);

    clock = "2026-12-07T10:00:00.000Z";
    await tracker.patchGoal({ id: "goal", keyResults: [
      { id: "latency", title: "P95 latency", currentValue: 199, completed: false },
      { id: "throughput", title: "Throughput", currentValue: 999, completed: true },
    ] });
    goal = tracker.snapshot().goals[0];
    assert.equal(goal.keyResults[0].completed, true, "a metric cannot be manually unchecked while achieved");
    assert.equal(goal.keyResults[0].completedAt, "2026-12-07T09:00:00.000Z");
    assert.equal(goal.keyResults[1].completed, false, "manual checked cannot bypass a metric threshold");
    assert.equal(goal.keyResults[1].completedAt, null);
    assert.equal(tracker.snapshot().goals[1].status, "todo");
    assert.equal(tracker.snapshot().goals[1].progress, 30);

    clock = "2026-12-07T11:00:00.000Z";
    await tracker.patchGoal({ id: "goal", keyResults: goal.keyResults.map((result) => ({ ...result, currentValue: result.id === "throughput" ? 1200 : result.currentValue })) });
    assert.equal(tracker.snapshot().goals[0].keyResults[1].completedAt, clock);
    await tracker.dispose();
  });

  it("supports verified boolean outcomes, generated IDs, independent deadlines and server-owned completion timestamps", async () => {
    let clock = "2026-12-07T08:00:00.000Z";
    const tracker = new GoalTrackerEngine({ store: new MemoryGoalStore(), now: () => new Date(clock) });
    await tracker.initialize();
    await tracker.saveGoal({ id: "goal", title: "Ship", description: "", dueAt: "2026-12-09T18:00:00+08:00",
      keyResults: [{ title: "验收通过", dueAt: "2026-12-08T14:00:00+08:00" }, { title: "文档发布" }],
    });
    const first = tracker.snapshot().goals[0].keyResults[0];
    const second = tracker.snapshot().goals[0].keyResults[1];
    assert.match(first.id, /^kr-/);
    assert.notEqual(first.id, second.id);
    assert.equal(first.kind, "boolean");
    assert.equal(first.completed, false);
    assert.equal(first.completedAt, null);

    clock = "2026-12-07T09:00:00.000Z";
    await tracker.patchGoal({ id: "goal", keyResults: [{ ...first, completed: true, completedAt: "fake" } as KeyResultInput, second] });
    let goal = tracker.snapshot().goals[0];
    assert.equal(goal.keyResults[0].completedAt, clock);
    assert.equal(goal.dueAt, "2026-12-09T18:00:00+08:00");
    assert.equal(goal.keyResults[0].dueAt, "2026-12-08T14:00:00+08:00");

    clock = "2026-12-07T10:00:00.000Z";
    await tracker.patchGoal({ id: "goal", keyResults: [{ id: first.id, title: "验收通过（已确认）" }, second] });
    assert.equal(tracker.snapshot().goals[0].keyResults[0].completedAt, "2026-12-07T09:00:00.000Z");
    await tracker.patchGoal({ id: "goal", keyResults: [{ ...first, completed: false }, second] });
    goal = tracker.snapshot().goals[0];
    assert.equal(goal.keyResults[0].completed, false);
    assert.equal(goal.keyResults[0].completedAt, null);
    await tracker.dispose();
  });

  it("preserves KRs on unrelated save/patch, replaces the list explicitly and deletes via an empty list", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();
    await tracker.saveGoal({ id: "goal", title: "Goal", description: "", keyResults: [{ id: "one", title: "One" }, { id: "two", title: "Two" }] });
    const original = tracker.snapshot().goals[0].keyResults;
    await tracker.saveGoal({ id: "goal", title: "Renamed", description: "" });
    await tracker.patchGoal({ id: "goal", status: "done" });
    assert.deepEqual(tracker.snapshot().goals[0].keyResults, original, "completing a goal does not fabricate KR verification");
    await tracker.patchGoal({ id: "goal", keyResults: [{ id: "two", title: "Two updated" }] });
    assert.equal(tracker.snapshot().goals[0].keyResults.length, 1);
    assert.equal(tracker.snapshot().goals[0].keyResults[0].id, "two");
    await tracker.saveGoal({ id: "goal", title: "Renamed", description: "", keyResults: [] });
    assert.deepEqual(tracker.snapshot().goals[0].keyResults, []);
    await tracker.dispose();
  });

  it("requires fresh verification when changing an achieved metric into a boolean KR", async () => {
    let clock = "2026-12-07T08:00:00.000Z";
    const tracker = new GoalTrackerEngine({ store: new MemoryGoalStore(), now: () => new Date(clock) });
    await tracker.initialize();
    await tracker.saveGoal({ id: "goal", title: "Goal", description: "", keyResults: [
      { id: "implicit", title: "Implicit conversion", kind: "metric", currentValue: 2, targetValue: 1 },
      { id: "explicit", title: "Explicit verification", kind: "metric", currentValue: 2, targetValue: 1 },
      { id: "ui", title: "UI reset", kind: "metric", currentValue: 2, targetValue: 1 },
    ] });
    assert.equal(tracker.snapshot().goals[0].keyResults.every((result) => result.completed), true);

    clock = "2026-12-07T09:00:00.000Z";
    await tracker.saveGoal({ id: "goal", title: "Goal", description: "", keyResults: [
      { id: "implicit", title: "Implicit conversion", kind: "boolean" },
      { id: "explicit", title: "Explicit verification", kind: "boolean", completed: true },
      { id: "ui", title: "UI reset", kind: "boolean", completed: false },
    ] });
    const converted = tracker.snapshot().goals[0].keyResults;
    assert.equal(converted[0].completed, false);
    assert.equal(converted[0].completedAt, null);
    assert.equal(converted[1].completed, true);
    assert.equal(converted[1].completedAt, clock, "the verification timestamp must not carry over from a metric");
    assert.equal(converted[2].completed, false);
    assert.equal(converted[2].completedAt, null);

    clock = "2026-12-07T10:00:00.000Z";
    await tracker.patchGoal({ id: "goal", keyResults: converted.map((result) => ({ ...result, kind: "metric" })) });
    assert.equal(tracker.snapshot().goals[0].keyResults.every((result) => result.completed && result.completedAt === clock), true,
      "a new completion criterion starts its own achievement timestamp");
    await tracker.dispose();
  });

  it("stores trimmed deadlines on direct engine creates and patches", async () => {
    const tracker = new GoalTrackerEngine({ store: new MemoryGoalStore() });
    await tracker.initialize();
    await tracker.saveGoal({ id: "goal", title: "Goal", description: "", dueAt: " 2026-12-07T18:00:00+08:00 " });
    assert.equal(tracker.snapshot().goals[0].dueAt, "2026-12-07T18:00:00+08:00");
    await tracker.patchGoal({ id: "goal", dueAt: " 2026-12-08 " });
    assert.equal(tracker.snapshot().goals[0].dueAt, "2026-12-08");
    await tracker.patchGoal({ id: "goal", dueAt: null });
    assert.equal(tracker.snapshot().goals[0].dueAt, null);
    await tracker.dispose();
  });

  it("upgrades legacy unzoned goal and KR deadlines using the owning host timezone on load", async () => {
    const previousTimezone = process.env.TZ;
    process.env.TZ = "Asia/Shanghai";
    const legacy = goalSchema.parse({
      id: "legacy", title: "Legacy", dueAt: "2026-12-07T18:00",
      createdAt: "2026-12-07T00:00:00.000Z", updatedAt: "2026-12-07T00:00:00.000Z",
      keyResults: [
        { id: "local", title: "Legacy local KR", dueAt: "2026-12-07 17:30:45" },
        { id: "date", title: "Date-only KR", dueAt: "2026-12-08" },
        { id: "zoned", title: "Zoned KR", dueAt: "2026-12-08T09:00:00+08:00" },
      ],
    });
    const dateOnly = goalSchema.parse({ ...legacy, id: "date-only", dueAt: "2026-12-09", keyResults: [] });
    const store = new MemoryGoalStore([legacy, dateOnly]);
    const tracker = new GoalTrackerEngine({ store });
    try {
      await tracker.initialize();
      let goal = tracker.snapshot().goals[0];
      assert.equal(goal.dueAt, "2026-12-07T10:00:00.000Z");
      assert.equal(goal.keyResults[0].dueAt, "2026-12-07T09:30:45.000Z");
      assert.equal(goal.keyResults[1].dueAt, "2026-12-08");
      assert.equal(goal.keyResults[2].dueAt, "2026-12-08T09:00:00+08:00");
      assert.equal(tracker.snapshot().goals[1].dueAt, "2026-12-09");

      // A full-list edit must work after loading old timestamps, and persist the upgrade.
      await tracker.patchGoal({ id: goal.id, keyResults: goal.keyResults.map((result) => ({ ...result, completed: true })) });
      goal = (await store.read())[0];
      assert.equal(goal.dueAt, "2026-12-07T10:00:00.000Z");
      assert.equal(goal.keyResults[0].dueAt, "2026-12-07T09:30:45.000Z");
      assert.equal(goal.keyResults.every((result) => result.completed), true);

      await assert.rejects(tracker.saveGoal({ id: "new", title: "New unzoned deadline", description: "", dueAt: "2026-12-07T18:00" }));
      await assert.rejects(tracker.patchGoal({ id: "legacy", keyResults: [{ id: "local", title: "New unzoned KR", dueAt: "2026-12-07 18:00:00" }] }));
      assert.equal(tracker.snapshot().goals.length, 2);
      assert.deepEqual(tracker.snapshot().goals[0], goal);
    } finally {
      await tracker.dispose();
      if (previousTimezone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimezone;
    }
  });

  it("rejects duplicate IDs and invalid metrics before mutating goal state", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();
    await tracker.saveGoal({ id: "goal", title: "Goal", description: "" });
    const original = tracker.snapshot();
    const invalidLists = [
      [{ id: "same", title: "One" }, { id: " same ", title: "Two" }],
      [{ title: "Non-finite", currentValue: Infinity }],
      [{ title: "Non-finite target", targetValue: NaN }],
      [{ title: "   " }],
      [{ title: "Invalid deadline", dueAt: "2026-02-30" }],
      [{ title: "Missing timezone", dueAt: "2026-12-07T18:00" }],
    ];
    for (const keyResults of invalidLists) {
      assert.equal(goalInputSchema.safeParse({ title: "Goal", keyResults }).success, false);
      assert.equal(goalPatchSchema.safeParse({ id: "goal", keyResults }).success, false);
      await assert.rejects(tracker.patchGoal({ id: "goal", title: "Must not change", keyResults }));
      assert.deepEqual(tracker.snapshot(), original);
      await assert.rejects(tracker.saveGoal({ id: "new", title: "Must not create", description: "", keyResults }));
      assert.deepEqual(tracker.snapshot(), original);
    }
    await assert.rejects(tracker.patchGoal({ id: "goal", title: "Invalid date", dueAt: "2026-12-07T18:00" }));
    assert.deepEqual(tracker.snapshot(), original);
    await assert.rejects(tracker.saveGoal({ id: "goal", title: "Invalid date", description: "", dueAt: "garbage" }));
    assert.deepEqual(tracker.snapshot(), original);
    await tracker.dispose();
  });

  it("persists all KR fields and defaults legacy goals without KRs to an empty list", async () => {
    const directory = await mkdtemp(join(tmpdir(), "paseo-kr-"));
    const file = join(directory, "goals.json");
    let store = await openGoalStore(directory);
    try {
      const tracker = new GoalTrackerEngine({ store, now: () => new Date("2026-12-07T08:00:00Z") });
      await tracker.initialize();
      await tracker.saveGoal({ id: "goal", title: "Goal", description: "", keyResults: [{ id: "metric", title: "用户数", kind: "metric", currentValue: 120, targetValue: 100, unit: "人", dueAt: "2026-12-08T09:00:00+08:00" }] });
      const expected = tracker.snapshot().goals[0];
      await tracker.dispose();
      await store.close();
      store = await openGoalStore(directory);
      const reopened = new GoalTrackerEngine({ store });
      await reopened.initialize();
      assert.deepEqual(reopened.snapshot().goals[0], expected);
      assert.match(reopened.formatGoalsReport(), /\[x\] KR 用户数 \(id: metric\) 120人 \/ target >= 100人 due:2026-12-08T09:00:00\+08:00/);
      await reopened.dispose();

      const { keyResults: _unused, ...legacyGoal } = expected;
      assert.deepEqual(goalSchema.parse(legacyGoal).keyResults, []);
      await writeFile(file, JSON.stringify({ version: 2, nextIssueNumber: 2, goals: [legacyGoal] }), "utf8");
      assert.deepEqual((await store.read())[0].keyResults, []);
    } finally {
      await store.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
