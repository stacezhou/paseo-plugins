import { worktreeProgressSummary } from "./git.ts";
import type { ResourceDriver } from "./types.ts";

function readNumber(val: unknown, fallback: number): number {
  return typeof val === "number" && Number.isFinite(val) ? val : fallback;
}

function buildSessionPrompt(input: {
  ownerId: string;
  title: string;
  intent: string;
  hints: string[];
  extra?: string;
  token: string;
}): string {
  return [
    `[Paseo Mission ${input.ownerId} · turn ${input.token}]`,
    `Goal: ${input.title}`,
    `Intent & acceptance criteria:\n${input.intent}`,
    input.hints.length > 0 ? `## Bound Resource Context\n${input.hints.map((h) => `- ${h}`).join("\n")}` : "",
    input.extra ?? "",
    [
      "Protocol:",
      "1. Use `resource_inspect`, `resource_acquire`, `resource_write`, and `resource_release` to collaborate with resources.",
      "2. When delivering changes to a write-gated resource (e.g. merging a Git branch into main), call `resource_write`.",
      "3. For non-write goals or when blocked on a decision, call `goal_signal` (`submit` or `escalate`).",
    ].join("\n"),
  ]
    .filter(Boolean)
    .join("\n\n");
}

/**
 * Built-in `agent-session` resource driver:
 * - Acquiring an `agent-session` launches/resumes/relays a native Paseo Agent session.
 * - Automatic session nudge & stall watchdog live right here on active `agent-session` handles!
 * - Releasing stops/unbinds the session and frees any exclusive slot capacity.
 */
export const agentSessionDriver: ResourceDriver = {
  type: "agent-session",
  label: "Agent 会话",
  description: "分配原生 Paseo Agent 会话并在租约存活期自动提醒续跑与静默巡检；支持共享无限或独占限流。",
  acquireOrder: 90,
  defaultPolicy: {
    allowedModes: ["shared", "exclusive"],
    defaultMode: "shared",
    defaultLifetime: "transient",
    defaultAcquire: false,
    approval: { shared: "auto", exclusive: "auto", write: "disabled" },
  },

  async onAcquire({ resource, item, operation, goal, upstreamContext, previousHandle, relay, runtime, paseo }) {
    const provider = String(item.config?.provider ?? resource.config.provider ?? "codex").trim() || "codex";
    const token = runtime.id();
    const ts = runtime.now().toISOString();
    const prevState = (previousHandle?.grantState ?? {}) as Record<string, unknown>;
    const prevAgentId = typeof prevState.agentId === "string" ? prevState.agentId : null;
    const prevWorkspaceId = typeof prevState.workspaceId === "string" ? prevState.workspaceId : null;

    // 1. Resume existing live agent when not relaying and an agentId already exists
    if (!relay && prevAgentId) {
      const msg = goal?.feedback
        ? `[Paseo Mission ${operation.ownerId} · turn ${token}]\n\n用户反馈：\n${goal.feedback}\n\n请继续推进目标，完成后调用 resource_write 或 goal_signal。`
        : `[Paseo Mission ${operation.ownerId} · turn ${token}]\n\n请继续推进目标，完成后调用 resource_write 或 goal_signal。`;
      await runtime.adapter.sendPrompt(prevAgentId, msg, paseo);
      return {
        grantState: {
          agentId: prevAgentId,
          workspaceId: upstreamContext.workspaceId ?? prevWorkspaceId,
          provider,
          nudgeCount: 0,
          lastActivityAt: ts,
          lastNudgeAt: null,
          lastReason: null,
        },
      };
    }

    // 2. Resolve workspace: prefer upstreamContext.workspaceId (e.g. from git-branch) or prior workspaceId, else create local workspace
    let workspaceId = upstreamContext.workspaceId ?? prevWorkspaceId;
    let cwd = upstreamContext.cwd ?? (typeof resource.config.cwd === "string" && resource.config.cwd.trim() ? resource.config.cwd.trim() : runtime.defaultWorkDir);
    if (!workspaceId) {
      const local = await runtime.adapter.createLocalWorkspace({
        cwd,
        title: (goal?.title ?? operation.ownerLabel ?? "mission").slice(0, 60),
      });
      workspaceId = local.workspaceId;
      cwd = local.cwd;
    }

    let extra: string | undefined;
    if (relay) {
      const progress = upstreamContext.cwd
        ? await worktreeProgressSummary(upstreamContext.cwd, null).catch(() => "Inspect existing workspace files.")
        : "Resume directly from existing workspace files.";
      extra = [
        "You are relaying an interrupted session in the SAME workspace. Inspect existing files/commits first — do not discard completed work.",
        progress,
        goal?.feedback ? `User guidance:\n${goal.feedback}` : "",
      ]
        .filter(Boolean)
        .join("\n\n");
    } else if (goal?.feedback) {
      extra = `Feedback:\n${goal.feedback}`;
    }

    const prompt = buildSessionPrompt({
      ownerId: operation.ownerId,
      title: goal?.title ?? operation.ownerLabel,
      intent: goal?.intent || goal?.title || operation.reason,
      hints: upstreamContext.promptHints ?? [],
      extra,
      token,
    });

    const { agentId } = await runtime.adapter.runInWorkspace({
      workspaceId,
      title: `${relay ? "接力：" : ""}${(goal?.title ?? operation.ownerLabel).slice(0, 54)}`,
      provider,
      labels: { "mission.goal": operation.ownerId, "mission.op": operation.id },
      env: upstreamContext.env ?? {},
      prompt,
    });

    return {
      grantState: {
        agentId,
        workspaceId,
        provider,
        nudgeCount: 0,
        lastActivityAt: ts,
        lastNudgeAt: null,
        lastReason: null,
      },
      context: { workspaceId, cwd },
    };
  },

  async onRelease({ operation, runtime }) {
    const agentId = typeof operation.grantState?.agentId === "string" ? operation.grantState.agentId : null;
    if (agentId) {
      await runtime.adapter.stopAgent(agentId);
    }
  },

  async onAgentEvent(event, { resource, operation, runtime, paseo }) {
    const state = (operation.grantState ?? {}) as Record<string, unknown>;
    const agentId = typeof state.agentId === "string" ? state.agentId : null;
    if (!agentId || agentId !== event.agentId) return;

    if (event.type === "permission.after") {
      await runtime.unblockPermission(operation.ownerId);
      await runtime.updateGrantState(operation.id, { lastActivityAt: runtime.now().toISOString() });
      return;
    }

    const goal = runtime.getGoal(operation.ownerId);
    if (!goal || goal.status !== "active" || goal.archivedAt) return;

    if (event.type === "closed" || event.type === "archived") {
      await runtime.blockOwner(operation.ownerId, {
        kind: "guardrail",
        summary: "绑定的 Agent 会话已关闭或归档，工作现场仍保留，可一键同工作区接力。",
        options: ["同工作区接力", "取消目标"],
      });
      return;
    }

    // turn.after
    if (event.outcome === "canceled") {
      await runtime.blockOwner(operation.ownerId, {
        kind: "guardrail",
        summary: event.errorMessage || "Agent 会话被外部中止，尚未提交成果。",
        options: ["继续执行", "同工作区接力", "取消目标"],
      });
      return;
    }

    const maxNudges = Math.max(0, readNumber(resource.config.maxNudges, 3));
    const currentCount = readNumber(state.nudgeCount, 0);
    const reason =
      event.outcome === "failed"
        ? `会话异常中断（${event.errorMessage || "未知错误"}），尚未提交成果。`
        : "会话已结束，但尚未调用 resource_write 或 goal_signal。";

    if (currentCount >= maxNudges) {
      await runtime.blockOwner(operation.ownerId, {
        kind: "guardrail",
        summary: `${reason}（已达自动提醒上限 ${maxNudges} 次），请打开会话查看或同工作区接力。`,
        options: ["进入原会话查看", "同工作区接力", "取消目标"],
      });
      return;
    }

    const nextCount = currentCount + 1;
    const ts = runtime.now().toISOString();
    try {
      await runtime.adapter.sendPrompt(
        agentId,
        `[Paseo Mission ${operation.ownerId} · nudge ${nextCount}/${maxNudges} · ${runtime.id()}]\n\n${reason}\n请检查当前进度并继续完成，完成后调用 resource_write（若需合入目标分支）或 goal_signal；如遇卡点请调用 goal_signal(escalate)。`,
        paseo,
      );
      await runtime.updateGrantState(operation.id, {
        nudgeCount: nextCount,
        lastActivityAt: ts,
        lastNudgeAt: ts,
        lastReason: reason,
      });
    } catch (err) {
      await runtime.blockOwner(operation.ownerId, {
        kind: "guardrail",
        summary: `自动提醒续跑发送失败：${err instanceof Error ? err.message : String(err)}`,
        options: ["同工作区接力", "取消目标"],
      });
    }
  },

  async onTick(activeHandles, runtime, paseo) {
    const nowMs = runtime.now().getTime();
    for (const { resource, operation } of activeHandles) {
      const state = (operation.grantState ?? {}) as Record<string, unknown>;
      const agentId = typeof state.agentId === "string" ? state.agentId : null;
      if (!agentId) continue;

      const goal = runtime.getGoal(operation.ownerId);
      if (!goal || goal.archivedAt) continue;

      if (goal.status === "blocked" && goal.blockReason?.kind === "permission" && runtime.getAutoApprove()) {
        if (await runtime.adapter.approveAllowlistedPermissions(agentId, paseo)) {
          await runtime.unblockPermission(goal.id);
        }
        continue;
      }

      if (goal.status !== "active") continue;

      const inspected = await runtime.adapter.inspectAgent(agentId, paseo);
      if (inspected === "permission") {
        if (runtime.getAutoApprove() && (await runtime.adapter.approveAllowlistedPermissions(agentId, paseo))) {
          continue;
        }
        await runtime.blockOwner(goal.id, {
          kind: "permission",
          summary: "Agent 正在等待 Paseo 权限审批，请打开会话处理。",
          options: ["打开会话审批"],
        });
        continue;
      }

      if (inspected === "missing") {
        await runtime.blockOwner(goal.id, {
          kind: "guardrail",
          summary: "绑定会话已丢失或归档，工作现场仍保留，可一键同工作区接力。",
          options: ["同工作区接力", "取消目标"],
        });
        continue;
      }

      if (inspected === "idle" || inspected === "error") {
        await this.onAgentEvent?.(
          { type: "turn.after", agentId, outcome: inspected === "error" ? "failed" : "completed", errorMessage: inspected === "error" ? "巡检发现异常" : undefined },
          { resource, operation, runtime, paseo },
        );
        continue;
      }

      const stallMin = Math.max(5, readNumber(resource.config.stallTimeoutMinutes, 30));
      const lastMs = typeof state.lastActivityAt === "string" ? Date.parse(state.lastActivityAt) : Number.NaN;
      if (!Number.isNaN(lastMs) && nowMs - lastMs >= stallMin * 60_000) {
        await runtime.blockOwner(goal.id, {
          kind: "guardrail",
          summary: `会话已超过 ${stallMin} 分钟无新进展，请查看会话或同工作区接力。`,
          options: ["打开会话查看", "同工作区接力", "取消目标"],
        });
      }
    }
  },

  async onHandleAction({ operation, action, payload, runtime, paseo }) {
    const state = (operation.grantState ?? {}) as Record<string, unknown>;
    const agentId = typeof state.agentId === "string" ? state.agentId : null;
    if (!agentId) throw new Error("该会话句柄尚无活跃 Agent。");

    const ts = runtime.now().toISOString();
    if (action === "reset_nudge") {
      await runtime.updateGrantState(operation.id, { nudgeCount: 0, lastActivityAt: ts, lastReason: null });
      return;
    }
    if (action === "nudge") {
      const note = typeof payload?.reason === "string" && payload.reason.trim()
        ? payload.reason.trim()
        : "请检查当前进度并继续推进目标，完成后调用 resource_write 或 goal_signal。";
      await runtime.adapter.sendPrompt(
        agentId,
        `[Paseo Mission ${operation.ownerId} · manual nudge · ${runtime.id()}]\n\n${note}`,
        paseo,
      );
      await runtime.updateGrantState(operation.id, { lastActivityAt: ts, lastNudgeAt: ts, lastReason: note });
      return;
    }
    throw new Error(`未知会话动作：${action}`);
  },
};
