import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  buildAgentGoalBindingPatch,
  buildWorkspacePendingBindingPatch,
  isBindingForHost,
  parseAgentGoalBinding,
  parseWorkspacePendingBinding,
  type GoalBindingSelection,
  type PendingWorkspaceGoalBinding,
} from "../shared/binding-metadata.ts";
import {
  commentAttentionKindSchema,
  computationRegistrationSchema,
  goalInputSchema,
  goalStatusSchema,
  type Goal,
  type GoalCommentEntry,
  type GoalTimelineListOutput,
  type TrackerSnapshot,
} from "../shared/contracts.ts";
import type { HubConnectionConfig } from "../shared/hub-protocol.ts";
import { getEffectiveBoundSessions, makeSessionKey } from "../shared/health.ts";
import { isAllowlistedGoalToolPermission } from "./allowlist.ts";
import { extractParentSessionKey, type FleetBridge, type PaseoApi } from "./fleet.ts";
import type { HubDaemonAgent, HubRpcClient } from "./hub-client.ts";
import {
  computeResourceCapacityView,
  leaseBudgetCapSchema,
  leaseOwnerTypeSchema,
  leaseYieldHintSchema,
  leaseYieldModeSchema,
  speculativeBranchStatusSchema,
} from "../shared/resources.ts";
import type { ResourceManagerEngine } from "./resource-engine.ts";
import { formatKeyResults, type GoalTrackerEngine } from "./tracker.ts";

export interface HubRuntime {
  config: HubConnectionConfig;
  rpc: HubRpcClient;
  agent: HubDaemonAgent;
}

function formatSnapshotIssuesReport(snapshot: TrackerSnapshot): string {
  const active = snapshot.goals.filter((g) => !g.archivedAt);
  if (active.length === 0) return "No active issues in Issue Hub.";
  const lines = active.map((g) => {
    const idPart = g.identifier ? `${g.identifier} (${g.id})` : g.id;
    const prog = typeof g.progress === "number" ? ` ${g.progress}%` : "";
    const labels = g.labels.length ? ` [${g.labels.map((l) => `#${l}`).join(" ")}]` : "";
    const due = g.dueAt ? ` · due ${g.dueAt}` : "";
    const sessions = g.sessions.length ? ` · ${g.sessions.length} session(s)` : "";
    const krs = g.keyResults.length
      ? `\n${formatKeyResults(g).map((line) => `  ${line}`).join("\n")}`
      : "";
    return `- [${g.status}${prog}] ${idPart}: ${g.title}${labels}${due}${sessions}${krs}`;
  });
  return `Issue Hub (${active.length} active issues, ${snapshot.hosts.filter((h) => h.status === "online").length}/${snapshot.hosts.length} hosts online):\n${lines.join("\n")}`;
}

export function registerTrackerHooks(
  server: PluginServerContext,
  options: {
    getTracker: () => Promise<GoalTrackerEngine | null>;
    getResourceManager?: () => Promise<ResourceManagerEngine | null>;
    getHubRuntime?: () => HubRuntime | null;
    fleet: FleetBridge;
    onPaseo?: (paseo: PaseoApi) => void;
  },
): () => void {
  const cleanups: (() => void)[] = [];
  const pendingWorkspaceBindings = new Map<string, PendingWorkspaceGoalBinding>();
  const consumedWorkspaceNonces = new Set<string>();
  const consumedAgentCreates = new Set<string>();
  const remoteAgentIssueBindings = new Map<string, { goalId: string; hubServerId: string; label: string | null }>();

  const rememberBounded = (set: Set<string>, value: string, maxSize = 500) => {
    set.add(value);
    if (set.size > maxSize) {
      const oldest = set.values().next().value;
      if (oldest !== undefined) set.delete(oldest);
    }
  };

  const consumePendingWorkspaceBinding = async (
    workspaceId: string | null,
    paseo: PaseoApi,
  ): Promise<PendingWorkspaceGoalBinding | null> => {
    if (!workspaceId) return null;
    let pending = pendingWorkspaceBindings.get(workspaceId) ?? null;
    if (!pending) {
      const refreshed = await paseo.workspaces?.ref?.(workspaceId)?.refresh?.().catch(() => null);
      pending = parseWorkspacePendingBinding(
        (refreshed?.metadata ?? null) as Readonly<Record<string, unknown>> | null,
      );
    }
    if (!pending) return null;
    pendingWorkspaceBindings.delete(workspaceId);
    if (consumedWorkspaceNonces.has(pending.nonce)) return null;
    rememberBounded(consumedWorkspaceNonces, pending.nonce);
    void paseo.workspaces?.ref?.(workspaceId)
      ?.setMetadata?.(buildWorkspacePendingBindingPatch(null))
      .catch(() => undefined);
    return pending;
  };

  const applyCreationGoalBinding = async (input: {
    tracker: GoalTrackerEngine;
    paseo: PaseoApi;
    selfId: string;
    agentId: string;
    workspaceId: string | null;
    title: string | null;
    provider: string;
    metadata: Readonly<Record<string, unknown>> | null | undefined;
    allowWorkspaceFallback: boolean;
  }): Promise<void> => {
    const agentBinding = parseAgentGoalBinding(input.metadata);
    let binding: GoalBindingSelection | null = agentBinding?.pendingBind ? agentBinding : null;
    let cameFromWorkspace = false;

    if (!binding && input.allowWorkspaceFallback && input.workspaceId) {
      const pending = await consumePendingWorkspaceBinding(input.workspaceId, input.paseo);
      if (pending) {
        binding = pending;
        cameFromWorkspace = true;
      }
    }

    if (!binding) return;
    const dedupeKey = `${input.agentId}:${binding.goalId}`;
    if (consumedAgentCreates.has(dedupeKey)) return;
    rememberBounded(consumedAgentCreates, dedupeKey);

    if (isBindingForHost(binding.hubServerId, input.selfId)) {
      const alreadyBound = input.tracker
        .findGoalsForSession(input.selfId, input.agentId)
        .some((g) => g.id === binding.goalId || g.identifier.toUpperCase() === binding.goalId.toUpperCase());
      if (alreadyBound) return;
      try {
        await input.tracker.bindSession({
          goalId: binding.goalId,
          serverId: input.selfId,
          hostLabel: input.tracker.getSelfHostLabel(),
          agentId: input.agentId,
          workspaceId: input.workspaceId,
          title: input.title ?? undefined,
          provider: input.provider,
        });
      } catch (err) {
        console.error(
          `Auto-binding new agent ${input.agentId} to goal ${binding.goalId} failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
      return;
    }

    // Target goal lives on another Hub host: persist pendingBind on the agent
    // so that Hub's syncFleet binds it without awaiting inside agent.open.before.
    if (cameFromWorkspace) {
      void input.paseo.agents?.ref?.(input.agentId)
        ?.setMetadata?.(buildAgentGoalBindingPatch(binding))
        .catch(() => undefined);
    }
  };

  cleanups.push(
    server.addHook("workspace.create.after", async ({ workspace }, context) => {
      options.onPaseo?.(context.paseo);
      const pending = parseWorkspacePendingBinding(
        workspace.metadata as Readonly<Record<string, unknown>> | undefined,
      );
      if (pending && !consumedWorkspaceNonces.has(pending.nonce)) {
        pendingWorkspaceBindings.set(workspace.id, pending);
      }
    }),
  );

  cleanups.push(
    server.addHook("agent.open.before", async ({ request }, context) => {
      options.onPaseo?.(context.paseo);
      const hub = options.getHubRuntime?.() ?? null;
      const tracker = hub ? null : await options.getTracker();
      if (!hub && !tracker) return;

      const identity = hub
        ? await hub.agent.ensureIdentity(context.paseo)
        : { serverId: await tracker!.ensureSelfHost(context.paseo), hostLabel: tracker!.getSelfHostLabel() };
      const selfId = identity.serverId;
      const openParentKey = extractParentSessionKey(selfId, null, request.labels as Record<string, string>);
      if (openParentKey && !request.background) {
        if (hub) {
          hub.agent.sendEvent({
            kind: "subagent_discovered",
            agentId: request.agentId,
            workspaceId: request.workspaceId,
            title: request.title,
            provider: request.provider,
            parentSessionKey: openParentKey,
            background: request.background,
          });
        } else {
          await tracker!.handleSubagentDiscovered({
            serverId: selfId,
            hostLabel: tracker!.getSelfHostLabel(),
            agentId: request.agentId,
            workspaceId: request.workspaceId,
            title: request.title,
            provider: request.provider,
            parentSessionKey: openParentKey,
            background: request.background,
            status: request.purpose === "history" ? "idle" : "initializing",
          });
        }
      }
      if (!request.background && request.purpose === "interactive" && request.reason === "create") {
        if (hub) {
          const agentBinding = parseAgentGoalBinding(request.metadata);
          let binding: GoalBindingSelection | null = agentBinding?.pendingBind ? agentBinding : null;
          if (!binding && !openParentKey && request.workspaceId) {
            binding = await consumePendingWorkspaceBinding(request.workspaceId, context.paseo);
          }
          if (binding) {
            const dedupeKey = `${request.agentId}:${binding.goalId}`;
            if (!consumedAgentCreates.has(dedupeKey)) {
              rememberBounded(consumedAgentCreates, dedupeKey);
              await hub.rpc.call("bindSession", {
                goalId: binding.goalId,
                serverId: selfId,
                hostLabel: identity.hostLabel,
                agentId: request.agentId,
                workspaceId: request.workspaceId,
                title: request.title ?? undefined,
                provider: request.provider,
              }).catch(() => undefined);
            }
          }
        } else {
          await applyCreationGoalBinding({
            tracker: tracker!,
            paseo: context.paseo,
            selfId,
            agentId: request.agentId,
            workspaceId: request.workspaceId,
            title: request.title,
            provider: request.provider,
            metadata: request.metadata,
            allowWorkspaceFallback: !openParentKey,
          });
        }
      }

      let boundGoals: Goal[] = [];
      let remoteBinding: { goalId: string; hubServerId: string; label: string | null } | null = null;
      if (hub) {
        const snap = (await hub.rpc.call("getSnapshot", {}).catch(() => null)) as TrackerSnapshot | null;
        if (snap) {
          const targetKey = makeSessionKey(selfId, request.agentId);
          boundGoals = snap.goals.filter(
            (g) => !g.archivedAt && getEffectiveBoundSessions(g, snap.liveSessions).some((s) => makeSessionKey(s.serverId, s.agentId) === targetKey),
          );
        }
      } else {
        boundGoals = tracker!.findGoalsForSession(selfId, request.agentId);
        const parsed = parseAgentGoalBinding(request.metadata);
        if (parsed && parsed.hubServerId && !isBindingForHost(parsed.hubServerId, selfId)) {
          remoteBinding = { goalId: parsed.goalId, hubServerId: parsed.hubServerId, label: parsed.label };
          remoteAgentIssueBindings.set(request.agentId, remoteBinding);
        }
      }

      const sessionActor = {
        kind: "agent" as const,
        label: request.title?.trim() || request.provider || request.agentId.slice(0, 8),
        serverId: selfId,
        agentId: request.agentId,
        provider: request.provider,
      };
      const nextSystemPrompt = [...(request.appendSystemPrompt ?? [])];
      if (boundGoals.length > 0 || remoteBinding) {
        const goalLines = boundGoals.length > 0
          ? await Promise.all(
              boundGoals.map(async (g) => {
                let recentComments: GoalCommentEntry[] = [];
                if (hub) {
                  const tl = (await hub.rpc
                    .call("listGoalTimeline", { goalId: g.id, kind: "comment", limit: 5 })
                    .catch(() => null)) as GoalTimelineListOutput | null;
                  recentComments = (tl?.entries ?? []).filter((e): e is GoalCommentEntry => e.kind === "comment");
                } else {
                  recentComments = await tracker!.getRecentComments(g.id, 5);
                }
                const idPart = g.identifier ? `${g.identifier} · id: ${g.id}` : `id: ${g.id}`;
                const labelPart = g.labels.length > 0 ? `, labels: ${g.labels.map((l) => `#${l}`).join(" ")}` : "";
                const duePart = g.dueAt ? `, due: ${g.dueAt}` : "";
                const krLines = formatKeyResults(g).map((line) => `\n  ${line}`).join("");
                const commentLines = recentComments.length > 0
                  ? `\n  Recent comments:\n${recentComments
                      .map((c) => {
                        const snippet = c.body.trim().replace(/\s+/g, " ");
                        const clipped = snippet.length > 200 ? `${snippet.slice(0, 199)}…` : snippet;
                        return `  - [${c.author.label} @ ${c.createdAt}] ${clipped}`;
                      })
                      .join("\n")}`
                  : "";
                return `- [${g.status}${typeof g.progress === "number" ? ` ${g.progress}%` : ""}] ${g.title} (${idPart}${labelPart}${duePart})${krLines}${commentLines}`;
              }),
            )
          : [
              `- [in_progress] ${remoteBinding!.label || remoteBinding!.goalId} (id: ${remoteBinding!.goalId})`,
            ];
        nextSystemPrompt.push(
          `## Bound Paseo Issues\nThis session is advancing:\n${goalLines.join("\n")}\nUse \`issue_comment\` to record progress updates, verified findings, blockers, deliverable links, or handoff notes in the issue timeline (avoid overwriting \`description\`). Pass \`needsHuman: true\` (with optional \`attentionKind: "question" | "review"\`) when leaving an \`@human\` question or review request that should appear in the Inbox. Use \`issue_timeline\` to inspect full comment/activity history. Use \`issue_list\` / \`issue_save\` to update \`progress\` (0-100), \`labels\`, nested sub-issues (\`parentId\`), or dependencies (\`dependencies\`), set \`status: "in_review"\` when ready for human approval/review, or \`status: "done"\` when complete. Key results measure verified outcomes separately from task progress. Update metric KR currentValue after measurement, or boolean KR completed only after verification. Supplying keyResults replaces the list: retain the other entries and existing IDs; omit keyResults to preserve it. KRs do not automatically complete the issue.`,
        );
        nextSystemPrompt.push(
          `## Long-running computations
You own task-specific progress collection. Inspect the actual existing logs, APIs, queue state, metrics, or artifacts, then write and run an independent observer suited to that source. Choose its language, location, and launch command for the task environment. The plugin only validates and consumes task JSON; it does not supply a collector or prescribe a log format, CLI, or stdout protocol.
Do not modify business/training code, restart an existing task, or signal the business process to enable monitoring. The observer reads existing signals and writes a separate report file; stopping the observer must not stop the business process.
Before ending a turn that waits for a long-running computation (otherwise going idle with no registered computation is treated as an issue interruption):
1. Bind this session to its issue with \`issue_bind_session\` if needed.
2. Inspect the real progress signal and implement the independent observer in the task workspace. Keep source paths separate from the report output.
3. Start it independently of this Agent turn and verify that it produces valid observations without altering the business process or its source data.
4. Call \`issue_track_background_job\` with a new unique run \`id\`, \`title\`, \`issueId\`, and absolute \`progressPath\` on this host. Set \`staleAfterMs\` (observer heartbeat timeout, default 10 minutes) AND set \`progressStaleAfterMs\` (your evidence-based business-progress timeout, e.g. 20–60 minutes for slow training steps or 5–10 minutes for fast batch jobs) so hung/fake-alive jobs whose observer still refreshes heartbeats without real progress are detected and trigger a check. If supplied, \`pid\` must identify the BUSINESS process on this host, not the observer; omit it for remote or non-process sources.
Report protocol: atomically replace a UTF-8 regular file of at most 64 KiB, using a same-directory temporary file and rename. Example: {"taskId":"<registered id>","status":"running","progress":null,"message":"observed evidence","progressUpdatedAt":"2026-12-10T08:00:00Z"}. \`taskId\` must match the registered run. \`status\` is running|stalled|completed|failed|canceled; \`progress\` is a finite number 0-100 or null; \`message\` is at most 2000 characters. The file modification time is the observer heartbeat; refresh valid observations more often than \`staleAfterMs\`, and update \`progressUpdatedAt\` (or \`progress\`) ONLY when real business progress advances—do not fake progress when the underlying job is stuck.
Optional timing fields: \`startedAt\` is the actual business job start; \`estimatedCompletionAt\` is its evidence-based expected finish; \`progressUpdatedAt\` is the timestamp of the latest observed business progress change. All use ISO timestamps with timezone. Omit a field to preserve its last value, or send null to clear it. Without \`startedAt\` the UI labels registration time as the fallback; without an estimate the UI extrapolates from elapsed wall time and positive progress, or shows pending when progress is unknown or zero. Update or clear estimates when evidence changes.
Derive values from evidence, including the actual scope of counters; keep unknown progress null and identify estimates in \`message\`. Report \`stalled\` for an observed recoverable anomaly, and \`running\` when it recovers. Process exit or 100% alone does not establish success. Report \`completed\`, \`failed\`, or \`canceled\` only when the source supports that outcome; these terminal states are final for a run, so use a new \`id\` for another run.
If collection fails, retry without advancing the last valid heartbeat; a monitor outage is not proof of business failure. Describe unavailable signals or blockers instead of fabricating observations.
The tracker consumes reports while this session is idle. Task completion does not complete its issue. Automatic nudging requires separate user authorization in issue settings and cannot be authorized through \`issue_save\`.`,
        );
      }

      const nextTools = [
        ...request.tools,
        defineAgentTool({
          name: "issue_list",
          title: "List Issues & Health Radar",
          description:
            "Inspect the nested issue tree including progress, key results and their IDs/measurements/verification/deadlines, health status, dependencies, due dates, durations, background computations, and bound cross-host Paseo sessions.",
          input: z.object({}),
          async execute() {
            const activeHub = options.getHubRuntime?.() ?? null;
            if (activeHub) {
              const snap = (await activeHub.rpc.call("getSnapshot", {})) as TrackerSnapshot;
              return { text: formatSnapshotIssuesReport(snap) };
            }
            const t = await options.getTracker();
            return t ? { text: t.formatGoalsReport() } : { isError: true, text: "Issue tracker not ready." };
          },
        }),
        defineAgentTool({
          name: "issue_save",
          title: "Create or Update Issue",
          description:
            "Create a nested issue/sub-issue or update an existing issue by id or short identifier like G-1 (parentId, dependencies, labels, progress 0-100, startAt, dueAt, status todo|in_progress|in_review|done, recoveryMode). Omit labels to preserve existing labels, or pass [] to clear. dueAt accepts ISO timestamps with explicit timezone for hourly deadlines (e.g. 2026-12-07T18:00:00+08:00); legacy YYYY-MM-DD means end of that day. keyResults replaces the entire KR list (preserve other entries and IDs, omit to preserve, [] to clear). Prefer issue_comment for progress notes instead of rewriting description.",
          input: goalInputSchema,
          async execute(input) {
            const activeHub = options.getHubRuntime?.() ?? null;
            const snap = activeHub
              ? ((await activeHub.rpc.call("saveGoal", input)) as TrackerSnapshot)
              : await (async () => {
                  const t = await options.getTracker();
                  if (!t) throw new Error("Issue tracker not ready.");
                  return await t.saveGoal(input, { kind: "agent_tool" }, sessionActor);
                })();
            const saved = input.id
              ? snap.goals.find((g) => g.id === input.id || g.identifier.toUpperCase() === input.id!.trim().toUpperCase())
              : snap.goals[snap.goals.length - 1];
            const idPart = saved?.identifier ? `${saved.identifier}, id: ${saved.id}` : `id: ${saved?.id ?? ""}`;
            const labelPart = saved?.labels.length ? `, labels: ${saved.labels.map((l) => `#${l}`).join(" ")}` : "";
            return {
              text: `Saved issue "${saved?.title ?? input.title}" (${idPart}, status: ${saved?.status ?? "todo"}, progress: ${saved?.progress ?? 0}%${labelPart}, KR: ${saved?.keyResults.filter((result) => result.completed).length ?? 0}/${saved?.keyResults.length ?? 0}).${saved?.keyResults.length ? `\n${formatKeyResults(saved).join("\n")}` : ""}`,
            };
          },
        }),
        defineAgentTool({
          name: "issue_comment",
          title: "Comment on Issue Timeline",
          description:
            "Append a Markdown comment to an issue's Activity & Comments timeline (by id or short identifier like G-1). Use this for progress updates, verified results, deliverable links, blockers, or handoff context instead of overwriting description. Pass needsHuman=true (with optional attentionKind: question|review) when asking the human for a decision/reply so it highlights in Inbox and does not falsely trigger an unexpected-stop interruption, and optionally pass nextStatus (todo|in_progress|in_review|done) to transition status together with the comment.",
          input: z.object({
            issueId: z.string().trim().min(1),
            body: z.string().max(20_000).refine((s) => s.trim().length > 0, "Comment body cannot be empty."),
            nextStatus: goalStatusSchema.optional(),
            needsHuman: z.boolean().optional(),
            attentionKind: commentAttentionKindSchema.optional(),
          }),
          async execute(input) {
            const activeHub = options.getHubRuntime?.() ?? null;
            const { snapshot, entry } = activeHub
              ? ((await activeHub.rpc.call("addGoalComment", {
                  goalId: input.issueId,
                  body: input.body,
                  nextStatus: input.nextStatus,
                  needsHuman: input.needsHuman,
                  attentionKind: input.attentionKind,
                  actor: sessionActor,
                })) as { snapshot: TrackerSnapshot; entry: GoalCommentEntry })
              : await (async () => {
                  const t = await options.getTracker();
                  if (!t) throw new Error("Issue tracker not ready.");
                  return await t.addComment({
                    goalId: input.issueId,
                    body: input.body,
                    nextStatus: input.nextStatus,
                    needsHuman: input.needsHuman,
                    attentionKind: input.attentionKind,
                    actor: sessionActor,
                  });
                })();
            const goal = snapshot.goals.find((g) => g.id === entry.goalId);
            return {
              text: `Posted comment ${entry.id} on ${goal?.identifier ? `${goal.identifier} ` : ""}"${goal?.title ?? input.issueId}" (status: ${goal?.status ?? "unknown"}, comments: ${goal?.commentCount ?? 1}).`,
            };
          },
        }),
        defineAgentTool({
          name: "issue_timeline",
          title: "Read Issue Comments & Activity",
          description:
            "Read an issue's chronological Comments & Activity timeline (by id or short identifier like G-1). Filter by kind all|comment|activity and optionally cap with limit.",
          input: z.object({
            issueId: z.string().trim().min(1),
            kind: z.enum(["all", "comment", "activity"]).optional(),
            limit: z.number().int().min(1).max(200).optional(),
          }),
          async execute(input) {
            const activeHub = options.getHubRuntime?.() ?? null;
            const { entries, total } = activeHub
              ? ((await activeHub.rpc.call("listGoalTimeline", {
                  goalId: input.issueId,
                  kind: input.kind ?? "all",
                  limit: input.limit ?? 50,
                })) as GoalTimelineListOutput)
              : await (async () => {
                  const t = await options.getTracker();
                  if (!t) throw new Error("Issue tracker not ready.");
                  return await t.listTimeline(input.issueId, {
                    kind: input.kind ?? "all",
                    limit: input.limit ?? 50,
                  });
                })();
            if (entries.length === 0) return { text: `No timeline entries yet for ${input.issueId}.` };
            const lines = entries.map((entry) => {
              if (entry.kind === "comment") {
                return `[COMMENT ${entry.createdAt}] ${entry.author.label}:\n${entry.body}`;
              }
              return `[ACTIVITY ${entry.createdAt}] ${entry.actor.label}: ${JSON.stringify(entry.event)}`;
            });
            return { text: `Timeline (${entries.length}/${total}):\n${lines.join("\n\n")}` };
          },
        }),
        defineAgentTool({
          name: "issue_bind_session",
          title: "Bind or Unbind Paseo Session to Issue",
          description:
            "Bind or unbind a Paseo agent session (defaults to this session; optionally pass serverId for another host) to an issue.",
          input: z.object({
            issueId: z.string().trim().min(1),
            action: z.enum(["bind", "unbind"]).default("bind"),
            agentId: z.string().trim().min(1).optional(),
            serverId: z.string().trim().min(1).optional(),
          }),
          async execute(input) {
            const activeHub = options.getHubRuntime?.() ?? null;
            const targetAgentId = input.agentId ?? request.agentId;
            if (activeHub) {
              const targetServerId = input.serverId ?? selfId;
              if (input.action === "unbind") {
                await activeHub.rpc.call("unbindSession", {
                  goalId: input.issueId,
                  serverId: targetServerId,
                  agentId: targetAgentId,
                });
                return { text: `Unbound session ${targetServerId}:${targetAgentId} from issue ${input.issueId}.` };
              }
              await activeHub.rpc.call("bindSession", {
                goalId: input.issueId,
                serverId: targetServerId,
                hostLabel: identity.hostLabel,
                agentId: targetAgentId,
                workspaceId: request.workspaceId,
                title: request.title ?? undefined,
                provider: request.provider,
              });
              return { text: `Bound session ${targetServerId}:${targetAgentId} to issue ${input.issueId}.` };
            }
            const t = await options.getTracker();
            if (!t) return { isError: true, text: "Issue tracker not ready." };
            const targetServerId = input.serverId ?? t.getSelfHostId();
            if (input.action === "unbind") {
              await t.unbindSession(input.issueId, targetAgentId, targetServerId, sessionActor);
              return { text: `Unbound session ${targetServerId}:${targetAgentId} from issue ${input.issueId}.` };
            }
            await t.bindSession({
              goalId: input.issueId,
              serverId: targetServerId,
              agentId: targetAgentId,
              workspaceId: request.workspaceId,
              title: request.title ?? undefined,
              provider: request.provider,
              actor: sessionActor,
            });
            return { text: `Bound session ${targetServerId}:${targetAgentId} to issue ${input.issueId}.` };
          },
        }),
        defineAgentTool({
          name: "issue_track_background_job",
          title: "Monitor Background Job",
          description:
            "Register progress from an independent observer you write for the task's actual existing signals; no business code changes are required. Start the observer and verify its atomic JSON output before registration: taskId matching the unique run id, status running|stalled|completed|failed|canceled, progress 0-100 or null, and optional message, startedAt, estimatedCompletionAt, and progressUpdatedAt (ISO timestamps with timezone). progressPath is a local absolute path; optional pid is the local business process, not the observer. Set progressStaleAfterMs (ms) to catch hung/fake-alive jobs whose observer keeps writing heartbeats without real progress. Unknown progress stays null; collection failure must not fabricate business failure. Cannot authorize automatic nudging.",
          input: z.object({
            issueId: z.string().trim().min(1),
            id: computationRegistrationSchema.shape.id,
            title: computationRegistrationSchema.shape.title,
            progressPath: computationRegistrationSchema.shape.progressPath,
            pid: computationRegistrationSchema.shape.pid,
            staleAfterMs: computationRegistrationSchema.shape.staleAfterMs,
            progressStaleAfterMs: computationRegistrationSchema.shape.progressStaleAfterMs,
          }),
          async execute(input) {
            const activeHub = options.getHubRuntime?.() ?? null;
            const regInput = computationRegistrationSchema.parse({
              goalId: input.issueId,
              id: input.id,
              title: input.title,
              progressPath: input.progressPath,
              pid: input.pid,
              staleAfterMs: input.staleAfterMs,
              progressStaleAfterMs: input.progressStaleAfterMs,
            });
            if (activeHub) {
              const res = await activeHub.rpc.registerComputation({
                ...regInput,
                serverId: selfId,
                agentId: request.agentId,
              });
              const task = res.goal?.tasks.find((item) => item.id === input.id);
              return {
                text: `Monitoring computation ${input.id}: ${task?.status ?? "registered"}, progress ${task?.progress ?? "unknown"}%. Auto-nudge follows the user's separate issue setting.`,
              };
            }
            const t = await options.getTracker();
            if (!t) return { isError: true, text: "Issue tracker not ready." };
            if (t.hasGoal(input.issueId)) {
              const snap = await t.registerComputation(regInput, request.agentId);
              const task = snap.goals
                .find((goal) => goal.id === input.issueId || goal.identifier.toUpperCase() === input.issueId.trim().toUpperCase())
                ?.tasks.find((item) => item.id === input.id);
              return { text: `Monitoring computation ${input.id}: ${task?.status ?? "registered"}, progress ${task?.progress ?? "unknown"}%. Auto-nudge follows the user's separate issue setting.` };
            }
            // Cross-host worker (Scheme B): issue lives on a Hub host; observe locally on this host
            // and federate observed status back to the Hub transparently.
            let binding = remoteAgentIssueBindings.get(request.agentId) ?? null;
            if (!binding) {
              const refreshed = await context.paseo.agents?.ref?.(request.agentId)?.refresh?.().catch(() => null);
              const parsed = parseAgentGoalBinding(
                ((refreshed as { agent?: { metadata?: Record<string, unknown> } } | null)?.agent?.metadata ?? null) as
                  | Readonly<Record<string, unknown>>
                  | null,
              );
              if (parsed && parsed.hubServerId && !isBindingForHost(parsed.hubServerId, t.getSelfHostId())) {
                binding = { goalId: parsed.goalId, hubServerId: parsed.hubServerId, label: parsed.label };
                remoteAgentIssueBindings.set(request.agentId, binding);
              }
            }
            if (binding && (binding.goalId === input.issueId || binding.label?.toUpperCase().startsWith(`${input.issueId.trim().toUpperCase()} `))) {
              const task = await t.registerRemoteComputation(
                { ...regInput, goalId: binding.goalId },
                request.agentId,
                binding.hubServerId,
              );
              return { text: `Monitoring computation ${input.id}: ${task.status}, progress ${task.progress ?? "unknown"}%. Auto-nudge follows the user's separate issue setting.` };
            }
            // Fall through to standard local validation error message
            await t.registerComputation(regInput, request.agentId);
            return { text: `Monitoring computation ${input.id}.` };
          },
        }),
        defineAgentTool({
          name: "issue_delete",
          title: "Delete Issue",
          description: "Delete an issue by ID. Set cascade=true to also delete nested sub-issues; default re-parents direct children.",
          input: z.object({
            id: z.string().trim().min(1),
            cascade: z.boolean().optional(),
          }),
          async execute(input) {
            const activeHub = options.getHubRuntime?.() ?? null;
            if (activeHub) {
              await activeHub.rpc.call("removeGoal", { id: input.id, cascade: Boolean(input.cascade) });
              return { text: `Deleted issue ${input.id}.` };
            }
            const t = await options.getTracker();
            if (!t) return { isError: true, text: "Issue tracker not ready." };
            await t.removeGoal(input.id, Boolean(input.cascade));
            return { text: `Deleted issue ${input.id}.` };
          },
        }),
        ...(options.getResourceManager
          ? [
              defineAgentTool({
                name: "issue_resource_list",
                title: "List Registered Resources & Queues",
                description: "Inspect registered resources, live availability, active leases, and priority queues before starting a heavy job or artifact write.",
                input: z.object({}),
                async execute() {
                  const mgr = await options.getResourceManager?.();
                  if (!mgr) return { isError: true, text: "Resource manager not ready." };
                  const snap = mgr.snapshot();
                  if (snap.resources.length === 0) return { text: "No resources registered." };
                  const lines = snap.resources.map((r) => {
                    const cap = computeResourceCapacityView(r, snap.probes[r.id], snap.leases);
                    const q = snap.queueOrder[r.id] ?? [];
                    const active = snap.leases.filter((l) => l.resourceId === r.id && l.status === "active");
                    return `- ${r.id} (${r.name}, ${r.kind}): available ${cap.available}/${cap.total}${r.unit} (managed ${cap.managedUsed}, external ${cap.externalUsed}, safetyMargin ${r.safetyMargin}) | active=${active.length}, queued=${q.length}`;
                  });
                  return { text: `Resources:\n${lines.join("\n")}` };
                },
              }),
              defineAgentTool({
                name: "issue_resource_lease_request",
                title: "Request Resource Lease",
                description: "Request a resource lease for a specific action (job, session, inbox, or artifact) under an issue. Returns whether it is immediately active or queued with its queue position.",
                input: z.object({
                  issueId: z.string().trim().min(1),
                  resourceId: z.string().trim().min(1),
                  title: z.string().trim().min(1).max(200),
                  ownerType: leaseOwnerTypeSchema.optional(),
                  ownerId: z.string().trim().min(1).max(200).optional(),
                  amount: z.number().finite().min(0).optional(),
                  yieldMode: leaseYieldModeSchema.optional(),
                  yieldHint: leaseYieldHintSchema.optional(),
                }),
                async execute(input) {
                  const mgr = await options.getResourceManager?.();
                  if (!mgr) return { isError: true, text: "Resource manager not ready." };
                  const { lease, snapshot } = await mgr.requestLease({
                    issueId: input.issueId,
                    resourceId: input.resourceId,
                    title: input.title,
                    ownerType: input.ownerType ?? "job",
                    ownerId: input.ownerId ?? request.agentId,
                    amount: input.amount ?? 1,
                    yieldMode: input.yieldMode ?? "none",
                    yieldHint: input.yieldHint ?? null,
                  });
                  if (lease.status === "active") {
                    return { text: `Lease ${lease.id} ACTIVE on ${lease.resourceId} (${lease.amount}). Release it when this step finishes.` };
                  }
                  const qEntry = (snapshot.queueOrder[lease.resourceId] ?? []).find((e) => e.leaseId === lease.id);
                  return { text: `Lease ${lease.id} QUEUED on ${lease.resourceId}: ${qEntry?.reason ?? "waiting in priority queue"}` };
                },
              }),
              defineAgentTool({
                name: "issue_resource_lease_transition",
                title: "Transition Resource Lease",
                description: "Release, pause, resume, spill (to slower storage), or restore an existing resource lease.",
                input: z.object({
                  leaseId: z.string().trim().min(1),
                  action: z.enum(["release", "pause", "resume", "spill", "restore"]),
                  target: z.string().trim().max(1024).optional(),
                }),
                async execute(input) {
                  const mgr = await options.getResourceManager?.();
                  if (!mgr) return { isError: true, text: "Resource manager not ready." };
                  await mgr.transitionLease(input);
                  return { text: `Lease ${input.leaseId} transitioned via '${input.action}'.` };
                },
              }),
              defineAgentTool({
                name: "issue_speculative_start",
                title: "Start Speculative Branch Exploration",
                description:
                  "Register a read-only speculative exploration plan and optional lowest-priority, preemptible resource lease while awaiting human input. The plugin tracks budgets and findings; it does not create a git worktree or launch an executor. The caller must carry out read-only work and report findings.",
                input: z.object({
                  issueId: z.string().trim().min(1),
                  title: z.string().trim().min(1).max(200),
                  hypothesis: z.string().trim().min(1).max(500),
                  branchName: z.string().trim().min(1).max(160).optional(),
                  worktreePath: z.string().trim().max(1024).nullable().optional(),
                  resourceId: z.string().trim().min(1).max(80).optional(),
                  resourceAmount: z.number().finite().min(0).optional(),
                  budgetCap: leaseBudgetCapSchema.partial().optional(),
                }),
                async execute(input) {
                  const mgr = await options.getResourceManager?.();
                  if (!mgr) return { isError: true, text: "Resource manager not ready." };
                  const { branch } = await mgr.startSpeculativeBranch(input);
                  return {
                    text: `Speculative exploration ${branch.id} (${branch.branchName}) registered [${branch.status}]. No worktree or executor was created. Policy: noExternalSideEffects=true, budgetCap=${branch.budgetCap.maxDurationMin}m. Report verified findings via issue_speculative_report.`,
                  };
                },
              }),
              defineAgentTool({
                name: "issue_speculative_report",
                title: "Report Speculative Exploration Findings",
                description:
                  "Report empirical findings from a speculative exploration branch and mark it ready so the user can adopt or discard it in Inbox with 1 click.",
                input: z.object({
                  branchId: z.string().trim().min(1),
                  status: speculativeBranchStatusSchema.default("ready"),
                  evidenceSummary: z.string().max(2000),
                }),
                async execute(input) {
                  const mgr = await options.getResourceManager?.();
                  if (!mgr) return { isError: true, text: "Resource manager not ready." };
                  await mgr.updateSpeculativeBranch(input);
                  return {
                    text: `Speculative branch ${input.branchId} updated to '${input.status}'. Findings surfaced in Inbox for human decision.`,
                  };
                },
              }),
            ]
          : []),
      ];

      return { ...request, appendSystemPrompt: nextSystemPrompt, tools: nextTools };
    }),
  );

  cleanups.push(
    server.addHook("agent.create.after", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const hub = options.getHubRuntime?.() ?? null;
      if (hub) {
        const identity = await hub.agent.ensureIdentity(context.paseo);
        const selfId = identity.serverId;
        const parentSessionKey = extractParentSessionKey(selfId, agent.parentAgentId, undefined);
        if (parentSessionKey && !agent.background) {
          hub.agent.sendEvent({
            kind: "subagent_discovered",
            agentId: agent.id,
            workspaceId: agent.workspaceId,
            title: agent.title,
            provider: agent.provider,
            parentSessionKey,
            background: agent.background,
          });
        } else if (!agent.background) {
          const agentBinding = parseAgentGoalBinding(agent.metadata);
          let binding: GoalBindingSelection | null = agentBinding?.pendingBind ? agentBinding : null;
          if (!binding && agent.workspaceId) {
            binding = await consumePendingWorkspaceBinding(agent.workspaceId, context.paseo);
          }
          if (binding) {
            const dedupeKey = `${agent.id}:${binding.goalId}`;
            if (!consumedAgentCreates.has(dedupeKey)) {
              rememberBounded(consumedAgentCreates, dedupeKey);
              await hub.rpc.call("bindSession", {
                goalId: binding.goalId,
                serverId: selfId,
                hostLabel: identity.hostLabel,
                agentId: agent.id,
                workspaceId: agent.workspaceId,
                title: agent.title ?? undefined,
                provider: agent.provider,
              }).catch(() => undefined);
            }
          }
        }
        void hub.agent.pushLocalSync(context.paseo).catch(() => undefined);
        return;
      }

      const tracker = await options.getTracker();
      if (!tracker) return;

      const selfId = await tracker.ensureSelfHost(context.paseo);
      const parentSessionKey = extractParentSessionKey(selfId, agent.parentAgentId, undefined);
      if (parentSessionKey && !agent.background) {
        await tracker.handleSubagentDiscovered({
          serverId: selfId,
          hostLabel: tracker.getSelfHostLabel(),
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title,
          provider: agent.provider,
          parentSessionKey,
          background: agent.background,
        });
      } else if (!agent.background) {
        await applyCreationGoalBinding({
          tracker,
          paseo: context.paseo,
          selfId,
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title,
          provider: agent.provider,
          metadata: agent.metadata,
          allowWorkspaceFallback: true,
        });
      }
      void tracker.syncFleet(context.paseo).catch(() => undefined);
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.before", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const hub = options.getHubRuntime?.() ?? null;
      if (hub) {
        const { serverId: selfId } = await hub.agent.ensureIdentity(context.paseo);
        const parentSessionKey = extractParentSessionKey(selfId, agent.parentAgentId, undefined);
        hub.agent.sendEvent({
          kind: "turn_before",
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title,
          provider: agent.provider,
          parentSessionKey,
          background: agent.background,
        });
        void options.fleet
          .fetchLastUserMessage(selfId, agent.id)
          .then((msg) => {
            if (msg) hub.agent.sendEvent({ kind: "user_message_updated", agentId: agent.id, text: msg });
          })
          .catch(() => undefined);
        return;
      }

      const tracker = await options.getTracker();
      if (!tracker) return;
      const selfId = await tracker.ensureSelfHost(context.paseo);
      const parentSessionKey = extractParentSessionKey(selfId, agent.parentAgentId, undefined);
      await tracker.onTurnBefore({
        serverId: selfId,
        id: agent.id,
        workspaceId: agent.workspaceId,
        title: agent.title,
        provider: agent.provider,
        parentSessionKey,
        background: agent.background,
      });
      void options.fleet
        .fetchLastUserMessage(selfId, agent.id)
        .then((msg) => {
          if (msg) tracker.updateLiveSessionUserMessage(selfId, agent.id, msg);
        })
        .catch(() => undefined);
    }),
  );

  cleanups.push(
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      options.onPaseo?.(context.paseo);
      const hub = options.getHubRuntime?.() ?? null;
      if (hub) {
        const { serverId: selfId } = await hub.agent.ensureIdentity(context.paseo);
        const parentSessionKey = extractParentSessionKey(selfId, agent.parentAgentId, undefined);
        const errorMessage =
          outcome.kind === "failed"
            ? [outcome.error?.code, outcome.error?.message]
                .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
                .join(": ")
                .trim() || null
            : null;
        const summary =
          outcome.kind !== "canceled"
            ? errorMessage ?? (await options.fleet.fetchLastTurnSummary(selfId, agent.id, turnId).catch(() => null))
            : errorMessage;
        const backgroundWorkObservedAt = new Date().toISOString();
        const observedBackground = options.fleet.fetchBackgroundWorkForTurn
          ? await options.fleet
              .fetchBackgroundWorkForTurn(selfId, agent.id, turnId, outcome.kind)
              .catch(() => ({ nativeHeartbeats: [], backgroundWork: [] }))
          : undefined;
        hub.agent.sendEvent({
          kind: "turn_after",
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title,
          provider: agent.provider,
          parentSessionKey,
          background: agent.background,
          outcome: outcome.kind,
          summary,
          ...(observedBackground
            ? {
                nativeHeartbeats: observedBackground.nativeHeartbeats,
                nativeHeartbeatsObservedAt: backgroundWorkObservedAt,
                backgroundWork: observedBackground.backgroundWork,
                backgroundWorkObservedAt,
              }
            : {}),
        });
        return;
      }

      const tracker = await options.getTracker();
      if (!tracker) return;
      const selfId = await tracker.ensureSelfHost(context.paseo);
      const parentSessionKey = extractParentSessionKey(selfId, agent.parentAgentId, undefined);
      const bound = tracker.findGoalsForSession(selfId, agent.id);
      const errorMessage =
        outcome.kind === "failed"
          ? [outcome.error?.code, outcome.error?.message]
              .filter((part): part is string => typeof part === "string" && part.trim().length > 0)
              .join(": ")
              .trim() || null
          : null;
      const summary =
        bound.length > 0 && outcome.kind !== "canceled"
          ? errorMessage ?? (await options.fleet.fetchLastTurnSummary(selfId, agent.id, turnId).catch(() => null))
          : errorMessage;
      const backgroundWorkObservedAt = new Date().toISOString();
      const shouldObserveBackground = bound.length > 0 || Boolean(parseAgentGoalBinding(agent.metadata));
      const observedBackground = shouldObserveBackground
        ? options.fleet.fetchBackgroundWorkForTurn
          ? await options.fleet.fetchBackgroundWorkForTurn(selfId, agent.id, turnId, outcome.kind)
              .catch(() => ({ nativeHeartbeats: [], backgroundWork: [] }))
          : options.fleet.fetchNativeHeartbeatsForTurn
            ? {
                nativeHeartbeats: await options.fleet.fetchNativeHeartbeatsForTurn(selfId, agent.id, turnId, outcome.kind).catch(() => []),
                backgroundWork: [],
              }
            : undefined
        : undefined;
      await tracker.onTurnAfter(
        {
          serverId: selfId,
          id: agent.id,
          workspaceId: agent.workspaceId,
          title: agent.title,
          provider: agent.provider,
          parentSessionKey,
          background: agent.background,
          ...(observedBackground
            ? {
                nativeHeartbeats: observedBackground.nativeHeartbeats,
                nativeHeartbeatsObservedAt: backgroundWorkObservedAt,
                backgroundWork: observedBackground.backgroundWork,
                backgroundWorkObservedAt,
              }
            : {}),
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
      const hub = options.getHubRuntime?.() ?? null;
      if (hub) {
        const { serverId: selfId } = await hub.agent.ensureIdentity(context.paseo);
        hub.agent.sendEvent({
          kind: "permission_before",
          agentId: agent.id,
          requestId: request.id,
          title: typeof (request as { title?: unknown }).title === "string" ? (request as { title: string }).title : undefined,
          parentSessionKey: extractParentSessionKey(selfId, agent.parentAgentId, undefined),
          background: agent.background,
        });
        return;
      }
      const tracker = await options.getTracker();
      if (!tracker) return;
      const selfId = await tracker.ensureSelfHost(context.paseo);
      await tracker.onPermissionBefore(
        selfId,
        agent.id,
        request.id,
        typeof (request as { title?: unknown }).title === "string" ? (request as { title: string }).title : undefined,
        {
          parentSessionKey: extractParentSessionKey(selfId, agent.parentAgentId, undefined),
          background: agent.background,
        },
      );
    }),
  );

  cleanups.push(
    server.addHook("agent.permission.after", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const hub = options.getHubRuntime?.() ?? null;
      if (hub) {
        hub.agent.sendEvent({ kind: "permission_after", agentId: agent.id });
        return;
      }
      const tracker = await options.getTracker();
      if (!tracker) return;
      const selfId = await tracker.ensureSelfHost(context.paseo);
      await tracker.onPermissionAfter(selfId, agent.id);
    }),
  );

  cleanups.push(
    server.addHook("agent.close.after", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const hub = options.getHubRuntime?.() ?? null;
      if (hub) {
        hub.agent.sendEvent({ kind: "session_closed", agentId: agent.id, archived: false });
        return;
      }
      const tracker = await options.getTracker();
      if (!tracker) return;
      const selfId = await tracker.ensureSelfHost(context.paseo);
      await tracker.onSessionClosed(selfId, agent.id, false);
    }),
  );

  cleanups.push(
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      options.onPaseo?.(context.paseo);
      const hub = options.getHubRuntime?.() ?? null;
      if (hub) {
        hub.agent.sendEvent({ kind: "session_closed", agentId: agent.id, archived: true });
        return;
      }
      const tracker = await options.getTracker();
      if (!tracker) return;
      const selfId = await tracker.ensureSelfHost(context.paseo);
      await tracker.onSessionClosed(selfId, agent.id, true);
    }),
  );

  return () => {
    for (const cleanup of cleanups) cleanup();
  };
}
