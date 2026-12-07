import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openGoalStore } from "./store.ts";

describe("GoalStore", () => {
  it("persists goals atomically, enforces single-owner lock, and reclaims stale locks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-goal-store-"));
    try {
      const store = await openGoalStore(dir);
      assert.deepEqual(await store.read(), []);

      await assert.rejects(() => openGoalStore(dir), /Another Paseo Goal owner/);

      const now = "2026-12-07T00:00:00.000Z";
      await store.write([
        {
          id: "g1",
          title: "目标追踪雷达",
          description: "支持多层嵌套、跨 Host 会话与 Handoff 适配",
          status: "in_progress",
          priority: "P0",
          progress: 40,
          keyResults: [],
          parentId: null,
          dependencies: [],
          tasks: [],
          taskAutoNudge: false,
          sessions: [
            {
              serverId: "srv-mac",
              hostLabel: "MacBook",
              agentId: "ag-1",
              workspaceId: "ws-1",
              workspaceName: "main",
              title: "Codex",
              provider: "codex",
              role: "primary",
              boundAt: now,
            },
          ],
          startAt: "2026-12-04",
          dueAt: "2026-12-15",
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          completedAt: null,
          activeMs: 60_000,
          archivedAt: null,
          origin: { kind: "manual" },
          recovery: {
            mode: "retry_errors",
            maxAttempts: 2,
            attempts: 0,
            lastAttemptAt: null,
            pendingCheck: null,
          },
        },
      ]);
      await store.close();

      await writeFile(join(dir, "state.lock"), JSON.stringify({ pid: 999_999_999, token: "stale" }), "utf8");
      const reopened = await openGoalStore(dir);
      const goals = await reopened.read();
      assert.equal(goals.length, 1);
      assert.equal(goals[0].id, "g1");
      assert.equal(goals[0].priority, "P0");
      assert.equal(goals[0].dueAt, "2026-12-15");
      assert.equal(goals[0].sessions[0].serverId, "srv-mac");
      assert.equal(goals[0].activeMs, 60_000);
      await reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gracefully archives incompatible legacy goals.json and starts clean", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-goal-store-clean-"));
    try {
      await writeFile(join(dir, "goals.json"), JSON.stringify({ version: 4, goals: [{ bad: true }] }), "utf8");
      const store = await openGoalStore(dir);
      assert.deepEqual(await store.read(), []);
      const files = await readdir(dir);
      assert.equal(files.some((f) => f.startsWith("goals.json.old.")), true);
      await store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("reads existing goals without priority as P2 without archiving or losing data", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-goal-store-priority-"));
    const now = "2026-12-07T00:00:00.000Z";
    try {
      await writeFile(join(dir, "goals.json"), JSON.stringify({
        version: 1,
        goals: [{ id: "legacy", title: "Existing goal", createdAt: now, updatedAt: now }],
      }), "utf8");
      const store = await openGoalStore(dir);
      try {
        const goals = await store.read();
        assert.equal(goals.length, 1);
        assert.equal(goals[0].priority, "P2");
        assert.equal(goals[0].title, "Existing goal");
        assert.deepEqual(goals[0].tasks, []);
        assert.equal(goals[0].taskAutoNudge, false);
        await store.write(goals);
        assert.equal((await store.read())[0].priority, "P2");
        assert.equal((await readdir(dir)).some((f) => f.startsWith("goals.json.old.")), false);
      } finally {
        await store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
