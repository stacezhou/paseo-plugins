import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openGoalStore } from "./store.ts";

describe("GoalStore", () => {
  it("persists goals, issue counters, and labels atomically, enforces single-owner lock, and reclaims stale locks", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-goal-store-"));
    try {
      const store = await openGoalStore(dir);
      assert.deepEqual(await store.read(), []);
      assert.equal(await store.readNextIssueNumber?.(), 1);

      await assert.rejects(() => openGoalStore(dir), /Another Paseo Goal owner/);

      const now = "2026-12-07T00:00:00.000Z";
      await store.write(
        [
          {
            id: "g1",
            identifier: "G-1",
            title: "目标追踪雷达",
            description: "支持多层嵌套、跨 Host 会话与 Handoff 适配",
            status: "in_progress",
            priority: 2,
            labels: ["紧急", "infra"],
            progress: 40,
            keyResults: [],
            parentId: null,
            dependencies: [],
            tasks: [],
            taskAutoNudge: false,
            commentCount: 0,
            lastActivityAt: now,
            lastCommentPreview: null,
            openAttentions: [],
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
            excludedSessions: [],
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
              dismissedErrors: {},
            },
          },
        ],
        5,
      );
      await store.close();

      await writeFile(join(dir, "state.lock"), JSON.stringify({ pid: 999_999_999, token: "stale" }), "utf8");
      const reopened = await openGoalStore(dir);
      const goals = await reopened.read();
      assert.equal(goals.length, 1);
      assert.equal(goals[0].id, "g1");
      assert.equal(goals[0].identifier, "G-1");
      assert.deepEqual(goals[0].labels, ["紧急", "infra"]);
      assert.equal(goals[0].priority, 2);
      assert.equal(goals[0].dueAt, "2026-12-15");
      assert.equal(goals[0].sessions[0].serverId, "srv-mac");
      assert.equal(goals[0].activeMs, 60_000);
      assert.equal(await reopened.readNextIssueNumber?.(), 5);
      await reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("gracefully archives incompatible legacy goals.json and starts clean", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-goal-store-clean-"));
    try {
      await writeFile(join(dir, "goals.json"), JSON.stringify({ version: 1, goals: [{ bad: true }] }), "utf8");
      const store = await openGoalStore(dir);
      assert.deepEqual(await store.read(), []);
      const files = await readdir(dir);
      assert.equal(files.some((f) => f.startsWith("goals.json.old.")), true);
      await store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("persists, rewrites, and deletes per-goal JSONL timelines safely", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-goal-timeline-"));
    const now = "2026-12-07T00:00:00.000Z";
    try {
      const store = await openGoalStore(dir);
      try {
        assert.deepEqual(await store.readTimeline?.("g1"), []);
        await store.appendTimeline?.("g1", [
          {
            id: "act-1",
            goalId: "g1",
            kind: "activity",
            createdAt: now,
            actor: { kind: "human", label: "我" },
            event: { type: "created", origin: "manual" },
          },
          {
            id: "cmt-1",
            goalId: "g1",
            kind: "comment",
            createdAt: now,
            updatedAt: null,
            author: { kind: "human", label: "我" },
            body: "第一条评论\n- 支持多行",
          },
        ]);
        const loaded = (await store.readTimeline?.("g1")) ?? [];
        assert.equal(loaded.length, 2);
        assert.equal(loaded[1].kind, "comment");
        assert.equal(loaded[1].kind === "comment" ? loaded[1].body : "", "第一条评论\n- 支持多行");

        await store.writeTimeline?.("g1", [loaded[0]]);
        assert.equal((await store.readTimeline?.("g1"))?.length, 1);

        // Path-traversal characters are safely hashed inside timeline/.
        await store.appendTimeline?.("../escape", [
          {
            id: "act-safe",
            goalId: "../escape",
            kind: "activity",
            createdAt: now,
            actor: { kind: "system", label: "系统" },
            event: { type: "created", origin: "handoff" },
          },
        ]);
        assert.equal((await store.readTimeline?.("../escape"))?.length, 1);
        assert.equal((await readdir(dir)).includes("escape.jsonl"), false);

        await store.deleteTimeline?.("g1");
        assert.deepEqual(await store.readTimeline?.("g1"), []);
      } finally {
        await store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
