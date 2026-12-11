import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { goalInputSchema, goalPatchSchema, goalSchema } from "../shared/contracts.ts";
import { ISSUE_PRIORITIES } from "../shared/priority.ts";
import { MemoryGoalStore, openGoalStore } from "./store.ts";
import { GoalTrackerEngine } from "./tracker.ts";

describe("issue priority", () => {
  it("loads legacy issues without assigning a priority and preserves them on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-priority-legacy-"));
    const legacy = {
      id: "legacy", identifier: "G-1", title: "Legacy issue",
      createdAt: "2026-12-10T00:00:00Z", updatedAt: "2026-12-10T00:00:00Z",
    };
    assert.equal(goalSchema.parse(legacy).priority, 0);
    await writeFile(join(dir, "goals.json"), JSON.stringify({ version: 2, goals: [legacy] }));
    const store = await openGoalStore(dir);
    try {
      const goals = await store.read();
      assert.equal(goals.length, 1);
      assert.equal(goals[0].priority, 0);
      await store.write(goals);
      assert.equal((await store.read())[0].priority, 0);
    } finally {
      await store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("creates, changes, clears and reloads priorities while omitted fields preserve the value", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();
    try {
      await tracker.saveGoal({ id: "one", title: "One", description: "", priority: 2 });
      await tracker.saveGoal({ id: "two", title: "Two", description: "" });
      assert.deepEqual(tracker.snapshot().goals.map((goal) => goal.priority), [2, 0]);
      await tracker.patchGoal({ id: "G-1", priority: 1 });
      await tracker.saveGoal({ id: "G-1", title: "Updated", description: "" });
      await tracker.patchGoal({ id: "one", labels: ["bug"] });
      assert.equal((await store.read())[0].priority, 1);
      assert.match(tracker.formatGoalsReport(), /priority:1\(紧急\)/);

      const prioritizedReload = new GoalTrackerEngine({ store });
      await prioritizedReload.initialize();
      try {
        assert.equal(prioritizedReload.snapshot().goals[0].priority, 1);
      } finally {
        await prioritizedReload.dispose();
      }

      await tracker.saveGoal({ id: "one", title: "Updated", description: "", priority: 4 });
      await tracker.patchGoal({ id: "one", priority: 0 });
      await tracker.patchGoal({ id: "one", priority: 0 });
      const priorityEvents = (await store.readTimeline("one"))
        .filter((entry) => entry.kind === "activity" && entry.event.type === "priority_changed")
        .map((entry) => entry.kind === "activity" ? entry.event : null);
      assert.deepEqual(priorityEvents, [
        { type: "priority_changed", from: 2, to: 1 },
        { type: "priority_changed", from: 1, to: 4 },
        { type: "priority_changed", from: 4, to: 0 },
      ]);
      const reopened = new GoalTrackerEngine({ store });
      await reopened.initialize();
      try {
        assert.equal(reopened.snapshot().goals[0].priority, 0);
      } finally {
        await reopened.dispose();
      }
    } finally {
      await tracker.dispose();
    }
  });

  it("rejects invalid priorities at contracts and before engine mutations", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();
    try {
      await tracker.saveGoal({ id: "one", title: "Original", description: "", priority: 2 });
      for (const priority of [-1, 5, 1.5, Number.NaN, Infinity]) {
        assert.equal(goalInputSchema.safeParse({ title: "Issue", priority }).success, false);
        assert.equal(goalPatchSchema.safeParse({ id: "one", priority }).success, false);
        await assert.rejects(tracker.patchGoal({ id: "one", title: "Invalid patch", priority }));
        await assert.rejects(tracker.saveGoal({ id: "one", title: "Invalid save", description: "", priority }));
        await assert.rejects(tracker.saveGoal({ id: "invalid", title: "Invalid creation", description: "", priority }));
        assert.equal(tracker.snapshot().goals.length, 1);
        assert.equal(tracker.snapshot().goals[0].title, "Original");
        assert.equal(tracker.snapshot().goals[0].priority, 2);
      }
      assert.deepEqual(ISSUE_PRIORITIES.map(({ value }) => value), [0, 1, 2, 3, 4]);
      for (const { value } of ISSUE_PRIORITIES) {
        assert.equal(goalInputSchema.safeParse({ title: "Issue", priority: value }).success, true);
      }
    } finally {
      await tracker.dispose();
    }
  });
});
