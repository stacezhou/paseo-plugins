import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { MissionKernel } from "../kernel.ts";
import type { PaseoAgentAdapter } from "../paseo-client.ts";
import { defaultSettings, MemoryJsonStore } from "../store.ts";
import { DriverRegistry } from "./registry.ts";

function noopAdapter(): PaseoAgentAdapter {
  return {
    createWorktree: async () => ({ workspaceId: "ws", worktreePath: "/tmp/wt" }),
    createLocalWorkspace: async ({ cwd }) => ({ workspaceId: "ws", cwd }),
    runInWorkspace: async () => ({ agentId: "ag" }),
    sendPrompt: async () => undefined,
    inspectAgent: async () => "running",
    approveAllowlistedPermissions: async () => false,
    stopAgent: async () => undefined,
    openStudioSession: async () => ({ workspaceId: "ws-studio", agentId: "ag-studio" }),
  };
}

describe("External ResourceDriver plugin loader", () => {
  it("loads custom .mjs ResourceDriver plugins dynamically, tolerates broken files, and executes full acquire/write/release lifecycle", async () => {
    const dir = await mkdtemp(join(tmpdir(), "paseo-mission-ext-driver-"));
    try {
      // Valid external custom driver: k8s-namespace
      await writeFile(
        join(dir, "k8s-namespace.mjs"),
        `
export default {
  type: "k8s-namespace",
  label: "K8s 命名空间",
  description: "外部自定义插件：分配测试命名空间并在写入时发布镜像。",
  acquireOrder: 40,
  defaultPolicy: {
    allowedModes: ["shared", "exclusive"],
    defaultMode: "shared",
    defaultLifetime: "transient",
    defaultAcquire: false,
    approval: { shared: "auto", exclusive: "manual", write: "manual" },
  },
  async onAcquire({ item }) {
    return {
      grantState: { namespace: item.name, acquired: true },
      context: { env: { K8S_NAMESPACE: item.name }, promptHints: ["Use namespace " + item.name] },
    };
  },
  async previewWrite({ item, payload }) {
    return {
      opId: "preview",
      driverType: "k8s-namespace",
      summary: "Deploy " + (payload.image || "latest") + " to " + (item?.name || "default"),
      details: { image: payload.image || "latest" },
      warnings: [],
      canApply: true,
    };
  },
  async applyWrite({ item, payload }) {
    return { deployedImage: payload.image || "latest", namespace: item?.name || "default" };
  },
};
`,
        "utf8",
      );

      // Invalid plugin file to verify graceful error collection without crashing built-ins
      await writeFile(join(dir, "broken.mjs"), `export default { notADriver: true };`, "utf8");

      const registry = new DriverRegistry();
      const result = await registry.loadExternalDirectory(dir);
      assert.deepEqual(result.loaded, ["k8s-namespace"]);
      assert.equal(result.errors.length, 1);
      assert.match(result.errors[0], /broken\.mjs/);

      const info = registry.listInfo().find((d) => d.type === "k8s-namespace");
      assert.equal(info?.external, true);
      assert.equal(info?.label, "K8s 命名空间");

      // Mount a resource with the external driver and exercise acquire -> previewWrite -> approve(applyWrite) -> release
      let seq = 0;
      const kernel = new MissionKernel({
        stores: {
          settings: new MemoryJsonStore(defaultSettings()),
          goals: new MemoryJsonStore([]),
          resources: new MemoryJsonStore([]),
          operations: new MemoryJsonStore([]),
          close: async () => undefined,
        },
        adapter: noopAdapter(),
        registry,
        id: () => `id-${++seq}`,
      });
      await kernel.initialize();

      const snap1 = await kernel.saveResource({
        driverType: "k8s-namespace",
        name: "预发集群",
        description: "外部插件资源",
        config: {},
        items: [{ id: "ns-staging", name: "staging-a", description: "" }],
      });
      const resId = snap1.resources[0].id;

      // Auto-approved shared acquire
      const { operation: acq } = await kernel.submitOperation({
        kind: "acquire",
        resourceId: resId,
        itemId: "ns-staging",
        ownerId: "user-1",
        ownerLabel: "部署助手",
        ownerAgentId: null,
        reason: "预发联调",
      });
      assert.equal(acq.status, "active");
      assert.equal(acq.grantContext?.env?.K8S_NAMESPACE, "staging-a");

      // Manual write -> preview -> approve
      const { operation: writeOp } = await kernel.submitOperation({
        kind: "write",
        resourceId: resId,
        itemId: "ns-staging",
        ownerId: "user-1",
        ownerLabel: "部署助手",
        ownerAgentId: null,
        sourceHandleId: acq.id,
        reason: "发布新镜像",
        writePayload: { image: "app:v4.0" },
      });
      assert.equal(writeOp.status, "pending");

      const preview = await kernel.previewWriteOperation(writeOp.id);
      assert.equal(preview.driverType, "k8s-namespace");
      assert.match(preview.summary, /app:v4\.0/);

      const snapApplied = await kernel.decideOperation({
        opId: writeOp.id,
        decision: "approve",
        decidedBy: "human",
      });
      const appliedOp = snapApplied.operations.find((o) => o.id === writeOp.id);
      assert.equal(appliedOp?.status, "applied");
      assert.equal(appliedOp?.writeResult?.deployedImage, "app:v4.0");

      const snapReleased = await kernel.releaseOperation(acq.id);
      assert.equal(snapReleased.operations.find((o) => o.id === acq.id)?.status, "released");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
