import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { goalSchema, goalTimelineEntrySchema } from "../shared/contracts.ts";
import { openSqliteIssueStore, SqliteIssueStore } from "./sqlite-store.ts";

describe("SqliteIssueStore (local + hub unified storage)", () => {
  it("performs incremental upserts, reorders, and deletes across restarts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "paseo-issue-sqlite-"));
    const dbPath = join(dir, "issues.sqlite");
    try {
      const now = new Date().toISOString();
      const g1 = goalSchema.parse({ id: "g1", identifier: "G-1", title: "First", createdAt: now, updatedAt: now });
      const g2 = goalSchema.parse({ id: "g2", identifier: "G-2", title: "Second", createdAt: now, updatedAt: now });

      const store1 = new SqliteIssueStore(dbPath);
      await store1.write([g1, g2], 3);

      // Update only g2 and reorder [g2, g1]
      const g2Updated = { ...g2, title: "Second Edited" };
      await store1.write([g2Updated, g1], 3);

      // Delete g1
      await store1.write([g2Updated], 3);
      await store1.close();

      const store2 = new SqliteIssueStore(dbPath);
      const loaded = await store2.read();
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].id, "g2");
      assert.equal(loaded[0].title, "Second Edited");
      assert.equal(await store2.readNextIssueNumber(), 3);
      await store2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("auto-imports legacy paseo-goal/goals.json and timeline/*.jsonl once without deleting backups", async () => {
    const home = mkdtempSync(join(tmpdir(), "paseo-issue-migrate-"));
    try {
      const legacyDir = join(home, "paseo-goal");
      const timelineDir = join(legacyDir, "timeline");
      mkdirSync(timelineDir, { recursive: true });

      const now = new Date().toISOString();
      const g1 = goalSchema.parse({
        id: "goal-legacy-1",
        identifier: "G-16",
        title: "Legacy issue from paseo-goal",
        createdAt: now,
        updatedAt: now,
      });
      writeFileSync(
        join(legacyDir, "goals.json"),
        JSON.stringify({ version: 2, nextIssueNumber: 17, goals: [g1] }),
        "utf8",
      );
      const entry = goalTimelineEntrySchema.parse({
        id: "tl-legacy-1",
        goalId: "goal-legacy-1",
        kind: "comment",
        body: "Migrated comment",
        author: { kind: "human", label: "Owner" },
        createdAt: now,
        updatedAt: now,
      });
      writeFileSync(join(timelineDir, "goal-legacy-1.jsonl"), `${JSON.stringify(entry)}\n`, "utf8");

      const issueDir = join(home, "paseo-issue");
      const store = await openSqliteIssueStore(issueDir);
      const goals = await store.read();
      assert.equal(goals.length, 1);
      assert.equal(goals[0].identifier, "G-16");
      assert.equal(await store.readNextIssueNumber(), 17);

      const tl = await store.readTimeline("goal-legacy-1");
      assert.equal(tl.length, 1);
      assert.equal(tl[0].kind, "comment");

      // Legacy backup remains untouched
      assert.equal(existsSync(join(legacyDir, "goals.json")), true);

      // Deleting all goals and reopening should NOT re-import legacy JSON
      await store.write([], 17);
      await store.close();

      const reopened = await openSqliteIssueStore(issueDir);
      assert.deepEqual(await reopened.read(), []);
      await reopened.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
