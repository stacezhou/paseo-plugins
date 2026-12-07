import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { openKernelStores } from "./store.ts";

describe("KernelStores", () => {
  it("initializes empty defaults, persists all 4 tables atomically, and enforces single-owner lock", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-mission-store-"));
    try {
      const stores = await openKernelStores(dir);
      const settings = await stores.settings.read();
      assert.equal(settings.version, 4);
      assert.equal(settings.autoApproveMissionTools, true);
      assert.deepEqual(await stores.goals.read(), []);
      assert.deepEqual(await stores.resources.read(), []);
      assert.deepEqual(await stores.operations.read(), []);

      // Second open while live PID holds state.lock must fail
      await assert.rejects(() => openKernelStores(dir), /Another Mission Control owner/);

      const now = "2026-12-07T00:00:00.000Z";
      await stores.settings.write({ version: 4, autoApproveMissionTools: false });
      await stores.resources.write([
        {
          id: "res-1",
          driverType: "generic",
          name: "测试环境",
          description: "",
          config: {},
          policy: {
            allowedModes: ["shared", "exclusive"],
            defaultMode: "shared",
            defaultLifetime: "transient",
            defaultAcquire: false,
            approval: { shared: "auto", exclusive: "manual", write: "disabled" },
          },
          items: [{ id: "item-1", name: "node-a", description: "" }],
          createdAt: now,
        },
      ]);
      await stores.goals.write([
        {
          id: "goal-1",
          title: "首个目标",
          intent: "验证持久化",
          priority: 1,
          dependencies: [],
          bindings: [{ resourceId: "res-1", itemId: "item-1" }],
          status: "queued",
          attempts: 0,
          blockReason: null,
          summary: null,
          checks: null,
          archivedAt: null,
          createdAt: now,
          updatedAt: now,
        },
      ]);
      await stores.operations.write([
        {
          id: "op-1",
          kind: "acquire",
          resourceId: "res-1",
          itemId: "item-1",
          ownerId: "goal-1",
          ownerLabel: "首个目标",
          ownerAgentId: null,
          reason: "测试申请",
          status: "active",
          mode: "shared",
          lifetime: "transient",
          createdAt: now,
        },
      ]);
      await stores.close();

      // Reclaim stale lock from dead PID and verify persisted records
      await writeFile(join(dir, "state.lock"), JSON.stringify({ pid: 999_999_999, token: "dead" }), "utf8");
      const reopened = await openKernelStores(dir);
      assert.equal((await reopened.settings.read()).autoApproveMissionTools, false);
      assert.equal((await reopened.resources.read())[0]?.id, "res-1");
      assert.equal((await reopened.goals.read())[0]?.id, "goal-1");
      assert.equal((await reopened.operations.read())[0]?.id, "op-1");
      await reopened.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
