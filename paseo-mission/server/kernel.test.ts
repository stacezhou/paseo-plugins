import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { agentSessionDriver } from "./drivers/agent-session.ts";
import { genericDriver } from "./drivers/generic.ts";
import { createGitBranchDriver, type GitOps } from "./drivers/git-branch.ts";
import { DriverRegistry } from "./drivers/registry.ts";
import { MissionKernel, type NotificationEvent } from "./kernel.ts";
import type { AgentInspection, PaseoAgentAdapter } from "./paseo-client.ts";
import { defaultSettings, MemoryJsonStore } from "./store.ts";

class FakeAdapter implements PaseoAgentAdapter {
  worktrees: { repoPath: string; targetBranch: string; branchName: string; workspaceId: string; worktreePath: string }[] = [];
  localWorkspaces: { cwd: string; workspaceId: string }[] = [];
  launched: { agentId: string; workspaceId: string; provider: string; env: Record<string, string>; prompt: string; title: string }[] = [];
  prompts: { agentId: string; prompt: string }[] = [];
  stopped: string[] = [];
  studioSessions: { studioDir: string; workspaceTitle: string; sessionTitle: string; labels: Record<string, string>; systemPrompt: string; prompt: string; agentId: string }[] = [];
  inspections = new Map<string, AgentInspection>();
  approveResult = false;
  private wsSeq = 0;
  private agSeq = 0;

  async createWorktree(input: { repoPath: string; targetBranch: string; branchName: string; slug: string; title: string }) {
    const workspaceId = `ws-wt-${++this.wsSeq}`;
    const worktreePath = `/tmp/wt/${input.slug}`;
    this.worktrees.push({ ...input, workspaceId, worktreePath });
    return { workspaceId, worktreePath };
  }

  async createLocalWorkspace(input: { cwd: string; title: string }) {
    const workspaceId = `ws-local-${++this.wsSeq}`;
    this.localWorkspaces.push({ cwd: input.cwd, workspaceId });
    return { workspaceId, cwd: input.cwd };
  }

  async runInWorkspace(input: {
    workspaceId: string;
    title: string;
    provider: string;
    labels: Record<string, string>;
    env: Record<string, string>;
    prompt: string;
  }) {
    const agentId = `ag-${++this.agSeq}`;
    this.launched.push({ agentId, ...input });
    this.inspections.set(agentId, "running");
    return { agentId };
  }

  async sendPrompt(agentId: string, prompt: string) {
    this.prompts.push({ agentId, prompt });
  }

  async inspectAgent(agentId: string): Promise<AgentInspection> {
    return this.inspections.get(agentId) ?? "running";
  }

  async approveAllowlistedPermissions(): Promise<boolean> {
    return this.approveResult;
  }

  async stopAgent(agentId: string) {
    this.stopped.push(agentId);
  }

  async openStudioSession(input: {
    studioDir: string;
    workspaceTitle: string;
    sessionTitle: string;
    provider?: string;
    labels: Record<string, string>;
    systemPrompt: string;
    prompt: string;
  }) {
    const agentId = `ag-studio-${++this.agSeq}`;
    this.studioSessions.push({ ...input, agentId });
    return { workspaceId: "ws-mission-studio", agentId };
  }
}

function createHarness() {
  let nowMs = Date.parse("2026-12-07T00:00:00.000Z");
  let idSeq = 0;
  const adapter = new FakeAdapter();
  const notifications: NotificationEvent[] = [];
  const mergedCalls: { branch: string; targetBranch: string; mode: string }[] = [];

  const gitOps: GitOps = {
    resolveRepoAndBranch: async (repoPath, targetBranch) => ({
      repoPath,
      targetBranch: targetBranch === "HEAD" ? "main" : targetBranch,
      baseCommit: "1111111111111111111111111111111111111111",
    }),
    previewGitMerge: async ({ branch, targetBranch, baseCommit }) => ({
      branch,
      targetBranch,
      baseCommit,
      headCommit: "2222222222222222222222222222222222222222",
      aheadCount: 2,
      behindCount: 0,
      commits: [{ sha: "2222222", subject: "feat: implement v4" }],
      diffStat: " server/kernel.ts | 10 ++++\n 1 file changed",
      filesChanged: 1,
      hasConflict: false,
      conflictDetail: null,
      dirtyWorktree: false,
      dirtyTargetRepo: false,
    }),
    mergeBranchIntoTarget: async ({ branch, targetBranch, mode }) => {
      mergedCalls.push({ branch, targetBranch, mode });
      return { mergedCommit: "3333333333333333333333333333333333333333" };
    },
  };

  const registry = new DriverRegistry([genericDriver, createGitBranchDriver(gitOps), agentSessionDriver]);
  const kernel = new MissionKernel({
    stores: {
      settings: new MemoryJsonStore(defaultSettings()),
      goals: new MemoryJsonStore([]),
      resources: new MemoryJsonStore([]),
      operations: new MemoryJsonStore([]),
      close: async () => undefined,
    },
    adapter,
    registry,
    defaultWorkDir: "/tmp/paseo-default-work",
    studioDir: "/tmp/paseo-mission-studio",
    resolveGitTarget: gitOps.resolveRepoAndBranch,
    now: () => new Date(nowMs),
    id: () => `id-${String(++idSeq).padStart(4, "0")}`,
    onNotify: (ev) => notifications.push(ev),
  });

  return {
    kernel,
    adapter,
    notifications,
    mergedCalls,
    advanceMinutes: (m: number) => {
      nowMs += m * 60_000;
    },
  };
}

describe("v4 MissionKernel end-to-end", () => {
  it("runs GrantContext pipeline in acquireOrder (git-branch -> generic -> agent-session), writes to main, and unlocks dependent Goal", async () => {
    const { kernel, adapter, mergedCalls } = createHarness();
    await kernel.initialize();

    // Mount a default-acquired generic resource injecting an env var
    const resSnap = await kernel.saveResource({
      driverType: "generic",
      name: "共享测试环境",
      description: "自动共享环境变量",
      config: {},
      policy: {
        allowedModes: ["shared", "exclusive"],
        defaultMode: "shared",
        defaultLifetime: "transient",
        defaultAcquire: true,
        approval: { shared: "auto", exclusive: "manual", write: "disabled" },
      },
      items: [{ id: "env-1", name: "staging", description: "", env: { API_BASE: "https://staging.local" } }],
    });
    assert.equal(resSnap.resources.length, 1);

    // Goal A: quickGit + quickSession
    const snapA = await kernel.saveGoal({
      title: "实现核心接口",
      intent: "编写并测试核心接口",
      priority: 1,
      dependencies: [],
      bindings: [],
      quickGit: { repoPath: "/repo/app", targetBranch: "main" },
      quickSession: { provider: "codex" },
    });
    const goalA = snapA.goals[0];

    // Goal B depends on Goal A
    const snapB = await kernel.saveGoal({
      title: "下游集成测试",
      intent: "等待核心接口合入后再运行",
      priority: 2,
      dependencies: [goalA.id],
      bindings: [],
      quickGit: { repoPath: "/repo/app", targetBranch: "main" },
      quickSession: { provider: "codex" },
    });
    const goalB = snapB.goals[1];

    // Tick schedules ONLY Goal A (Goal B blocked on dependency)
    await kernel.tick();
    assert.equal(adapter.worktrees.length, 1);
    assert.equal(adapter.launched.length, 1);
    assert.equal(adapter.launched[0].workspaceId, adapter.worktrees[0].workspaceId);
    assert.equal(adapter.launched[0].env.API_BASE, "https://staging.local");
    assert.match(adapter.launched[0].prompt, /Creating branches and committing on your branch are completely free/);
    assert.match(adapter.launched[0].prompt, /resource_write/);

    const afterTick = kernel.snapshot();
    assert.equal(afterTick.goals.find((g) => g.id === goalA.id)?.status, "active");
    assert.equal(afterTick.goals.find((g) => g.id === goalB.id)?.status, "queued");

    // Agent submits git-branch `write` to merge into main -> Goal A enters review, session released, worktree preserved!
    const gitRes = afterTick.resources.find((r) => r.driverType === "git-branch")!;
    const gitHandle = afterTick.operations.find(
      (o) => o.ownerId === goalA.id && o.resourceId === gitRes.id && o.kind === "acquire",
    )!;
    const { operation: writeOp } = await kernel.submitOperation({
      kind: "write",
      resourceId: gitRes.id,
      itemId: gitHandle.itemId,
      ownerId: goalA.id,
      ownerLabel: goalA.title,
      ownerAgentId: adapter.launched[0].agentId,
      sourceHandleId: gitHandle.id,
      reason: "已完成核心接口，请求合入 main",
      writePayload: { summary: "已完成核心接口", checks: "npm test 全绿" },
    });
    assert.equal(writeOp.status, "pending");

    const inReview = kernel.snapshot();
    assert.equal(inReview.goals.find((g) => g.id === goalA.id)?.status, "review");
    // Transient handles (agent-session + generic) released; persistent git-branch handle STILL active!
    assert.equal(inReview.operations.find((o) => o.id === gitHandle.id)?.status, "active");
    assert.equal(adapter.stopped.includes(adapter.launched[0].agentId), true);

    // Preview write diff before approving
    const preview = await kernel.previewWriteOperation(writeOp.id);
    assert.equal(preview.canApply, true);
    assert.match(preview.summary, /→ main/);

    // Approve write -> executes mergeBranchIntoTarget, marks Goal A done, releases persistent git handle!
    const afterMerge = await kernel.decideOperation({
      opId: writeOp.id,
      decision: "approve",
      decidedBy: "human",
      payloadPatch: { mode: "squash", commitMessage: "mission: core api" },
    });
    assert.equal(mergedCalls.length, 1);
    assert.equal(mergedCalls[0].targetBranch, "main");
    assert.equal(mergedCalls[0].mode, "squash");
    assert.equal(afterMerge.goals.find((g) => g.id === goalA.id)?.status, "done");
    assert.equal(afterMerge.operations.find((o) => o.id === gitHandle.id)?.status, "released");

    // Next tick immediately unlocks and launches Goal B!
    await kernel.tick();
    assert.equal(kernel.snapshot().goals.find((g) => g.id === goalB.id)?.status, "active");
    assert.equal(adapter.worktrees.length, 2);
    assert.equal(adapter.launched.length, 2);
  });

  it("enforces RWLock on auto acquire while keeping soft enforcement on manual acquire, write without handle, and idempotent release", async () => {
    const { kernel } = createHarness();
    await kernel.initialize();

    const snap = await kernel.saveResource({
      driverType: "generic",
      name: "文档与账号资源",
      description: "",
      config: {},
      policy: {
        allowedModes: ["shared", "exclusive"],
        defaultMode: "shared",
        defaultLifetime: "transient",
        defaultAcquire: false,
        approval: { shared: "auto", exclusive: "auto", write: "manual" },
      },
      items: [{ id: "item-1", name: "主节点", description: "" }],
    });
    const resId = snap.resources[0].id;

    // Two concurrent shared acquires succeed immediately without blocking each other!
    const s1 = await kernel.submitOperation({
      kind: "acquire",
      resourceId: resId,
      itemId: "item-1",
      ownerId: "owner-1",
      ownerLabel: "读者 1",
      ownerAgentId: null,
      mode: "shared",
      reason: "读取",
    });
    const s2 = await kernel.submitOperation({
      kind: "acquire",
      resourceId: resId,
      itemId: "item-1",
      ownerId: "owner-2",
      ownerLabel: "读者 2",
      ownerAgentId: null,
      mode: "shared",
      reason: "并发读取",
    });
    assert.equal(s1.operation.status, "active");
    assert.equal(s2.operation.status, "active");

    // Auto exclusive acquire waits (stays pending) while shared holders exist
    const excl = await kernel.submitOperation({
      kind: "acquire",
      resourceId: resId,
      itemId: "item-1",
      ownerId: "owner-3",
      ownerLabel: "写者",
      ownerAgentId: null,
      mode: "exclusive",
      reason: "独占操作",
    });
    assert.equal(excl.operation.status, "pending");

    // SOFT ENFORCEMENT 1: Human/Agent manual approve STILL succeeds without hard lock refusal!
    const afterManual = await kernel.decideOperation({
      opId: excl.operation.id,
      decision: "approve",
      decidedBy: "human",
    });
    assert.equal(afterManual.operations.find((o) => o.id === excl.operation.id)?.status, "active");

    // SOFT ENFORCEMENT 2: `write` works even without any active `acquire` handle (`sourceHandleId` omitted)
    const freeWrite = await kernel.submitOperation({
      kind: "write",
      resourceId: resId,
      itemId: "item-1",
      ownerId: "external-actor",
      ownerLabel: "未持锁提交者",
      ownerAgentId: null,
      reason: "直接提交变更",
      writePayload: { note: "direct write" },
    });
    assert.equal(freeWrite.operation.status, "pending");
    assert.equal(freeWrite.operation.sourceHandleId, null);

    // SOFT ENFORCEMENT 3: `releaseOperation` is idempotent and has no owner check
    await kernel.releaseOperation(s1.operation.id, "任意调用方归还");
    await kernel.releaseOperation(s1.operation.id, "重复归还幂等");
    assert.equal(kernel.snapshot().operations.find((o) => o.id === s1.operation.id)?.status, "released");
  });

  it("handles agent-session auto-nudge, guardrail escalation, permission preservation, manual nudge/reset, resume and same-worktree relay", async () => {
    const { kernel, adapter, advanceMinutes } = createHarness();
    await kernel.initialize();

    // Configure agent-session resource with maxNudges = 2, stallTimeoutMinutes = 10
    const resSnap = await kernel.saveResource({
      driverType: "agent-session",
      name: "Agent 会话 · codex",
      description: "",
      config: { provider: "codex", maxNudges: 2, stallTimeoutMinutes: 10 },
      items: [{ id: "sess-codex", name: "codex", description: "", config: { provider: "codex" } }],
    });
    const sessResId = resSnap.resources[0].id;

    const gSnap = await kernel.saveGoal({
      title: "长程重构任务",
      intent: "自动提醒续跑并支持同工作区接力",
      priority: 1,
      dependencies: [],
      bindings: [{ resourceId: sessResId, itemId: "sess-codex", lifetime: "transient" }],
      quickGit: { repoPath: "/repo/long", targetBranch: "main" },
    });
    const goalId = gSnap.goals[0].id;

    await kernel.tick();
    const firstAgentId = adapter.launched[0].agentId;
    const firstWorkspaceId = adapter.worktrees[0].workspaceId;
    const firstSessOp = kernel
      .snapshot()
      .operations.find((o) => o.ownerId === goalId && o.resourceId === sessResId && o.status === "active")!;

    // 1. Permission escalation MUST NOT release transient agent-session handle; permission.after unblocks it!
    await kernel.signalGoal(goalId, { action: "escalate", kind: "permission", summary: "等待审批" });
    assert.equal(kernel.snapshot().goals[0].status, "blocked");
    assert.equal(kernel.snapshot().operations.find((o) => o.id === firstSessOp.id)?.status, "active");
    await kernel.handleAgentEvent({ type: "permission.after", agentId: firstAgentId });
    assert.equal(kernel.snapshot().goals[0].status, "active");

    // 2. Manual nudge & reset via handleDriverAction
    await kernel.handleDriverAction(firstSessOp.id, "nudge", { reason: "顺便检查单测" });
    assert.equal(adapter.prompts.length, 1);
    assert.match(adapter.prompts[0].prompt, /顺便检查单测/);

    // 3. Auto-nudge twice on turn.after without submit, then 3rd turn.after hits guardrail & blocks Goal
    await kernel.handleAgentEvent({ type: "turn.after", agentId: firstAgentId, outcome: "completed" });
    assert.equal(kernel.snapshot().operations.find((o) => o.id === firstSessOp.id)?.grantState?.nudgeCount, 1);
    await kernel.handleAgentEvent({ type: "turn.after", agentId: firstAgentId, outcome: "failed", errorMessage: "network" });
    assert.equal(kernel.snapshot().operations.find((o) => o.id === firstSessOp.id)?.grantState?.nudgeCount, 2);

    // Reset nudge counter works before hitting cap
    await kernel.handleDriverAction(firstSessOp.id, "reset_nudge");
    assert.equal(kernel.snapshot().operations.find((o) => o.id === firstSessOp.id)?.grantState?.nudgeCount, 0);

    // Now hit cap: 1 -> 2 -> blocked!
    await kernel.handleAgentEvent({ type: "turn.after", agentId: firstAgentId, outcome: "completed" });
    await kernel.handleAgentEvent({ type: "turn.after", agentId: firstAgentId, outcome: "completed" });
    await kernel.handleAgentEvent({ type: "turn.after", agentId: firstAgentId, outcome: "completed" });

    const blockedSnap = kernel.snapshot();
    assert.equal(blockedSnap.goals[0].status, "blocked");
    assert.equal(blockedSnap.goals[0].blockReason?.kind, "guardrail");
    // Transient session handle released; persistent git-branch worktree STILL active!
    assert.equal(blockedSnap.operations.find((o) => o.id === firstSessOp.id)?.status, "released");
    const gitOp = blockedSnap.operations.find((o) => o.ownerId === goalId && o.lifetime === "persistent")!;
    assert.equal(gitOp.status, "active");

    // 4. Resume reuses original agentId with user feedback!
    const promptsBeforeResume = adapter.prompts.length;
    await kernel.actOnGoal(goalId, "resume", "继续修完最后两个文件");
    assert.equal(kernel.snapshot().goals[0].status, "active");
    assert.equal(adapter.launched.length, 1); // Did NOT spawn a new agent
    assert.equal(adapter.prompts.length, promptsBeforeResume + 1);
    assert.equal(adapter.prompts.at(-1)?.agentId, firstAgentId);
    assert.match(adapter.prompts.at(-1)?.prompt ?? "", /继续修完最后两个文件/);

    // 5. Stall watchdog blocks after stallTimeoutMinutes (10 min)
    advanceMinutes(11);
    await kernel.tick();
    assert.equal(kernel.snapshot().goals[0].status, "blocked");
    assert.match(kernel.snapshot().goals[0].blockReason?.summary ?? "", /超过 10 分钟/);

    // 6. Relay launches a FRESH agent in the EXACT SAME persistent git worktree!
    await kernel.actOnGoal(goalId, "relay", "接手继续");
    assert.equal(kernel.snapshot().goals[0].status, "active");
    assert.equal(adapter.launched.length, 2);
    assert.equal(adapter.launched[1].workspaceId, firstWorkspaceId);
    assert.equal(adapter.worktrees.length, 1); // Reused existing worktree!
    assert.match(adapter.launched[1].prompt, /relaying an interrupted session in the SAME workspace/);
  });

  it("supports pure non-Git goals and goal archiving without breaking downstream dependencies", async () => {
    const { kernel, adapter } = createHarness();
    await kernel.initialize();

    const snap1 = await kernel.saveGoal({
      title: "竞品调研报告",
      intent: "输出竞品分析文档，不涉及 Git 分支",
      priority: 2,
      dependencies: [],
      bindings: [],
      quickSession: { provider: "codex", cwd: "/tmp/research" },
    });
    const researchGoal = snap1.goals[0];

    const snap2 = await kernel.saveGoal({
      title: "产品立项评审",
      intent: "基于调研报告撰写立项书",
      priority: 2,
      dependencies: [researchGoal.id],
      bindings: [],
      quickSession: { provider: "codex", cwd: "/tmp/research" },
    });
    const followUpGoal = snap2.goals[1];

    await kernel.tick();
    assert.equal(adapter.worktrees.length, 0);
    assert.equal(adapter.localWorkspaces.length, 1);
    assert.equal(adapter.launched.length, 1);

    // Submit non-Git goal -> review -> complete
    await kernel.signalGoal(researchGoal.id, { action: "submit", summary: "报告已输出至 docs/report.md" });
    assert.equal(kernel.snapshot().goals.find((g) => g.id === researchGoal.id)?.status, "review");
    assert.equal(kernel.snapshot().inbox.some((i) => i.kind === "review" && i.goalId === researchGoal.id), true);

    await kernel.actOnGoal(researchGoal.id, "complete");
    assert.equal(kernel.snapshot().goals.find((g) => g.id === researchGoal.id)?.status, "done");

    // Batch archive finished goals -> archivedAt set, status remains "done"
    await kernel.archiveFinishedGoals();
    const archived = kernel.snapshot().goals.find((g) => g.id === researchGoal.id)!;
    assert.ok(archived.archivedAt);
    assert.equal(archived.status, "done");

    // Downstream goal still unlocks because archived upstream retains status="done"!
    await kernel.tick();
    assert.equal(kernel.snapshot().goals.find((g) => g.id === followUpGoal.id)?.status, "active");

    // Unarchive works cleanly
    await kernel.actOnGoal(researchGoal.id, "unarchive");
    assert.equal(kernel.snapshot().goals.find((g) => g.id === researchGoal.id)?.archivedAt, null);
  });

  it("allows creating title-only goals and deleting goals with full handle & dependency cleanup", async () => {
    const { kernel, adapter } = createHarness();
    await kernel.initialize();

    const s1 = await kernel.saveGoal({
      title: "仅填标题的快捷目标",
      intent: "",
      priority: 2,
      dependencies: [],
      bindings: [],
      quickSession: { provider: "codex" },
    });
    const g1 = s1.goals[0];
    assert.equal(g1.intent, "");

    const s2 = await kernel.saveGoal({
      title: "依赖前者的目标",
      intent: "等待前者",
      priority: 2,
      dependencies: [g1.id],
      bindings: [],
    });
    const g2 = s2.goals[1];

    await kernel.tick();
    assert.equal(adapter.launched.length, 1);
    assert.match(adapter.launched[0].prompt, /仅填标题的快捷目标/);

    // Deleting active goal g1 stops its agent, removes its operations, and removes g1 from g2.dependencies
    const afterRemove = await kernel.removeGoal(g1.id);
    assert.equal(afterRemove.goals.length, 1);
    assert.equal(afterRemove.goals[0].id, g2.id);
    assert.deepEqual(afterRemove.goals[0].dependencies, []);
    assert.equal(afterRemove.operations.some((o) => o.ownerId === g1.id), false);
    assert.equal(adapter.stopped.includes(adapter.launched[0].agentId), true);
  });

  it("opens dedicated AI-native studio sessions for goal and resource creation without binding to watchdog", async () => {
    const { kernel, adapter } = createHarness();
    await kernel.initialize();

    const goalSess = await kernel.openStudioSession({ kind: "goal" });
    assert.equal(goalSess.workspaceId, "ws-mission-studio");
    assert.equal(adapter.studioSessions.length, 1);
    assert.equal(adapter.studioSessions[0].studioDir, "/tmp/paseo-mission-studio");
    assert.equal(adapter.studioSessions[0].labels["mission.studio"], "goal");
    assert.match(adapter.studioSessions[0].systemPrompt, /goal_create/);

    const resSess = await kernel.openStudioSession({ kind: "resource" });
    assert.equal(resSess.workspaceId, "ws-mission-studio");
    assert.equal(adapter.studioSessions.length, 2);
    assert.equal(adapter.studioSessions[1].labels["mission.studio"], "resource");
    assert.match(adapter.studioSessions[1].systemPrompt, /resource_save/);

    // Studio sessions are NOT bound as agent-session handles -> turn.after must NOT auto-nudge them!
    await kernel.handleAgentEvent({ type: "turn.after", agentId: goalSess.agentId, outcome: "completed" });
    assert.equal(adapter.prompts.length, 0);
  });
});
