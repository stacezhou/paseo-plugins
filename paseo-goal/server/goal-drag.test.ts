import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalSchema, type Goal } from "../shared/contracts.ts";
import { resolveGoalDrop } from "../client/goal-drag.ts";
import { goalKey } from "../client/fleet-store.ts";

const key = (id: string) => goalKey("host", id);

function goal(id: string, patch: Partial<Goal> = {}): Goal {
  return goalSchema.parse({ id: key(id), title: id, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z", ...patch, ...(patch.parentId ? { parentId: key(patch.parentId) } : {}), ...(patch.dependencies ? { dependencies: patch.dependencies.map(key) } : {}) });
}

describe("goal drag relationships", () => {
  it("reparents the dragged goal and detaches children to the root", () => {
    const goals = [goal("a", { parentId: "old", dependencies: ["c"] }), goal("b"), goal("c"), goal("old")];
    const nested = resolveGoalDrop(goals, key("a"), key("b"), false);
    assert.equal(nested.kind, "change");
    if (nested.kind === "change") assert.deepEqual(nested.patch, { id: key("a"), parentId: key("b") });
    const detached = resolveGoalDrop(goals, key("a"), null, false);
    assert.equal(detached.kind, "change");
    if (detached.kind === "change") assert.deepEqual(detached.patch, { id: key("a"), parentId: null });
  });

  it("Ctrl drop adds A depends on B, preserving existing dependencies and hierarchy", () => {
    const goals = [goal("a", { parentId: "old", dependencies: ["c"] }), goal("b"), goal("c"), goal("old")];
    const result = resolveGoalDrop(goals, key("a"), key("b"), true);
    assert.equal(result.kind, "change");
    if (result.kind === "change") assert.deepEqual(result.patch, { id: key("a"), dependencies: [key("c"), key("b")] });
    assert.deepEqual(goals[0].dependencies, [key("c")]);
    assert.equal(goals[0].parentId, key("old"));
  });

  it("rejects self-drops, descendant parents, dependency cycles, and Ctrl root drops", () => {
    const goals = [goal("a"), goal("b", { parentId: "a", dependencies: ["c"] }), goal("c", { dependencies: ["a"] })];
    assert.equal(resolveGoalDrop(goals, key("a"), key("a"), false).kind, "invalid");
    assert.equal(resolveGoalDrop(goals, key("a"), key("a"), true).kind, "invalid");
    assert.equal(resolveGoalDrop(goals, key("a"), key("b"), false).kind, "invalid");
    assert.equal(resolveGoalDrop(goals, key("a"), key("b"), true).kind, "invalid");
    assert.equal(resolveGoalDrop(goals, key("a"), null, true).kind, "invalid");
  });

  it("rejects cross-host relationships even when local goal IDs match", () => {
    const a = goal("a");
    const other = { ...goal("a"), id: goalKey("other-host", "a") };
    for (const dependency of [false, true]) {
      const result = resolveGoalDrop([a, other], a.id, other.id, dependency);
      assert.equal(result.kind, "invalid");
      assert.match(result.message, /同一主机/);
    }
  });

  it("treats existing parents and dependencies as no-ops", () => {
    const goals = [goal("a", { parentId: "b", dependencies: ["b"] }), goal("b")];
    assert.equal(resolveGoalDrop(goals, key("a"), key("b"), false).kind, "noop");
    assert.equal(resolveGoalDrop(goals, key("a"), key("b"), true).kind, "noop");
    assert.equal(resolveGoalDrop(goals, key("b"), null, false).kind, "noop");
  });

  it("rejects archived or vanished sources and targets using the latest snapshot", () => {
    const goals = [goal("a"), goal("archived", { archivedAt: "2026-12-07T00:00:00Z" })];
    for (const dependency of [false, true]) {
      assert.equal(resolveGoalDrop(goals, key("a"), key("archived"), dependency).kind, "invalid");
      assert.equal(resolveGoalDrop(goals, key("archived"), key("a"), dependency).kind, "invalid");
      assert.equal(resolveGoalDrop(goals, key("missing"), key("a"), dependency).kind, "invalid");
      assert.equal(resolveGoalDrop(goals, key("a"), key("missing"), dependency).kind, "invalid");
    }
  });
});
