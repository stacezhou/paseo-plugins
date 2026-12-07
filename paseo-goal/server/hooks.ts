import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { goalInputSchema } from "../shared/contracts.ts";
import { isAllowlistedGoalToolPermission } from "./allowlist.ts";
import { extractParentSessionKey, type FleetBridge, type PaseoApi } from "./fleet.ts";
import { formatKeyResults, type GoalTrackerEngine } from "./tracker.ts";

export function registerTrackerHooks(
  server: PluginServerContext,
  options: {
    getTracker: () => Promise<GoalTrackerEngine | null>;
    fleet: FleetBridge;
    onPaseo?: (paseo: PaseoApi) => void;
  },
): () => void {
  const cleanups: (() => void)[] = [];

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, context) => {
      options.onPaseo?.(context.paseo);
      const tracker = await options.getTracker();
      if (!tracker) return;

      const selfId = tracker.getSelfHostId();
      const boundGoals = tracker.findGoalsForSession(selfId, request.agentId);
      const nextSystemPrompt = [...(request.appendSystemPrompt ?? [])];
      if (boundGoals.length > 0) {
        nextSystemPrompt.push(
          `## Bound Paseo Goals\nThis session is advancing:\n${boundGoals
            .map(
              (g) =>
                `- [${g.status}${typeof g.progress === "number" ? ` ${g.progress}%` : ""}] ${g.title} (id: ${g.id}${g.dueAt ? `, due: ${g.dueAt}` : ""})${formatKeyResults(g).map((line) => `\n  ${line}`).join("")}`,
            )
            .join("\n")}\nUse \`goal_list\` / \`goal_save\` to update \`progress\` (0-100), add nested sub-goals (\`parentId\`) or dependencies (\`dependencies\`), set \`status: "in_review"\` when ready for human approval/review, or \`status: "done"\` when complete. Key results measure verified outcomes separately from task progress. Update metric KR currentValue after measurement, or boolean KR completed only after verification. Supplying keyResults replaces the list: retain the other entries and existing IDs; omit keyResults to preserve it. KRs do not automatically complete the goal.`,
        );
      }

      const nextTools = [
        ...request.tools,
        defineAgentTool({
          name: "goal_list",
          title: "List Goals & Health Radar",
          description:
            "Inspect the nested goal tree including progress, key results and their IDs/measurements/verification/deadlines, health status, dependencies, due dates, durations, and bound cross-host Paseo sessions.",
          input: z.object({}),
          async execute() {
            const t = await options.getTracker();
            return t ? { text: t.formatGoalsReport() } : { isError: true, text: "Goal tracker not ready." };
          },
        }),
        defineAgentTool({
          name: "goal_save",
          title: "Create or Update Goal",
          description:
            "Create a nested goal/sub-goal or update an existing goal (parentId, dependencies, progress 0-100, startAt, dueAt, status todo|in_progress|in_review|done, recoveryMode). dueAt accepts ISO timestamps with explicit timezone for hourly deadlines (e.g. 2026-12-07T18:00:00+08:00); legacy YYYY-MM-DD means end of that day. keyResults replaces the entire KR list (preserve other entries and IDs, omit to preserve, [] to clear). Each KR has title, optional id, kind metric|boolean, currentValue, targetValue, comparison gte|lte, unit, independent dueAt; metric completion is automatic, boolean completed requires verified evidence. KR completion does not change goal execution progress/status.",
          input: goalInputSchema,
          async execute(input) {
            const t = await options.getTracker();
            if (!t) return { isError: true, text: "Goal tracker not ready." };
            const snap = await t.saveGoal(input, { kind: "agent_tool" });
            const saved = input.id ? snap.goals.find((g) => g.id === input.id) : snap.goals[snap.goals.length - 1];
            return {
              text: `Saved goal "${saved?.title ?? input.title}" (id: ${saved?.id ?? ""}, status: ${saved?.status ?? "todo"}, progress: ${saved?.progress ?? 0}%, KR: ${saved?.keyResults.filter((result) => result.completed).length ?? 0}/${saved?.keyResults.length ?? 0}).${saved?.keyResults.length ? `\n${formatKeyResults(saved).join("\n")}` : ""}`,
            };
          },
        }),
        defineAgentTool({
          name: "goal_bind_session",
          title: "Bind or Unbind Paseo Session to Goal",
          description:
            "Bind or unbind a Paseo agent session (defaults to this session; optionally pass serverId for another host) to a goal.",
          input: z.object({
            goalId: z.string().trim().min(1),
            action: z.enum(["bind", "unbind"]).default("bind"),
            agentId: z.string().trim().min(1).optional(),
            serverId: z.string().trim().min(1).optional(),
          }),
          async execute(input) {
            const t = await options.getTracker();
            if (!t) return { isError: true, text: "Goal tracker not ready." };
            const targetAgentId = input.agentId ?? request.agentId;
            const targetServerId = input.serverId ?? t.getSelfHostId();
            if (input.action === "unbind") {
              await t.unbindSession(input.goalId, targetAgentId, targetServerId);
              return { text: `Unbound session ${targetServerId}:${targetAgentId} from goal ${input.goalId}.` };
            }
            await t.bindSession({
              goalId: input.goalId,
              serverId: targetServerId,
              agentId: targetAgentId,
              workspaceId: request.workspaceId,
              title: request.title ?? undefined,
              provider: request.provider,
            });
            return { text: `Bound session ${targetServerId}:${targetAgentId} to goal ${input.goalId}.` };
          },
        }),
        defineAgentTool({
          name: "goal_delete",
          title: "Delete Goal",
          description: "Delete a goal by ID. Set cascade=true to also delete nested sub-goals; default re-parents direct children.",
          input: z.object({
            id: z.string().trim().min(1),
            cascade: z.boolean().optional(),
          }),
          async execute(input) {
            const t = await options.getTracker();
            if (!t) return { isError: true, text: "Goal tracker not ready." };
            await t.removeGoal(input.id, Boolean(input.cascade));
            return { text: `Deleted goal ${input.id}.` };
          },
        }),
      ];

      return { ...request, appendSystemPrompt: nextSystemPrompt, tools: nextTools };
    }),
  );

  cleanups.push(
    server.addHook("agent.create.after", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const tracker = await options.getTracker();
      if (!tracker) return;

      const selfId = tracker.getSelfHostId();
      const parentSessionKey = extractParentSessionKey(selfId, agent.parentAgentId, undefined);
      if (parentSessionKey && !agent.background) {
        await tracker.handleHandoffDiscovered({
          serverId: selfId,
          hostLabel: tracker.getSelfHostLabel(),
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title,
          provider: agent.provider,
          parentSessionKey,
          background: agent.background,
          metadata: (agent.metadata ?? {}) as Record<string, unknown>,
        });
      }
      void tracker.syncFleet(context.paseo).catch(() => undefined);
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const tracker = await options.getTracker();
      if (!tracker) return;
      await tracker.onTurnBefore({
        serverId: tracker.getSelfHostId(),
        id: agent.id,
        workspaceId: agent.workspaceId,
        title: agent.title,
        provider: agent.provider,
      });
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      options.onPaseo?.(context.paseo);
      const tracker = await options.getTracker();
      if (!tracker) return;
      const selfId = tracker.getSelfHostId();
      const bound = tracker.findGoalsForSession(selfId, agent.id);
      const summary =
        bound.length > 0 && outcome.kind !== "canceled"
          ? await options.fleet.fetchLastTurnSummary(selfId, agent.id, turnId).catch(() => null)
          : null;
      await tracker.onTurnAfter(
        {
          serverId: selfId,
          id: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title,
          provider: agent.provider,
        },
        outcome.kind,
        summary,
      );
    }),
  );

  cleanups.push(
    server.addHook("agent.permission.before", async ({ agent, request }, context) => {
      options.onPaseo?.(context.paseo);
      if (isAllowlistedGoalToolPermission(request)) {
        try {
          await context.paseo.agents.ref(agent.id).respondToPermission({
            requestId: request.id,
            response: { behavior: "allow" },
          });
          return;
        } catch (err) {
          console.error(`Auto-approving goal tool failed for ${agent.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const tracker = await options.getTracker();
      if (!tracker) return;
      await tracker.onPermissionBefore(
        tracker.getSelfHostId(),
        agent.id,
        request.id,
        typeof (request as { title?: unknown }).title === "string" ? (request as { title: string }).title : undefined,
      );
    }),
  );

  cleanups.push(
    server.addHook("agent.permission.after", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const tracker = await options.getTracker();
      if (!tracker) return;
      await tracker.onPermissionAfter(tracker.getSelfHostId(), agent.id);
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const tracker = await options.getTracker();
      if (!tracker) return;
      await tracker.onSessionClosed(tracker.getSelfHostId(), agent.id, false);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const tracker = await options.getTracker();
      if (!tracker) return;
      await tracker.onSessionClosed(tracker.getSelfHostId(), agent.id, true);
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
