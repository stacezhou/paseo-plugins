import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
  buildAgentGoalBindingPatch,
  buildAgentGoalUnbindPatch,
  buildWorkspacePendingBindingPatch,
  GOAL_ID_METADATA_KEY,
  GOAL_LABEL_METADATA_KEY,
  HUB_SERVER_ID_METADATA_KEY,
  PENDING_BIND_METADATA_KEY,
  WORKSPACE_PENDING_BIND_METADATA_KEY,
} from "../shared/binding-metadata.ts";
import { FleetBridge, type PaseoApi } from "./fleet.ts";
import { registerTrackerHooks } from "./hooks.ts";
import { openGoalStore } from "./store.ts";
import { GoalTrackerEngine } from "./tracker.ts";

function makeTempDir(): string {
  return mkdtempSync(join(tmpdir(), "paseo-goal-bind-"));
}

function createFakeServer() {
  const hooks = new Map<string, (payload: any, context: any) => Promise<any>>();
  return {
    hooks,
    server: {
      addHook(name: string, handler: (payload: any, context: any) => Promise<any>) {
        hooks.set(name, handler);
        return () => hooks.delete(name);
      },
    } as any,
  };
}

function createMockPaseo(options: {
  selfServerId: string;
  selfLabel?: string;
  localAgents?: Array<{
    id: string;
    workspaceId: string | null;
    title: string | null;
    provider: string;
    status: string;
    metadata: Record<string, unknown>;
  }>;
  workspaces?: Record<string, { id: string; metadata: Record<string, unknown> }>;
  agentMetadataWrites?: Array<{ agentId: string; patch: Record<string, unknown> }>;
  workspaceMetadataWrites?: Array<{ workspaceId: string; patch: Record<string, unknown> }>;
  remoteHosts?: Array<{
    serverId: string;
    label: string;
    agents: Array<{
      id: string;
      workspaceId: string | null;
      title: string | null;
      provider: string;
      status: string;
      metadata: Record<string, unknown>;
    }>;
    agentMetadataWrites?: Array<{ agentId: string; patch: Record<string, unknown> }>;
  }>;
}): PaseoApi {
  const localAgents = options.localAgents ?? [];
  const workspaces = options.workspaces ?? {};
  const agentMetadataWrites = options.agentMetadataWrites ?? [];
  const workspaceMetadataWrites = options.workspaceMetadataWrites ?? [];
  const remoteHosts = options.remoteHosts ?? [];

  const makeRemoteClient = (host: (typeof remoteHosts)[number]) => ({
    workspaces: { list: async () => ({ entries: [] }) },
    agents: {
      list: async () => ({
        entries: host.agents.map((ag) => ({
          agent: {
            id: ag.id,
            workspaceId: ag.workspaceId,
            title: ag.title,
            provider: ag.provider,
            status: ag.status,
            metadata: ag.metadata,
            labels: {},
            background: false,
          },
        })),
      }),
      ref: (agentId: string) => ({
        setMetadata: async (patch: Record<string, unknown>) => {
          host.agentMetadataWrites?.push({ agentId, patch });
          const target = host.agents.find((a) => a.id === agentId);
          if (target) {
            target.metadata = { ...target.metadata, ...patch };
            for (const [k, v] of Object.entries(target.metadata)) {
              if (v === null) delete target.metadata[k];
            }
          }
        },
      }),
    },
  });

  return {
    hosts: {
      list: async () => ({
        self: { serverId: options.selfServerId, label: options.selfLabel ?? options.selfServerId },
        hosts: remoteHosts.map((h) => ({ serverId: h.serverId, label: h.label, status: "online" })),
      }),
      client: (serverId: string) => {
        const host = remoteHosts.find((h) => h.serverId === serverId);
        if (!host) throw new Error(`Unknown host ${serverId}`);
        return makeRemoteClient(host);
      },
    },
    workspaces: {
      list: async () => ({ entries: Object.values(workspaces) }),
      ref: (workspaceId: string) => ({
        refresh: async () => workspaces[workspaceId] ?? null,
        setMetadata: async (patch: Record<string, unknown>) => {
          workspaceMetadataWrites.push({ workspaceId, patch });
          if (workspaces[workspaceId]) {
            workspaces[workspaceId].metadata = { ...workspaces[workspaceId].metadata, ...patch };
            for (const [k, v] of Object.entries(workspaces[workspaceId].metadata)) {
              if (v === null) delete workspaces[workspaceId].metadata[k];
            }
          }
        },
      }),
    },
    agents: {
      list: async () => ({
        entries: localAgents.map((ag) => ({
          agent: {
            id: ag.id,
            workspaceId: ag.workspaceId,
            title: ag.title,
            provider: ag.provider,
            status: ag.status,
            metadata: ag.metadata,
            labels: {},
            background: false,
          },
        })),
      }),
      ref: (agentId: string) => ({
        setMetadata: async (patch: Record<string, unknown>) => {
          agentMetadataWrites.push({ agentId, patch });
          const target = localAgents.find((a) => a.id === agentId);
          if (target) {
            target.metadata = { ...target.metadata, ...patch };
            for (const [k, v] of Object.entries(target.metadata)) {
              if (v === null) delete target.metadata[k];
            }
          }
        },
      }),
    },
  } as unknown as PaseoApi;
}

describe("new agent & new workspace issue binding", () => {
  it("auto-binds a draft agent on agent.open.before (create), injects goal prompt, and never resurrects after unbind", async () => {
    const dir = makeTempDir();
    try {
      const store = await openGoalStore(dir);
      const fleet = new FleetBridge();
      const tracker = new GoalTrackerEngine({ store, fleet });
      await tracker.initialize();
      const saved = await tracker.saveGoal({ title: "修复登录态失效", description: "" });
      const goal = saved.goals[0];

      const agentWrites: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
      const paseo = createMockPaseo({ selfServerId: "host-a", selfLabel: "MacBook", agentMetadataWrites: agentWrites });
      fleet.setLocalPaseo(paseo);

      const { hooks, server } = createFakeServer();
      const cleanup = registerTrackerHooks(server, { getTracker: async () => tracker, fleet });

      const draftMeta = buildAgentGoalBindingPatch({
        goalId: goal.id,
        hubServerId: "host-a",
        label: `${goal.identifier} ${goal.title}`,
      });

      const openHook = hooks.get("agent.open.before")!;
      const openResult = await openHook(
        {
          request: {
            agentId: "agent-draft-1",
            workspaceId: "ws-1",
            provider: "codex",
            cwd: "/tmp/repo",
            reason: "create",
            purpose: "interactive",
            title: "登录排查",
            background: false,
            labels: {},
            metadata: draftMeta,
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo },
      );

      assert.equal(tracker.findGoalsForSession("host-a", "agent-draft-1").length, 1);
      assert.ok(
        openResult.appendSystemPrompt.some((p: string) => p.includes("## Bound Paseo Issues") && p.includes("修复登录态失效")),
      );

      // Flush non-blocking setAgentGoalMetadata microtask
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(
        agentWrites.some(
          (w) =>
            w.agentId === "agent-draft-1" &&
            w.patch[GOAL_ID_METADATA_KEY] === goal.id &&
            w.patch[PENDING_BIND_METADATA_KEY] === null,
        ),
      );

      // Unbind and reopen with reason="resume" -> must NOT re-bind even if stale metadata remained.
      await tracker.unbindSession(goal.id, "agent-draft-1", "host-a");
      assert.equal(tracker.findGoalsForSession("host-a", "agent-draft-1").length, 0);

      const resumeResult = await openHook(
        {
          request: {
            agentId: "agent-draft-1",
            workspaceId: "ws-1",
            provider: "codex",
            cwd: "/tmp/repo",
            reason: "resume",
            purpose: "interactive",
            title: "登录排查",
            background: false,
            labels: {},
            metadata: draftMeta,
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo },
      );
      assert.equal(tracker.findGoalsForSession("host-a", "agent-draft-1").length, 0);
      assert.ok(!resumeResult.appendSystemPrompt.some((p: string) => p.includes("## Bound Paseo Issues")));

      cleanup();
      await tracker.dispose();
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("binds only the first interactive agent from New workspace metadata (even if open beats workspace.create.after) and skips background/second agents", async () => {
    const dir = makeTempDir();
    try {
      const store = await openGoalStore(dir);
      const fleet = new FleetBridge();
      const tracker = new GoalTrackerEngine({ store, fleet });
      await tracker.initialize();
      const saved = await tracker.saveGoal({ title: "重构 worktree 选择器", description: "" });
      const goal = saved.goals[0];

      const wsPatch = buildWorkspacePendingBindingPatch(
        { goalId: goal.id, hubServerId: "host-a", label: `${goal.identifier} ${goal.title}` },
        "nonce-1",
      );
      const workspaceWrites: Array<{ workspaceId: string; patch: Record<string, unknown> }> = [];
      const paseo = createMockPaseo({
        selfServerId: "host-a",
        selfLabel: "MacBook",
        workspaces: { "ws-new": { id: "ws-new", metadata: { ...wsPatch } } },
        workspaceMetadataWrites: workspaceWrites,
      });
      fleet.setLocalPaseo(paseo);

      const { hooks, server } = createFakeServer();
      const cleanup = registerTrackerHooks(server, { getTracker: async () => tracker, fleet });
      const openHook = hooks.get("agent.open.before")!;

      // Background agent must NOT steal the pending workspace binding.
      await openHook(
        {
          request: {
            agentId: "agent-bg",
            workspaceId: "ws-new",
            provider: "codex",
            cwd: "/tmp/repo",
            reason: "create",
            purpose: "interactive",
            title: "helper",
            background: true,
            labels: {},
            metadata: {},
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo },
      );
      assert.equal(tracker.findGoalsForSession("host-a", "agent-bg").length, 0);

      // First interactive agent opens before workspace.create.after -> falls back to workspaces.ref().refresh() and binds!
      const firstOpen = await openHook(
        {
          request: {
            agentId: "agent-first",
            workspaceId: "ws-new",
            provider: "codex",
            cwd: "/tmp/repo",
            reason: "create",
            purpose: "interactive",
            title: "主会话",
            background: false,
            labels: {},
            metadata: {},
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo },
      );
      assert.equal(tracker.findGoalsForSession("host-a", "agent-first").length, 1);
      assert.ok(firstOpen.appendSystemPrompt.some((p: string) => p.includes("重构 worktree 选择器")));

      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(
        workspaceWrites.some(
          (w) => w.workspaceId === "ws-new" && w.patch[WORKSPACE_PENDING_BIND_METADATA_KEY] === null,
        ),
      );

      // Late workspace.create.after carrying the already-consumed nonce must not re-arm binding for a 2nd agent.
      await hooks.get("workspace.create.after")!({ workspace: { id: "ws-new", metadata: wsPatch } }, { paseo });

      await openHook(
        {
          request: {
            agentId: "agent-second",
            workspaceId: "ws-new",
            provider: "codex",
            cwd: "/tmp/repo",
            reason: "create",
            purpose: "interactive",
            title: "第二个会话",
            background: false,
            labels: {},
            metadata: {},
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo },
      );
      assert.equal(tracker.findGoalsForSession("host-a", "agent-second").length, 0);

      cleanup();
      await tracker.dispose();
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not fail agent creation when the selected goal was deleted", async () => {
    const dir = makeTempDir();
    try {
      const store = await openGoalStore(dir);
      const fleet = new FleetBridge();
      const tracker = new GoalTrackerEngine({ store, fleet });
      await tracker.initialize();

      const paseo = createMockPaseo({ selfServerId: "host-a" });
      fleet.setLocalPaseo(paseo);

      const { hooks, server } = createFakeServer();
      const cleanup = registerTrackerHooks(server, { getTracker: async () => tracker, fleet });

      const result = await hooks.get("agent.open.before")!(
        {
          request: {
            agentId: "agent-missing-goal",
            workspaceId: "ws-1",
            provider: "codex",
            cwd: "/tmp/repo",
            reason: "create",
            purpose: "interactive",
            title: "test",
            background: false,
            labels: {},
            metadata: buildAgentGoalBindingPatch({
              goalId: "deleted-goal-id",
              hubServerId: "host-a",
              label: "G-999 Deleted",
            }),
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo },
      );

      assert.ok(result);
      assert.equal(tracker.findGoalsForSession("host-a", "agent-missing-goal").length, 0);

      cleanup();
      await tracker.dispose();
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("propagates cross-host workspace binding to worker agent metadata and binds on Hub syncFleet", async () => {
    const hubDir = makeTempDir();
    const workerDir = makeTempDir();
    try {
      // 1. Worker host receives New workspace binding targeting a Hub goal.
      const workerStore = await openGoalStore(workerDir);
      const workerFleet = new FleetBridge();
      const workerTracker = new GoalTrackerEngine({ store: workerStore, fleet: workerFleet });
      await workerTracker.initialize();

      const hubStore = await openGoalStore(hubDir);
      const hubFleet = new FleetBridge();
      const hubTracker = new GoalTrackerEngine({ store: hubStore, fleet: hubFleet });
      await hubTracker.initialize();
      const saved = await hubTracker.saveGoal({ title: "跨主机任务绑定", description: "" });
      const hubGoal = saved.goals[0];

      const workerAgentWrites: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
      const wsPatch = buildWorkspacePendingBindingPatch(
        { goalId: hubGoal.id, hubServerId: "hub-1", label: `${hubGoal.identifier} ${hubGoal.title}` },
        "remote-nonce",
      );
      const workerPaseo = createMockPaseo({
        selfServerId: "worker-1",
        selfLabel: "Worker",
        workspaces: { "ws-worker": { id: "ws-worker", metadata: { ...wsPatch } } },
        agentMetadataWrites: workerAgentWrites,
      });
      workerFleet.setLocalPaseo(workerPaseo);

      const { hooks: workerHooks, server: workerServer } = createFakeServer();
      const workerCleanup = registerTrackerHooks(workerServer, {
        getTracker: async () => workerTracker,
        fleet: workerFleet,
      });

      await workerHooks.get("workspace.create.after")!(
        { workspace: { id: "ws-worker", metadata: wsPatch } },
        { paseo: workerPaseo },
      );
      await workerHooks.get("agent.open.before")!(
        {
          request: {
            agentId: "remote-agent-1",
            workspaceId: "ws-worker",
            provider: "codex",
            cwd: "/tmp/repo",
            reason: "create",
            purpose: "interactive",
            title: "远端执行",
            background: false,
            labels: {},
            metadata: {},
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: workerPaseo },
      );

      await new Promise((resolve) => setTimeout(resolve, 10));
      const propagated = workerAgentWrites.find((w) => w.agentId === "remote-agent-1");
      assert.ok(propagated);
      assert.equal(propagated.patch[GOAL_ID_METADATA_KEY], hubGoal.id);
      assert.equal(propagated.patch[HUB_SERVER_ID_METADATA_KEY], "hub-1");
      assert.equal(
        (propagated.patch[PENDING_BIND_METADATA_KEY] as { action?: string } | null)?.action,
        "bind",
      );

      // 2. Hub discovers the worker agent via syncFleet and auto-binds it once, clearing pendingBind.
      const remoteWrites: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
      const hubPaseo = createMockPaseo({
        selfServerId: "hub-1",
        selfLabel: "Hub",
        remoteHosts: [
          {
            serverId: "worker-1",
            label: "Worker",
            agents: [
              {
                id: "remote-agent-1",
                workspaceId: "ws-worker",
                title: "远端执行",
                provider: "codex",
                status: "running",
                metadata: { ...propagated.patch },
              },
            ],
            agentMetadataWrites: remoteWrites,
          },
        ],
      });
      hubFleet.setLocalPaseo(hubPaseo);

      await hubTracker.syncFleet(hubPaseo);
      assert.equal(hubTracker.findGoalsForSession("worker-1", "remote-agent-1").length, 1);

      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.ok(
        remoteWrites.some(
          (w) =>
            w.agentId === "remote-agent-1" &&
            w.patch[GOAL_ID_METADATA_KEY] === hubGoal.id &&
            w.patch[PENDING_BIND_METADATA_KEY] === null,
        ),
      );

      // Unbinding on Hub must not re-bind on subsequent syncFleet calls.
      await hubTracker.unbindSession(hubGoal.id, "remote-agent-1", "worker-1");
      await hubTracker.syncFleet(hubPaseo);
      assert.equal(hubTracker.findGoalsForSession("worker-1", "remote-agent-1").length, 0);

      workerCleanup();
      await workerTracker.dispose();
      await workerStore.close();
      await hubTracker.dispose();
      await hubStore.close();
    } finally {
      rmSync(hubDir, { recursive: true, force: true });
      rmSync(workerDir, { recursive: true, force: true });
    }
  });

  it("supports live switching, unbinding, re-binding, and metadata backfill on existing running agents", async () => {
    const dir = makeTempDir();
    try {
      const store = await openGoalStore(dir);
      const fleet = new FleetBridge();
      const tracker = new GoalTrackerEngine({ store, fleet });
      await tracker.initialize();
      const snap1 = await tracker.saveGoal({ title: "目标 A", description: "" });
      const goalA = snap1.goals[0];
      const snap2 = await tracker.saveGoal({ title: "目标 B", description: "" });
      const goalB = snap2.goals[1];

      const liveAgent = {
        id: "agent-live-1",
        workspaceId: "ws-1",
        title: "持续对话",
        provider: "codex",
        status: "idle",
        metadata: {} as Record<string, unknown>,
      };
      const writes: Array<{ agentId: string; patch: Record<string, unknown> }> = [];
      const paseo = createMockPaseo({
        selfServerId: "host-a",
        selfLabel: "MacBook",
        localAgents: [liveAgent],
        agentMetadataWrites: writes,
      });
      fleet.setLocalPaseo(paseo);

      // 1. Backfill metadata for an already-bound agent missing metadata.
      await tracker.bindSession({ goalId: goalA.id, serverId: "host-a", agentId: "agent-live-1" });
      await new Promise((resolve) => setTimeout(resolve, 10));
      liveAgent.metadata = {}; // Simulate legacy agent created before metadata existed
      await tracker.syncFleet(paseo);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(liveAgent.metadata[GOAL_ID_METADATA_KEY], goalA.id);
      assert.equal(liveAgent.metadata[GOAL_LABEL_METADATA_KEY], `${goalA.identifier} 目标 A`);

      // 2. Switch from Goal A -> Goal B via composer metadata patch.
      Object.assign(
        liveAgent.metadata,
        buildAgentGoalBindingPatch(
          { goalId: goalB.id, hubServerId: "host-a", label: `${goalB.identifier} 目标 B` },
          { previous: { goalId: goalA.id, hubServerId: "host-a" } },
        ),
      );
      await tracker.syncFleet(paseo);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(
        tracker.findGoalsForSession("host-a", "agent-live-1").map((g) => g.id),
        [goalB.id],
      );
      assert.equal(liveAgent.metadata[GOAL_ID_METADATA_KEY], goalB.id);
      assert.equal(liveAgent.metadata[GOAL_LABEL_METADATA_KEY], `${goalB.identifier} 目标 B`);
      assert.equal(liveAgent.metadata[PENDING_BIND_METADATA_KEY], undefined);

      // 3. Unbind from composer -> clears Goal B and metadata.
      const unbindPatch = buildAgentGoalUnbindPatch({ goalId: goalB.id, hubServerId: "host-a" });
      liveAgent.metadata = { ...liveAgent.metadata, ...unbindPatch };
      for (const [k, v] of Object.entries(liveAgent.metadata)) {
        if (v === null) delete liveAgent.metadata[k];
      }
      await tracker.syncFleet(paseo);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(tracker.findGoalsForSession("host-a", "agent-live-1"), []);
      assert.equal(liveAgent.metadata[GOAL_ID_METADATA_KEY], undefined);
      assert.equal(liveAgent.metadata[PENDING_BIND_METADATA_KEY], undefined);

      // 4. Re-bind back to Goal A with a fresh nonce -> succeeds cleanly!
      Object.assign(
        liveAgent.metadata,
        buildAgentGoalBindingPatch({
          goalId: goalA.id,
          hubServerId: "host-a",
          label: `${goalA.identifier} 目标 A`,
        }),
      );
      await tracker.syncFleet(paseo);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.deepEqual(
        tracker.findGoalsForSession("host-a", "agent-live-1").map((g) => g.id),
        [goalA.id],
      );
      assert.equal(liveAgent.metadata[GOAL_ID_METADATA_KEY], goalA.id);

      // 5. If bound to BOTH A and B, unbinding A from panel updates agent metadata to B (not null).
      await tracker.bindSession({ goalId: goalB.id, serverId: "host-a", agentId: "agent-live-1" });
      await tracker.unbindSession(goalA.id, "agent-live-1", "host-a");
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(liveAgent.metadata[GOAL_ID_METADATA_KEY], goalB.id);
      assert.equal(liveAgent.metadata[GOAL_LABEL_METADATA_KEY], `${goalB.identifier} 目标 B`);

      await tracker.dispose();
      await store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
