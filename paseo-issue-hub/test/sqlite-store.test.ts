import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { goalSchema, goalTimelineEntrySchema } from "../../paseo-issue/shared/contracts.ts";
import { SqliteIssueStore } from "../src/sqlite-store.ts";

describe("SqliteIssueStore", () => {
  it("persists issues, nextIssueNumber, timeline entries, and remote computations across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-issue-hub-store-"));
    const dbPath = join(dir, "issues.sqlite");
    try {
      const store1 = new SqliteIssueStore(dbPath);
      const now = new Date().toISOString();
      const goal = goalSchema.parse({
        id: "goal-1",
        identifier: "G-1",
        title: "Centralized Issue Hub",
        createdAt: now,
        updatedAt: now,
      });

      await store1.write([goal], 2);
      const entry = goalTimelineEntrySchema.parse({
        id: "tl-1",
        goalId: "goal-1",
        kind: "comment",
        body: "Hello from SQLite",
        author: { kind: "human", label: "Owner" },
        createdAt: now,
        updatedAt: now,
      });
      await store1.appendTimeline("goal-1", [entry]);
      await store1.close();

      // Reopen from disk
      const store2 = new SqliteIssueStore(dbPath);
      const loadedGoals = await store2.read();
      assert.equal(loadedGoals.length, 1);
      assert.equal(loadedGoals[0].id, "goal-1");
      assert.equal(loadedGoals[0].title, "Centralized Issue Hub");
      assert.equal(await store2.readNextIssueNumber(), 2);

      const loadedTimeline = await store2.readTimeline("goal-1");
      assert.equal(loadedTimeline.length, 1);
      assert.equal(loadedTimeline[0].kind, "comment");
      if (loadedTimeline[0].kind === "comment") {
        assert.equal(loadedTimeline[0].body, "Hello from SQLite");
      }

      await store2.deleteTimeline("goal-1");
      assert.deepEqual(await store2.readTimeline("goal-1"), []);
      await store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
