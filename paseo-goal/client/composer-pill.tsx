import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginComposerPillItemProps, PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  getComputationStatusLabel,
  getComputationTiming,
  getTaskAttention,
  isSessionActive,
} from "../shared/computation";
import type { ComputationTask, Goal, LiveSession } from "../shared/contracts";
import {
  boundSessionKey,
  evaluateGoalRadar,
  formatDuration,
  getEffectiveBoundSessions,
  makeSessionKey,
  type GoalHealth,
} from "../shared/health";
import { useFleetGoalTracker } from "./fleet-tracker";
import { fleetScreen } from "./fleet-screen";
import { useLiveClock } from "./goal-store";
import { ActionBtn, LiveDot, MONO_FONT, PaceBar, StatusRing } from "./primitives";
import { buildPalette, hairline, healthColor } from "./theme";

export interface ComposerPillSummary {
  icon: "Target" | "Cpu" | "AlertTriangle" | "AlertCircle" | "CheckCircle2" | "Eye";
  label: string;
  title: string;
}

function goalShortPrefix(goal: Pick<Goal, "identifier" | "title">): string {
  if (goal.identifier?.trim()) return goal.identifier.trim();
  const compact = goal.title.trim();
  return compact.length > 10 ? `${compact.slice(0, 9)}…` : compact;
}

function findSessionTasks(goal: Goal, myKey: string): ComputationTask[] {
  const mine = goal.tasks.filter((t) => makeSessionKey(t.serverId, t.agentId) === myKey);
  return mine.length > 0 ? mine : goal.tasks;
}

export function resolveComposerPillSummary(
  boundGoals: readonly Goal[],
  liveSessions: Readonly<Record<string, LiveSession>>,
  radar: ReadonlyMap<string, GoalHealth>,
  myKey: string,
): ComposerPillSummary | null {
  if (boundGoals.length === 0) return null;

  // 1. Attention-needing non-completed computation fault (e.g. 疑似假活, 心跳超时, 计算失败)
  for (const goal of boundGoals) {
    const attn = getTaskAttention(goal);
    if (attn && attn.status !== "completed") {
      const tag = getComputationStatusLabel(attn);
      const prefix = goalShortPrefix(goal);
      return {
        icon: "AlertTriangle",
        label: `${prefix} · ${tag}`,
        title: `${goal.title}：${attn.title} ${tag}`,
      };
    }
  }

  // 2. Permission / error / interruption / partial exception
  for (const goal of boundGoals) {
    const info = radar.get(goal.id);
    if (!info) continue;
    const prefix = goalShortPrefix(goal);
    if (info.ownPerm > 0) {
      return { icon: "AlertTriangle", label: `${prefix} · 待审批`, title: `${goal.title}：等待权限审批` };
    }
    if (info.decision?.kind === "session_stopped" && !info.decision.taskId) {
      return {
        icon: info.level === "risk" ? "AlertCircle" : "AlertTriangle",
        label: `${prefix} · ${info.decision.tag}`,
        title: `${goal.title}：${info.decision.why}`,
      };
    }
  }

  // 3. Completed computation awaiting Agent follow-up
  for (const goal of boundGoals) {
    const attn = getTaskAttention(goal);
    if (attn && attn.status === "completed") {
      const prefix = goalShortPrefix(goal);
      return {
        icon: "CheckCircle2",
        label: `${prefix} · 计算完成`,
        title: `${goal.title}：${attn.title} 已完成，待跟进`,
      };
    }
  }

  // 4. Running background computation
  for (const goal of boundGoals) {
    const tasks = findSessionTasks(goal, myKey);
    const running = tasks.find((t) => t.status === "running");
    if (running) {
      const prefix = goalShortPrefix(goal);
      const pct = running.progress === null ? "" : ` ${Math.round(running.progress)}%`;
      const extra = tasks.filter((t) => t.status === "running").length > 1 ? ` · ${tasks.filter((t) => t.status === "running").length}项` : "";
      return {
        icon: "Cpu",
        label: `${prefix} · 计算中${pct}${extra}`,
        title: `${goal.title}：${running.title} 计算中${pct}`,
      };
    }
  }

  // 5. Review or normal active Issue
  const primary = boundGoals[0];
  const prefix = goalShortPrefix(primary);
  const countSuffix = boundGoals.length > 1 ? ` (+${boundGoals.length - 1})` : "";
  if (primary.status === "in_review") {
    return {
      icon: "Eye",
      label: `${prefix} · 待人审${countSuffix}`,
      title: `${primary.title}：等待人工验收`,
    };
  }
  const myLive = liveSessions[myKey];
  const info = radar.get(primary.id);
  const statusWord = isSessionActive(myLive) ? "推进中" : (info?.verdictText || "已关联");
  return {
    icon: "Target",
    label: `${prefix} · ${statusWord}${countSuffix}`,
    title: `${primary.title}（${statusWord}）`,
  };
}

function formatExpectedFinish(ms: number | null, nowMs: number, status: ComputationTask["status"], extrapolated: boolean): string {
  if (ms !== null) {
    const formatted = new Date(ms).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", hour12: false });
    return `${formatted}${extrapolated ? "（估算）" : ""}${ms < nowMs ? "（已超时）" : ""}`;
  }
  if (status === "running") return "进度不足，待估算";
  if (status === "stalled") return "异常，待检查";
  return "已结束";
}

export function IssueComputationPopover({ agentId, host, theme, close }: PluginComposerPillPopoverProps) {
  const colors = theme.colors;
  const palette = useMemo(() => buildPalette(colors), [colors]);
  const toast = useToast();
  const { snapshot, busy, patchGoal, resumeSession } = useFleetGoalTracker(host.id, null);

  const goals = snapshot?.goals ?? [];
  const liveSessions = snapshot?.liveSessions ?? {};
  const myKey = makeSessionKey(host.id, agentId);
  const myLive = liveSessions[myKey];

  const boundGoals = useMemo(
    () =>
      goals.filter(
        (g) =>
          !g.archivedAt &&
          getEffectiveBoundSessions(g, liveSessions).some((s) => boundSessionKey(s) === myKey),
      ),
    [goals, liveSessions, myKey],
  );

  const hasClockNeed =
    isSessionActive(myLive) ||
    boundGoals.some((g) => g.status !== "done" || g.tasks.length > 0);
  const nowMs = useLiveClock(hasClockNeed);
  const radar = useMemo(() => evaluateGoalRadar(goals, liveSessions, nowMs), [goals, liveSessions, nowMs]);

  const openGoal = (goalId: string) => {
    close();
    fleetScreen.open({ screenId: "goals", params: { goalId, goalHostId: host.id } });
  };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: palette.surface }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          paddingHorizontal: 12,
          paddingVertical: 10,
          borderBottomWidth: hairline(),
          borderBottomColor: palette.border,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
          <Icon name="Target" size={14} color={colors.accent} />
          <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "700", color: colors.foreground }}>
            关联 Issue 与后台计算 ({boundGoals.length})
          </Text>
        </View>
        <Pressable onPress={close} accessibilityRole="button" accessibilityLabel="关闭">
          <Icon name="X" size={15} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
        {boundGoals.length === 0 ? (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>当前会话暂无关联 Issue。</Text>
        ) : (
          boundGoals.map((goal) => {
            const info = radar.get(goal.id);
            const hc = info ? healthColor(info.level, colors) : colors.foregroundMuted;
            return (
              <View
                key={goal.id}
                style={{
                  padding: 10,
                  borderRadius: 9,
                  backgroundColor: palette.canvas,
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  gap: 8,
                }}
              >
                <Pressable
                  onPress={() => openGoal(goal.id)}
                  style={{ flexDirection: "row", alignItems: "center", gap: 7 }}
                >
                  <StatusRing status={goal.status} level={info?.level ?? "idle"} colors={colors} size={14} />
                  {goal.identifier ? (
                    <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                      {goal.identifier}
                    </Text>
                  ) : null}
                  <Text numberOfLines={1} style={{ flex: 1, fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>
                    {goal.title}
                  </Text>
                  <Icon name="ChevronRight" size={13} color={colors.foregroundMuted} />
                </Pressable>

                {info ? (
                  <>
                    <PaceBar
                      progress={info.progress}
                      timePct={info.timePct}
                      level={info.level}
                      done={goal.status === "done"}
                      colors={colors}
                      palette={palette}
                    />
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 }}>
                        <LiveDot color={hc} size={6} />
                        <Text numberOfLines={1} style={{ fontSize: 11, fontWeight: "600", color: hc }}>
                          {info.verdictText}
                        </Text>
                      </View>
                      <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                        投入 {formatDuration(info.subtreeActiveMs)} · {info.dueLabel}
                      </Text>
                    </View>
                    {info.decision ? (
                      <Text numberOfLines={2} style={{ fontSize: 11, color: colors.foregroundMuted, lineHeight: 15 }}>
                        {info.decision.why}
                      </Text>
                    ) : null}
                  </>
                ) : null}

                {goal.tasks.length > 0 ? (
                  <View style={{ gap: 6, paddingTop: 4, borderTopWidth: hairline(), borderTopColor: palette.border }}>
                    <Text style={{ fontSize: 10.5, fontWeight: "700", color: colors.foregroundMuted }}>
                      后台计算 ({goal.tasks.length})
                    </Text>
                    {goal.tasks.map((task) => {
                      const statusLabel = getComputationStatusLabel(task);
                      const tone =
                        task.status === "running" || task.status === "completed"
                          ? colors.statusSuccess
                          : colors.statusWarning;
                      const timing = getComputationTiming(task, nowMs);
                      const heartbeatMs = task.lastHeartbeatAt ? Date.parse(task.lastHeartbeatAt) : NaN;
                      const live = liveSessions[makeSessionKey(task.serverId, task.agentId)];
                      const canCheck =
                        Boolean(live?.hostOnline) &&
                        live?.status === "idle" &&
                        live?.attentionReason !== "permission";

                      return (
                        <View
                          key={task.id}
                          style={{
                            padding: 8,
                            borderRadius: 7,
                            backgroundColor: palette.elevated,
                            borderWidth: hairline(),
                            borderColor: palette.border,
                            gap: 5,
                          }}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                            <Text numberOfLines={1} style={{ flex: 1, fontSize: 11.5, fontWeight: "600", color: colors.foreground }}>
                              {task.title}
                            </Text>
                            <Text style={{ fontSize: 10.5, fontWeight: "700", color: tone }}>{statusLabel}</Text>
                          </View>
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <View style={{ flex: 1, height: 4, borderRadius: 2, backgroundColor: palette.canvas, overflow: "hidden" }}>
                              {task.progress !== null ? (
                                <View style={{ width: `${task.progress}%`, height: 4, backgroundColor: tone }} />
                              ) : null}
                            </View>
                            <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                              {task.progress === null ? "待上报" : `${Math.round(task.progress)}%`}
                            </Text>
                          </View>
                          {task.message ? (
                            <Text numberOfLines={2} style={{ fontSize: 10.5, color: colors.foregroundMuted, lineHeight: 14 }}>
                              {task.message}
                            </Text>
                          ) : null}
                          <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>
                            持续 {timing.elapsedMs === null ? "未知" : formatDuration(timing.elapsedMs)} · 预计{" "}
                            {formatExpectedFinish(timing.estimatedCompletionAtMs, nowMs, task.status, timing.estimateIsExtrapolated)}
                          </Text>
                          <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>
                            {Number.isNaN(heartbeatMs) ? "尚未收到心跳" : `心跳 ${formatDuration(Math.max(0, nowMs - heartbeatMs))}前`}
                            {task.progressStaleAfterMs ? ` · 假活阈值 ${formatDuration(task.progressStaleAfterMs)}` : ""}
                          </Text>
                          {task.attentionAt && !task.acknowledgedAt ? (
                            <View style={{ flexDirection: "row", gap: 6, paddingTop: 2 }}>
                              <ActionBtn
                                label="催 Agent 检查"
                                size="xs"
                                disabled={busy || !canCheck}
                                colors={colors}
                                palette={palette}
                                onPress={() => {
                                  void resumeSession(
                                    goal.id,
                                    task.serverId,
                                    task.agentId,
                                    `请检查 Issue「${goal.title}」的后台任务「${task.title}」：${statusLabel}${task.progress === null ? "" : `，进度 ${task.progress}%`}。${task.message} 请核实真实日志/状态并继续推进。`,
                                  )
                                    .then(() => toast.show("已发送检查指令给 Agent", { variant: "success" }))
                                    .catch((err) => toast.error(err instanceof Error ? err.message : String(err)));
                                }}
                              />
                            </View>
                          ) : null}
                        </View>
                      );
                    })}
                  </View>
                ) : null}

                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {goal.status !== "in_review" && goal.status !== "done" ? (
                    <ActionBtn
                      label="送人审"
                      size="xs"
                      disabled={busy}
                      colors={colors}
                      palette={palette}
                      onPress={() => void patchGoal({ id: goal.id, status: "in_review" })}
                    />
                  ) : null}
                  {goal.status !== "done" ? (
                    <ActionBtn
                      label="标记完成"
                      size="xs"
                      variant="primary"
                      disabled={busy}
                      colors={colors}
                      palette={palette}
                      onPress={() => void patchGoal({ id: goal.id, status: "done" })}
                    />
                  ) : null}
                  <ActionBtn
                    label="打开详情"
                    size="xs"
                    variant="ghost"
                    colors={colors}
                    palette={palette}
                    onPress={() => openGoal(goal.id)}
                  />
                </View>
              </View>
            );
          })
        )}
      </ScrollView>
    </View>
  );
}

export function IssueComposerPill({ agentId, host, openPopover }: PluginComposerPillItemProps) {
  const { snapshot } = useFleetGoalTracker(host.id, null);
  const goals = snapshot?.goals ?? [];
  const liveSessions = snapshot?.liveSessions ?? {};
  const myKey = makeSessionKey(host.id, agentId);

  const boundGoals = useMemo(
    () =>
      goals.filter(
        (g) =>
          !g.archivedAt &&
          getEffectiveBoundSessions(g, liveSessions).some((s) => boundSessionKey(s) === myKey),
      ),
    [goals, liveSessions, myKey],
  );

  const radar = useMemo(() => evaluateGoalRadar(goals, liveSessions), [goals, liveSessions]);
  const summary = useMemo(
    () => resolveComposerPillSummary(boundGoals, liveSessions, radar, myKey),
    [boundGoals, liveSessions, radar, myKey],
  );

  if (!summary) return null;

  return (
    <ComposerPill
      icon={summary.icon}
      label={summary.label}
      title={summary.title}
      onPress={() => openPopover(IssueComputationPopover)}
    />
  );
}
