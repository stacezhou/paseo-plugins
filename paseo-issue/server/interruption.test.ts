import assert from "node:assert/strict";
import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { getGoalOpenAttentions } from "../client/linear-view-model.ts";
import {
  buildAgentGoalBindingPatch,
  OBSERVED_COMPUTATIONS_METADATA_KEY,
} from "../shared/binding-metadata.ts";
import { computationRegistrationSchema, liveSessionSchema } from "../shared/contracts.ts";
import { evaluateGoalRadar } from "../shared/health.ts";
import { evaluateGoalInterruption } from "../shared/interruption.ts";
import { observeComputation } from "./computation-monitor.ts";
import { FleetBridge, type PaseoApi } from "./fleet.ts";
import { registerTrackerHooks } from "./hooks.ts";
import { MemoryGoalStore } from "./store.ts";
import { GoalTrackerEngine, type GoalNotifier } from "./tracker.ts";

function createFakeNotifier() {
  const notifications: Parameters<GoalNotifier["send"]>[0][] = [];
  const notifier: GoalNotifier = {
    send: async (input) => {
      notifications.push(input);
      return { status: "sent", notificationId: `n-${notifications.length}` };
    },
  };
  return { notifier, notifications };
}

describe("3-layer goal interruption, fake-alive timeout, issue_* tools, and Scheme B remote sync", () => {
  it("detects fake-alive background computations via agent-defined progressStaleAfterMs and recovers when progress advances", async () => {
    const dir = await mkdtemp(join(tmpdir(), "goal-fake-alive-"));
    try {
      let clock = Date.parse("2026-12-10T08:00:00.000Z");
      const progressPath = join(dir, "train.json");
      const writeReport = async (payload: Record<string, unknown>) => {
        await writeFile(progressPath, JSON.stringify(payload));
        await utimes(progressPath, clock / 1000, clock / 1000);
      };

      const store = new MemoryGoalStore();
      const { notifier, notifications } = createFakeNotifier();
      const prompts: string[] = [];
      const fleet = {
        getSelfHost: () => ({ serverId: "self", label: "Self" }),
        getHostLabel: () => "Self",
        sendPrompt: async (_sid: string, _aid: string, text: string) => { prompts.push(text); },
        setAgentGoalMetadata: async () => {},
        syncAllHosts: async () => ({
          selfHost: { serverId: "self", label: "Self" },
          hosts: [{ serverId: "self", label: "Self", self: true, status: "online" }],
          discovered: [],
          liveSessions: {},
        }),
        dispose: () => {},
      } as unknown as FleetBridge;

      const tracker = new GoalTrackerEngine({
        store,
        fleet,
        notifier,
        now: () => new Date(clock),
        computationGraceMs: 60_000,
      });
      await tracker.initialize();
      await tracker.saveGoal({ id: "g1", title: "训练模型", description: "", status: "in_progress" });
      await tracker.patchGoal({ id: "g1", taskAutoNudge: true });
      await tracker.bindSession({ goalId: "g1", serverId: "self", agentId: "ag1" });
      await tracker.onTurnBefore({ serverId: "self", id: "ag1" });

      await writeReport({ taskId: "train", status: "running", progress: 35, message: "epoch 3" });
      await tracker.registerComputation(
        computationRegistrationSchema.parse({
          goalId: "g1",
          id: "train",
          title: "SFT Training",
          progressPath,
          staleAfterMs: 120_000,
          progressStaleAfterMs: 60_000,
        }),
        "ag1",
      );
      await tracker.onTurnAfter({ serverId: "self", id: "ag1" }, "completed");

      // Observer keeps refreshing heartbeat mtime every 20s, but progress stays stuck at 35%
      clock += 20_000;
      await writeReport({ taskId: "train", status: "running", progress: 35, message: "epoch 3" });
      await tracker.pollComputations();
      assert.equal(tracker.snapshot().goals[0].tasks[0].status, "running");
      assert.equal(tracker.snapshot().liveSessions["self:ag1"].computationActive, true);

      clock += 20_000;
      await writeReport({ taskId: "train", status: "running", progress: 35, message: "epoch 3" });
      await tracker.pollComputations();
      assert.equal(tracker.snapshot().goals[0].tasks[0].status, "running");

      // Cross 60s with fresh heartbeat but zero progress change -> fake-alive detected!
      clock += 25_000;
      await writeReport({ taskId: "train", status: "running", progress: 35, message: "epoch 3" });
      await tracker.pollComputations();
      const stalledTask = tracker.snapshot().goals[0].tasks[0];
      assert.equal(stalledTask.status, "stalled");
      assert.equal(stalledTask.stalledReason, "progress_timeout");
      assert.match(stalledTask.message, /业务推进超时|疑似假活/);
      assert.equal(tracker.snapshot().liveSessions["self:ag1"].computationActive, false);

      // After grace period, authorized nudge wakes Agent and notifies human
      clock += 60_000;
      await tracker.pollComputations();
      assert.equal(prompts.length, 1);
      assert.match(prompts[0], /疑似假活/);
      assert.equal(notifications.length, 1);
      assert.match(notifications[0].body, /疑似假活/);

      // Once real progress resumes, task recovers to running and clears stalledReason
      clock += 5_000;
      await writeReport({ taskId: "train", status: "running", progress: 40, message: "epoch 4" });
      await tracker.pollComputations();
      const recovered = tracker.snapshot().goals[0].tasks[0];
      assert.equal(recovered.status, "running");
      assert.equal(recovered.stalledReason, null);
      assert.equal(recovered.attentionAt, null);
      assert.equal(tracker.snapshot().liveSessions["self:ag1"].computationActive, true);

      // Direct unit check for explicit progressUpdatedAt
      const obs = await observeComputation(recovered, clock + 10_000);
      assert.equal(obs.status, "running");
      assert.equal(obs.stalledReason, null);

      await tracker.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("exempts open @human questions from false session_completed_unfinished interruption alerts", async () => {
    const store = new MemoryGoalStore();
    const { notifier, notifications } = createFakeNotifier();
    const tracker = new GoalTrackerEngine({ store, notifier });
    await tracker.initialize();
    await tracker.saveGoal({ id: "g-q", title: "需求确认", description: "", status: "in_progress", recoveryMode: "notify_only" });
    await tracker.bindSession({ goalId: "g-q", serverId: "local", agentId: "ag1" });
    await tracker.onTurnBefore({ serverId: "local", id: "ag1" });

    // Agent asks human a question via issue_comment(needsHuman: true)
    await tracker.addComment({
      goalId: "g-q",
      body: "请问线上阈值要设成 0.8 还是 0.9？",
      needsHuman: true,
      attentionKind: "question",
      actor: { kind: "agent", label: "Codex", serverId: "local", agentId: "ag1" },
    });
    assert.equal(notifications.length, 1);

    // Agent finishes turn and goes idle waiting for human reply -> must NOT trigger duplicate session_stopped!
    await tracker.onTurnAfter({ serverId: "local", id: "ag1" }, "completed", "已留言提问等待确认");
    const goal = tracker.snapshot().goals[0];
    assert.equal(goal.recovery.pendingCheck, null);
    assert.equal(notifications.length, 1, "must not double-notify session_completed_unfinished");

    const evalResult = evaluateGoalInterruption(goal, tracker.snapshot().liveSessions);
    assert.equal(evalResult.state, "exempt");
    await tracker.dispose();
  });

  it("alerts after subagent finishes and parent stays idle past grace window, and cancels alert if parent wakes up", async () => {
    let clock = Date.parse("2026-12-10T09:00:00.000Z");
    const store = new MemoryGoalStore();
    const { notifier, notifications } = createFakeNotifier();
    const tracker = new GoalTrackerEngine({
      store,
      notifier,
      now: () => new Date(clock),
      subagentParentGraceMs: 30_000,
    });
    await tracker.initialize();
    await tracker.saveGoal({ id: "g-sub", title: "多子任务编排", description: "", status: "in_progress", recoveryMode: "notify_only" });
    await tracker.bindSession({ goalId: "g-sub", serverId: "local", agentId: "parent" });
    await tracker.handleSubagentDiscovered({
      serverId: "local",
      agentId: "child-1",
      title: "子任务1",
      parentSessionKey: "local:parent",
      status: "running",
    });

    // Parent goes idle while child-1 is still running -> goal remains active, no alert
    await tracker.onTurnAfter({ serverId: "local", id: "parent" }, "completed");
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck, null);
    assert.equal(notifications.length, 0);

    // child-1 finishes; parent is still idle -> within 30s grace window, no alert yet
    await tracker.onTurnAfter({ serverId: "local", id: "child-1", parentSessionKey: "local:parent" }, "completed");
    clock += 20_000;
    await tracker.reconcileInterruptions();
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck, null);
    assert.equal(notifications.length, 0);

    // Past 30s grace window and parent never woke up -> raises subagent_stalled interruption!
    clock += 15_000;
    await tracker.reconcileInterruptions();
    const afterGrace = tracker.snapshot().goals[0];
    assert.equal(afterGrace.recovery.pendingCheck?.reason, "subagent_stalled");
    assert.equal(afterGrace.recovery.pendingCheck?.scope, "goal");
    assert.equal(notifications.length, 1);

    // Now test parent waking up in time cancels the grace anchor
    await tracker.onTurnBefore({ serverId: "local", id: "parent" });
    await tracker.onTurnBefore({ serverId: "local", id: "child-1", parentSessionKey: "local:parent" });
    await tracker.onTurnAfter({ serverId: "local", id: "parent" }, "completed");
    await tracker.onTurnAfter({ serverId: "local", id: "child-1", parentSessionKey: "local:parent" }, "completed");
    clock += 10_000;
    await tracker.onTurnBefore({ serverId: "local", id: "parent" });
    clock += 40_000;
    await tracker.reconcileInterruptions();
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck, null);
    assert.equal(notifications.length, 1);
    await tracker.dispose();
  });

  it("raises partial exception alert when one session fails while another bound session stays active on a multi-agent issue", async () => {
    const store = new MemoryGoalStore();
    const { notifier, notifications } = createFakeNotifier();
    const tracker = new GoalTrackerEngine({ store, notifier });
    await tracker.initialize();
    await tracker.saveGoal({ id: "g-multi", title: "前后端并行", description: "", status: "in_progress", recoveryMode: "notify_only" });
    await tracker.bindSession({ goalId: "g-multi", serverId: "local", agentId: "fe", title: "前端" });
    await tracker.bindSession({ goalId: "g-multi", serverId: "local", agentId: "be", title: "后端" });
    await tracker.onTurnBefore({ serverId: "local", id: "fe", title: "前端" });
    await tracker.onTurnBefore({ serverId: "local", id: "be", title: "后端" });

    // One finishes normally while other runs -> NO interruption, NO notification
    await tracker.onTurnAfter({ serverId: "local", id: "fe", title: "前端" }, "completed");
    assert.equal(tracker.snapshot().goals[0].recovery.pendingCheck, null);
    assert.equal(notifications.length, 0);

    // Now fe starts again and fails while be is still running -> PARTIAL exception alert!
    await tracker.onTurnBefore({ serverId: "local", id: "fe", title: "前端" });
    await tracker.onTurnAfter({ serverId: "local", id: "fe", title: "前端" }, "failed", "Build OOM");

    const snap = tracker.snapshot();
    const goal = snap.goals[0];
    assert.equal(goal.recovery.pendingCheck?.reason, "partial_session_failed");
    assert.equal(goal.recovery.pendingCheck?.scope, "partial");
    assert.equal(notifications.length, 1);
    assert.match(notifications[0].title, /局部异常/);

    const radar = evaluateGoalRadar(snap.goals, snap.liveSessions);
    assert.match(radar.get("g-multi")?.verdictText ?? "", /局部异常/);
    const inbox = getGoalOpenAttentions(goal, snap.liveSessions, radar);
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].kind, "session_error");
    assert.equal(inbox[0].source === "live" && inbox[0].partial, true);

    await tracker.dispose();
  });

  it("debounces remote host offline alerts and distinguishes full interruption vs partial offline", async () => {
    let clock = Date.parse("2026-12-10T10:00:00.000Z");
    const store = new MemoryGoalStore();
    const { notifier, notifications } = createFakeNotifier();
    let gpuOnline = true;
    const fleet = {
      getSelfHost: () => ({ serverId: "hub", label: "Mac" }),
      getHostLabel: (id: string) => (id === "gpu" ? "GPU-01" : "Mac"),
      setAgentGoalMetadata: async () => {},
      syncAllHosts: async () => ({
        selfHost: { serverId: "hub", label: "Mac" },
        hosts: [
          { serverId: "hub", label: "Mac", self: true, status: "online" as const },
          { serverId: "gpu", label: "GPU-01", self: false, status: gpuOnline ? ("online" as const) : ("offline" as const) },
        ],
        discovered: [],
        liveSessions: {
          "hub:local-ag": liveSessionSchema.parse({
            key: "hub:local-ag",
            serverId: "hub",
            hostLabel: "Mac",
            hostOnline: true,
            agentId: "local-ag",
            status: "running",
          }),
          ...(gpuOnline
            ? {
                "gpu:remote-ag": liveSessionSchema.parse({
                  key: "gpu:remote-ag",
                  serverId: "gpu",
                  hostLabel: "GPU-01",
                  hostOnline: true,
                  agentId: "remote-ag",
                  status: "running",
                }),
              }
            : {}),
        },
      }),
      dispose: () => {},
    } as unknown as FleetBridge;

    const tracker = new GoalTrackerEngine({
      store,
      fleet,
      notifier,
      now: () => new Date(clock),
      hostOfflineGraceMs: 30_000,
    });
    await tracker.initialize();
    await tracker.saveGoal({ id: "g-single", title: "单机远程训练", description: "", status: "in_progress" });
    await tracker.bindSession({ goalId: "g-single", serverId: "gpu", hostLabel: "GPU-01", agentId: "remote-ag" });
    await tracker.saveGoal({ id: "g-dual", title: "双机协同", description: "", status: "in_progress" });
    await tracker.bindSession({ goalId: "g-dual", serverId: "hub", hostLabel: "Mac", agentId: "local-ag" });
    await tracker.bindSession({ goalId: "g-dual", serverId: "gpu", hostLabel: "GPU-01", agentId: "remote-ag" });

    await tracker.syncFleet();
    assert.equal(notifications.length, 0);

    // GPU host drops offline: within 30s debounce -> no alert yet
    gpuOnline = false;
    clock += 10_000;
    await tracker.syncFleet();
    assert.equal(notifications.length, 0);

    // Past 30s debounce -> single-agent raises host_offline (goal), dual-agent raises partial_host_offline (partial)
    clock += 35_000;
    await tracker.syncFleet();
    const single = tracker.snapshot().goals.find((g) => g.id === "g-single")!;
    const dual = tracker.snapshot().goals.find((g) => g.id === "g-dual")!;
    assert.equal(single.recovery.pendingCheck?.reason, "host_offline");
    assert.equal(single.recovery.pendingCheck?.scope, "goal");
    assert.equal(dual.recovery.pendingCheck?.reason, "partial_host_offline");
    assert.equal(dual.recovery.pendingCheck?.scope, "partial");
    assert.equal(notifications.length, 2);

    // Host comes back online -> offline pendingChecks clear automatically
    gpuOnline = true;
    clock += 10_000;
    await tracker.syncFleet();
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "g-single")!.recovery.pendingCheck, null);
    assert.equal(tracker.snapshot().goals.find((g) => g.id === "g-dual")!.recovery.pendingCheck, null);
    await tracker.dispose();
  });

  it("renames all 7 agent tools to issue_* and federates Scheme B worker computations from Worker B to Hub A transparently", async () => {
    const dir = await mkdtemp(join(tmpdir(), "goal-scheme-b-"));
    try {
      let clock = Date.parse("2026-12-10T11:00:00.000Z");
      const progressPath = join(dir, "worker-job.json");
      await writeFile(progressPath, JSON.stringify({ taskId: "eval-1", status: "running", progress: 20, message: "step 20" }));
      await utimes(progressPath, clock / 1000, clock / 1000);

      // Worker Host B (also runs paseo-goal)
      const workerStore = new MemoryGoalStore();
      const workerAgentMeta: Record<string, unknown> = buildAgentGoalBindingPatch({
        goalId: "hub-issue-1",
        hubServerId: "hub-a",
        label: "G-1 远端评测",
      });
      const workerPaseo = {
        hosts: { list: async () => ({ self: { serverId: "worker-b", label: "GPU-B" }, hosts: [] }) },
        workspaces: { list: async () => ({ entries: [] }) },
        agents: {
          list: async () => ({ entries: [] }),
          ref: () => ({
            refresh: async () => ({ agent: { metadata: workerAgentMeta } }),
            setMetadata: async (patch: Record<string, unknown>) => {
              Object.assign(workerAgentMeta, patch);
            },
          }),
        },
      } as unknown as PaseoApi;
      const workerFleet = new FleetBridge();
      workerFleet.setLocalPaseo(workerPaseo);
      const workerTracker = new GoalTrackerEngine({
        store: workerStore,
        fleet: workerFleet,
        now: () => new Date(clock),
      });
      await workerTracker.initialize();
      await workerTracker.ensureSelfHost(workerPaseo);

      const hooks = new Map<string, (payload: any, context: any) => Promise<any>>();
      const cleanup = registerTrackerHooks(
        {
          addHook(name: string, handler: (payload: any, context: any) => Promise<any>) {
            hooks.set(name, handler);
            return () => hooks.delete(name);
          },
        } as any,
        { getTracker: async () => workerTracker, fleet: workerFleet },
      );

      const opened = await hooks.get("agent.open.before")!(
        {
          request: {
            agentId: "ag-b",
            workspaceId: "ws-b",
            provider: "codex",
            reason: "resume",
            purpose: "interactive",
            title: "GPU Eval",
            background: false,
            labels: {},
            metadata: workerAgentMeta,
            appendSystemPrompt: [],
            tools: [],
            env: {},
            mcpServers: {},
          },
        },
        { paseo: workerPaseo },
      );

      // All 7 agent tools are named issue_* (no legacy goal_* tools)
      const toolNames = opened.tools.map((t: { name: string }) => t.name).sort();
      assert.deepEqual(toolNames, [
        "issue_bind_session",
        "issue_comment",
        "issue_delete",
        "issue_list",
        "issue_save",
        "issue_timeline",
        "issue_track_background_job",
      ]);

      // System prompt mentions progressStaleAfterMs and NEVER exposes internal metadata federation key
      const joinedPrompt = opened.appendSystemPrompt.join("\n");
      assert.match(joinedPrompt, /## Bound Paseo Issues/);
      assert.match(joinedPrompt, /progressStaleAfterMs/);
      assert.doesNotMatch(joinedPrompt, /observedComputations|paseo-goal\./);

      // Worker agent calls issue_track_background_job transparently using the Hub issueId
      const trackTool = opened.tools.find((t: { name: string }) => t.name === "issue_track_background_job");
      await trackTool.execute({
        issueId: "hub-issue-1",
        id: "eval-1",
        title: "Remote Eval",
        progressPath,
        pid: null,
        staleAfterMs: 120_000,
        progressStaleAfterMs: 60_000,
      });

      // Worker B observed locally and published to internal federation metadata
      assert.ok(Array.isArray(workerAgentMeta[OBSERVED_COMPUTATIONS_METADATA_KEY]));

      // Hub Host A syncs fleet and automatically receives Worker B's live computation telemetry
      const hubStore = new MemoryGoalStore();
      const { notifier: hubNotifier, notifications: hubNotifications } = createFakeNotifier();
      const hubPaseo = {
        hosts: {
          list: async () => ({
            self: { serverId: "hub-a", label: "Mac-A" },
            hosts: [{ serverId: "worker-b", label: "GPU-B", status: "online" }],
          }),
          client: async () => ({
            workspaces: { list: async () => ({ entries: [] }) },
            agents: {
              list: async () => ({
                entries: [
                  {
                    agent: {
                      id: "ag-b",
                      workspaceId: "ws-b",
                      title: "GPU Eval",
                      provider: "codex",
                      status: "idle",
                      metadata: workerAgentMeta,
                      labels: {},
                      background: false,
                    },
                  },
                ],
              }),
              ref: () => ({ setMetadata: async () => {} }),
            },
          }),
        },
        workspaces: { list: async () => ({ entries: [] }) },
        agents: { list: async () => ({ entries: [] }) },
      } as unknown as PaseoApi;
      const hubFleet = new FleetBridge();
      hubFleet.setLocalPaseo(hubPaseo);
      const hubTracker = new GoalTrackerEngine({
        store: hubStore,
        fleet: hubFleet,
        notifier: hubNotifier,
        now: () => new Date(clock),
        computationGraceMs: 60_000,
      });
      await hubTracker.initialize();
      await hubTracker.saveGoal({ id: "hub-issue-1", title: "远端评测", description: "", status: "in_progress" });
      await hubTracker.bindSession({ goalId: "hub-issue-1", serverId: "worker-b", hostLabel: "GPU-B", agentId: "ag-b" });

      await hubTracker.syncFleet(hubPaseo);
      const syncedTask = hubTracker.snapshot().goals[0].tasks.find((t) => t.id === "eval-1")!;
      assert.ok(syncedTask);
      assert.equal(syncedTask.status, "running");
      assert.equal(syncedTask.progress, 20);
      assert.equal(syncedTask.observedByRemote, true);
      assert.equal(hubTracker.snapshot().liveSessions["worker-b:ag-b"].computationActive, true);

      // Fake-alive occurs on Worker B -> Worker B detects locally, Hub A federates & notifies after grace!
      clock += 65_000;
      await writeFile(progressPath, JSON.stringify({ taskId: "eval-1", status: "running", progress: 20, message: "step 20" }));
      await utimes(progressPath, clock / 1000, clock / 1000);
      await workerTracker.pollComputations();
      await hubTracker.syncFleet(hubPaseo);
      const stalledOnHub = hubTracker.snapshot().goals[0].tasks.find((t) => t.id === "eval-1")!;
      assert.equal(stalledOnHub.status, "stalled");
      assert.equal(stalledOnHub.stalledReason, "progress_timeout");
      assert.equal(hubTracker.snapshot().liveSessions["worker-b:ag-b"].computationActive, false);

      clock += 60_000;
      await hubTracker.pollComputations();
      assert.equal(hubNotifications.length, 1);
      assert.match(hubNotifications[0].body, /疑似假活/);

      cleanup();
      await workerTracker.dispose();
      await hubTracker.dispose();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
