import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { accessModeSchema, desiredBindingSchema, lifetimeSchema, resourceInputSchema } from "../shared/contracts.ts";
import { isAllowlistedMissionToolPermission } from "./allowlist.ts";
import type { MissionKernel } from "./kernel.ts";
import type { PaseoCliAdapter } from "./paseo-client.ts";

export function registerKernelHooks(
  server: PluginServerContext,
  options: {
    getKernel: () => Promise<MissionKernel | null>;
    adapter: PaseoCliAdapter;
    triggerTick: () => void;
  },
): () => void {
  const cleanups: (() => void)[] = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, context) => {
      options.adapter.attachPaseo(context.paseo);
      const kernel = await options.getKernel();
      if (!kernel) return;

      const boundGoal = kernel.findGoalByAgentId(request.agentId);
      const goalId = boundGoal?.id ?? request.labels["mission.goal"] ?? null;
      const ownerId = goalId ?? request.agentId;
      const ownerLabel = boundGoal?.title ?? `Agent ${request.agentId.slice(0, 8)}`;

      const mergedCtx = kernel.mergedContextForOwner(ownerId);
      const nextEnv = { ...request.env, ...(mergedCtx.env ?? {}) };
      const nextSystemPrompt = [...(request.appendSystemPrompt ?? [])];
      if (mergedCtx.promptHints && mergedCtx.promptHints.length > 0) {
        nextSystemPrompt.push(`## Active Mission Resource Context\n${mergedCtx.promptHints.map((h) => `- ${h}`).join("\n")}`);
      }
      if (request.labels["mission.studio"]) {
        nextSystemPrompt.push(
          `## Live Mission Control Snapshot\n${kernel.inspectGoalsText()}\n\n${kernel.inspectResourcesText()}`,
        );
      }

      const nextTools = [
        ...request.tools,
        defineAgentTool({
          name: "resource_inspect",
          title: "Inspect All Resources & Operations",
          description: "Inspect all mounted resources showing Total items, Free capacity (shared/exclusive), Active handles, and Pending acquire/write operations.",
          input: z.object({}),
          async execute() {
            const k = await options.getKernel();
            return k ? { text: k.inspectResourcesText() } : { isError: true, text: "Mission kernel not ready." };
          },
        }),
        defineAgentTool({
          name: "resource_save",
          title: "Mount or Update Resource",
          description: "Mount a new resource or update an existing resource (driverType: generic | git-branch | agent-session | custom external driver) with items, config, and policy.",
          input: resourceInputSchema,
          async execute(input) {
            const k = await options.getKernel();
            if (!k) return { isError: true, text: "Mission kernel not ready." };
            const snap = await k.saveResource(input);
            options.triggerTick();
            const saved = input.id ? snap.resources.find((r) => r.id === input.id) : snap.resources[snap.resources.length - 1];
            return { text: `Saved resource "${saved?.name ?? input.name}" (id: ${saved?.id ?? ""}, driver: ${saved?.driverType ?? input.driverType}).` };
          },
        }),
        defineAgentTool({
          name: "goal_inspect",
          title: "Inspect All Goals",
          description: "List existing goals in Mission Control with their IDs, statuses, priorities, dependencies, and bound resources.",
          input: z.object({}),
          async execute() {
            const k = await options.getKernel();
            return k ? { text: k.inspectGoalsText() } : { isError: true, text: "Mission kernel not ready." };
          },
        }),
        defineAgentTool({
          name: "resource_acquire",
          title: "Acquire Resource Handle",
          description: "Request a `shared` (read/non-exclusive) or `exclusive` handle on any resource.",
          input: z.object({
            resourceId: z.string().trim().min(1),
            itemId: z.string().trim().min(1).nullable().optional(),
            mode: accessModeSchema.optional(),
            lifetime: lifetimeSchema.optional(),
            reason: z.string().trim().max(2000).optional(),
          }),
          async execute(input, toolCtx) {
            const k = await options.getKernel();
            if (!k) return { isError: true, text: "Mission kernel not ready." };
            const { operation } = await k.submitOperation(
              {
                kind: "acquire",
                resourceId: input.resourceId,
                itemId: input.itemId ?? null,
                ownerId,
                ownerLabel,
                ownerAgentId: request.agentId,
                mode: input.mode,
                lifetime: input.lifetime,
                reason: input.reason ?? "申请使用资源",
              },
              toolCtx.paseo,
            );
            options.triggerTick();
            return {
              text:
                operation.status === "active"
                  ? `Acquired immediately (opId: ${operation.id}, itemId: ${operation.itemId}, mode: ${operation.mode}). Call resource_release when done.`
                  : `Acquire request ${operation.id} submitted and pending approval.`,
            };
          },
        }),
        defineAgentTool({
          name: "resource_write",
          title: "Submit Resource Write / Admission",
          description: "Submit a write operation against a resource (e.g. merge a Git branch into main). Creating branches and committing locally are free; merging into the target branch uses resource_write.",
          input: z.object({
            resourceId: z.string().trim().min(1),
            itemId: z.string().trim().min(1).nullable().optional(),
            sourceHandleId: z.string().trim().min(1).nullable().optional(),
            summary: z.string().trim().min(1).max(8000),
            checks: z.string().trim().max(4000).optional(),
            payload: z.record(z.string(), z.unknown()).optional(),
          }),
          async execute(input, toolCtx) {
            const k = await options.getKernel();
            if (!k) return { isError: true, text: "Mission kernel not ready." };
            const { operation } = await k.submitOperation(
              {
                kind: "write",
                resourceId: input.resourceId,
                itemId: input.itemId ?? null,
                ownerId,
                ownerLabel,
                ownerAgentId: request.agentId,
                reason: input.summary,
                sourceHandleId: input.sourceHandleId ?? null,
                writePayload: { ...(input.payload ?? {}), summary: input.summary, ...(input.checks ? { checks: input.checks } : {}) },
              },
              toolCtx.paseo,
            );
            options.triggerTick();
            return {
              text:
                operation.status === "applied"
                  ? `Write applied immediately (opId: ${operation.id}).`
                  : `Write operation ${operation.id} submitted for review/approval.`,
            };
          },
        }),
        defineAgentTool({
          name: "resource_decide",
          title: "Approve or Reject Pending Resource Operation",
          description: "Approve or reject any pending `acquire` or `write` operation in Mission Control.",
          input: z.object({
            opId: z.string().trim().min(1),
            decision: z.enum(["approve", "reject"]),
            itemId: z.string().trim().min(1).optional(),
            payloadPatch: z.record(z.string(), z.unknown()).optional(),
            note: z.string().trim().max(2000).optional(),
          }),
          async execute(input, toolCtx) {
            const k = await options.getKernel();
            if (!k) return { isError: true, text: "Mission kernel not ready." };
            await k.decideOperation(
              {
                opId: input.opId,
                decision: input.decision,
                decidedBy: "agent",
                itemId: input.itemId,
                payloadPatch: input.payloadPatch,
                note: input.note,
              },
              toolCtx.paseo,
            );
            options.triggerTick();
            return { text: `Operation ${input.opId} ${input.decision}d.` };
          },
        }),
        defineAgentTool({
          name: "resource_release",
          title: "Release Resource Handle",
          description: "Release an active resource handle back to its ledger (idempotent, no hard owner constraint).",
          input: z.object({
            opId: z.string().trim().min(1),
            note: z.string().trim().max(2000).optional(),
          }),
          async execute(input) {
            const k = await options.getKernel();
            if (!k) return { isError: true, text: "Mission kernel not ready." };
            await k.releaseOperation(input.opId, input.note);
            options.triggerTick();
            return { text: `Released resource handle ${input.opId}.` };
          },
        }),
        defineAgentTool({
          name: "goal_create",
          title: "Create Goal",
          description: "Create a new flat goal in Mission Control with optional dependencies, explicit bindings, or quickGit / quickSession shortcuts.",
          input: z.object({
            title: z.string().trim().min(1).max(200),
            intent: z.string().trim().max(20_000).optional(),
            priority: z.number().int().min(0).max(3).optional(),
            dependencies: z.array(z.string()).max(50).optional(),
            bindings: z.array(desiredBindingSchema).max(50).optional(),
            quickGit: z.object({ repoPath: z.string().trim().min(1), targetBranch: z.string().trim().min(1).optional() }).optional(),
            quickSession: z.object({ provider: z.string().trim().min(1).optional(), cwd: z.string().trim().optional() }).optional(),
          }),
          async execute(input) {
            const k = await options.getKernel();
            if (!k) return { isError: true, text: "Mission kernel not ready." };
            const snap = await k.saveGoal({
              title: input.title,
              intent: input.intent ?? "",
              priority: input.priority ?? 2,
              dependencies: input.dependencies ?? [],
              bindings: input.bindings ?? [],
              ...(input.quickGit ? { quickGit: { repoPath: input.quickGit.repoPath, targetBranch: input.quickGit.targetBranch ?? "HEAD" } } : {}),
              ...(input.quickSession ? { quickSession: { provider: input.quickSession.provider ?? "codex", cwd: input.quickSession.cwd } } : {}),
            });
            options.triggerTick();
            const created = snap.goals[snap.goals.length - 1];
            return { text: `Created goal "${created.title}" (id: ${created.id}).` };
          },
        }),
      ];

      if (goalId) {
        nextTools.push(
          defineAgentTool({
            name: "goal_signal",
            title: "Signal Goal Escalation or Completion",
            description: "Escalate a decision/blocker to the user (`escalate`) or submit a non-write goal for review (`submit`).",
            input: z.object({
              action: z.enum(["escalate", "submit"]),
              summary: z.string().trim().min(1).max(8000),
              checks: z.string().trim().max(4000).optional(),
              options: z.array(z.string().trim().min(1).max(300)).max(8).optional(),
              recommendation: z.string().trim().max(1000).optional(),
            }),
            async execute(input) {
              const k = await options.getKernel();
              if (!k) return { isError: true, text: "Mission kernel not ready." };
              await k.signalGoal(goalId, input);
              options.triggerTick();
              return { text: input.action === "escalate" ? "Escalated to user." : "Goal submitted for review." };
            },
          }),
        );
      }

      return { ...request, env: nextEnv, appendSystemPrompt: nextSystemPrompt, tools: nextTools };
    }),
  );

  cleanups.push(
    server.addHook("terminal.create.before", async ({ request }, context) => {
      options.adapter.attachPaseo(context.paseo);
      const kernel = await options.getKernel();
      if (!kernel) return;
      const goal = kernel.findGoalByWorkspaceId(request.workspaceId);
      if (!goal) return;
      const ctx = kernel.mergedContextForOwner(goal.id);
      if (!ctx.env || Object.keys(ctx.env).length === 0) return;
      return { ...request, env: { ...request.env, ...ctx.env } };
    }),
  );

  cleanups.push(
    server.addHook("agent.permission.before", async ({ agent, request }, context) => {
      options.adapter.attachPaseo(context.paseo);
      const kernel = await options.getKernel();
      if (!kernel) return;

      if (kernel.getSettings().autoApproveMissionTools && isAllowlistedMissionToolPermission(request)) {
        try {
          await context.paseo.agents.ref(agent.id).respondToPermission({
            requestId: request.id,
            response: { behavior: "allow" },
          });
          return;
        } catch (err) {
          console.error(`Auto-approving mission tool failed for ${agent.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const goal = kernel.findGoalByAgentId(agent.id);
      if (!goal) return;
      await kernel.signalGoal(goal.id, {
        action: "escalate",
        kind: "permission",
        summary: "Agent 正在请求 Paseo 权限审批，请打开会话批准或拒绝。",
        options: ["打开会话审批"],
      });
    }),
  );

  cleanups.push(
    server.addHook("agent.permission.after", async ({ agent }, context) => {
      options.adapter.attachPaseo(context.paseo);
      const kernel = await options.getKernel();
      await kernel?.handleAgentEvent({ type: "permission.after", agentId: agent.id }, context.paseo);
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, outcome }, context) => {
      options.adapter.attachPaseo(context.paseo);
      const kernel = await options.getKernel();
      const errMsg = outcome.kind === "failed" ? outcome.error.message : outcome.kind === "canceled" ? outcome.reason : undefined;
      await kernel?.handleAgentEvent({ type: "turn.after", agentId: agent.id, outcome: outcome.kind, errorMessage: errMsg }, context.paseo);
      options.triggerTick();
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }, context) => {
      options.adapter.attachPaseo(context.paseo);
      const kernel = await options.getKernel();
      await kernel?.handleAgentEvent({ type: "closed", agentId: agent.id }, context.paseo);
      options.triggerTick();
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      options.adapter.attachPaseo(context.paseo);
      const kernel = await options.getKernel();
      await kernel?.handleAgentEvent({ type: "archived", agentId: agent.id }, context.paseo);
      options.triggerTick();
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
