import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { computationRegistrationSchema, goalInputSchema } from "../shared/contracts.ts";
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
        nextSystemPrompt.push(
          `## Long-running computations
You own task-specific progress collection. Inspect the actual existing logs, APIs, queue state, metrics, or artifacts, then write and run an independent observer suited to that source. Choose its language, location, and launch command for the task environment. The plugin only validates and consumes task JSON; it does not supply a collector or prescribe a log format, CLI, or stdout protocol.
Do not modify business/training code, restart an existing task, or signal the business process to enable monitoring. The observer reads existing signals and writes a separate report file; stopping the observer must not stop the business process.
Before ending a turn that waits for a long-running computation:
1. Bind this session to its goal if needed.
2. Inspect the real progress signal and implement the independent observer in the task workspace. Keep source paths separate from the report output.
3. Start it independently of this Agent turn and verify that it produces valid observations without altering the business process or its source data.
4. Call goal_track_computation with a new unique run id, title, goalId, and absolute progressPath on this host. If supplied, pid must identify the BUSINESS process on this host, not the observer; omit it for remote or non-process sources.
Report protocol: atomically replace a UTF-8 regular file of at most 64 KiB, using a same-directory temporary file and rename. Example: {"taskId":"<registered id>","status":"running","progress":null,"message":"observed evidence"}. taskId must match the registered run. status is running|stalled|completed|failed|canceled; progress is a finite number 0-100 or null; message is at most 2000 characters. The file modification time is the heartbeat; refresh valid observations more often than staleAfterMs (default 10 minutes), even when progress is unchanged.
Optional timing fields: startedAt is the actual business job start; estimatedCompletionAt is its evidence-based expected finish. Both use ISO timestamps with timezone. Omit a field to preserve its last value, or send null to clear it. Without startedAt the UI labels registration time as the fallback; without an estimate the UI extrapolates from elapsed wall time and positive progress, or shows pending when progress is unknown or zero. Update or clear estimates when evidence changes.
Derive values from evidence, including the actual scope of counters; keep unknown progress null and identify estimates in message. Report stalled for an observed recoverable anomaly, and running when it recovers. Process exit or 100% alone does not establish success. Report completed, failed, or canceled only when the source supports that outcome; these terminal states are final for a run, so use a new id for another run.
If collection fails, retry without advancing the last valid heartbeat; a monitor outage is not proof of business failure. Describe unavailable signals or blockers instead of fabricating observations.
The tracker consumes reports while this session is idle. Task completion does not complete its goal. Automatic nudging requires separate user authorization in goal settings and cannot be authorized through goal_save.`,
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
          name: "goal_track_computation",
          title: "Monitor Background Computation",
          description:
            "Register progress from an independent observer you write for the task's actual existing signals; no business code changes are required. Start the observer and verify its atomic JSON output before registration: taskId matching the unique run id, status running|stalled|completed|failed|canceled, progress 0-100 or null, and optional message, startedAt and estimatedCompletionAt (ISO timestamps with timezone). progressPath is a local absolute path; optional pid is the local business process, not the observer. Unknown progress stays null; collection failure must not fabricate business failure. Cannot authorize automatic nudging.",
          input: computationRegistrationSchema,
          async execute(input) {
            const t = await options.getTracker();
            if (!t) return { isError: true, text: "Goal tracker not ready." };
            const snap = await t.registerComputation(input, request.agentId);
            const task = snap.goals.find((goal) => goal.id === input.goalId)?.tasks.find((item) => item.id === input.id);
            return { text: `Monitoring computation ${input.id}: ${task?.status ?? "registered"}, progress ${task?.progress ?? "unknown"}%. Auto-nudge follows the user's separate goal setting.` };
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
