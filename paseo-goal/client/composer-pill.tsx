import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginComposerPillItemProps, PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import {
  getComputationStatusLabel,
  getComputationTiming,
  getTaskAttention,
} from "../shared/computation";
import type { ComputationTask, Goal } from "../shared/contracts";
import {
  boundSessionKey,
  formatDuration,
  getEffectiveBoundSessions,
  makeSessionKey,
} from "../shared/health";
import { useFleetGoalTracker } from "./fleet-tracker";
import { fleetScreen } from "./fleet-screen";
import { useLiveClock } from "./goal-store";
import { ActionBtn, MONO_FONT } from "./primitives";
import { buildPalette, hairline } from "./theme";

export interface ComposerPillSummary {
  icon: "Cpu" | "AlertTriangle" | "CheckCircle2";
  label: string;
  title: string;
}

function findSessionTasks(goal: Goal, myKey: string): ComputationTask[] {
  const mine = goal.tasks.filter((t) => makeSessionKey(t.serverId, t.agentId) === myKey);
  return mine.length > 0 ? mine : goal.tasks;
}

export function resolveComposerPillSummary(
  boundGoals: readonly Goal[],
  myKey: string,
): ComposerPillSummary | null {
  const tasks = boundGoals.flatMap((goal) => findSessionTasks(goal, myKey));
  if (tasks.length === 0) return null;

  const attention = boundGoals
    .map((goal) => getTaskAttention({ ...goal, tasks: findSessionTasks(goal, myKey) }))
    .filter((task): task is ComputationTask => task !== undefined);
  const task = attention.find((t) => t.status !== "completed")
    ?? attention[0]
    ?? tasks.find((t) => t.status === "running")
    ?? tasks[0];
  const tag = getComputationStatusLabel(task);
  const progress = task.status === "running" && task.progress !== null ? ` ${Math.round(task.progress)}%` : "";
  const runningCount = tasks.filter((t) => t.status === "running").length;
  const count = runningCount || tasks.length;
  return {
    icon: task.status === "running" ? "Cpu" : task.status === "completed" ? "CheckCircle2" : "AlertTriangle",
    label: `后台计算 · ${tag}${progress}${count > 1 ? ` · ${count}项` : ""}`,
    title: `${task.title}：${tag}${progress}`,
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
  const { snapshot, busy, resumeSession } = useFleetGoalTracker(host.id, null);

  const goals = snapshot?.goals ?? [];
  const liveSessions = snapshot?.liveSessions ?? {};
  const myKey = makeSessionKey(host.id, agentId);

  const boundGoals = useMemo(
    () =>
      goals.filter(
        (g) =>
          !g.archivedAt &&
          findSessionTasks(g, myKey).length > 0 &&
          getEffectiveBoundSessions(g, liveSessions).some((s) => boundSessionKey(s) === myKey),
      ),
    [goals, liveSessions, myKey],
  );

  const nowMs = useLiveClock(boundGoals.some((g) => findSessionTasks(g, myKey).some((t) => t.status === "running" || t.status === "stalled")));
  const taskCount = boundGoals.reduce((count, goal) => count + findSessionTasks(goal, myKey).length, 0);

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
          <Icon name="Cpu" size={14} color={colors.accent} />
          <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "700", color: colors.foreground }}>
            后台计算 ({taskCount})
          </Text>
        </View>
        <Pressable onPress={close} accessibilityRole="button" accessibilityLabel="关闭">
          <Icon name="X" size={15} color={colors.foregroundMuted} />
        </Pressable>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
        {boundGoals.length === 0 ? (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>当前会话暂无后台计算。</Text>
        ) : (
          boundGoals.map((goal) => {
            const tasks = findSessionTasks(goal, myKey);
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

                {tasks.length > 0 ? (
                  <View style={{ gap: 6, paddingTop: 4, borderTopWidth: hairline(), borderTopColor: palette.border }}>
                    <Text style={{ fontSize: 10.5, fontWeight: "700", color: colors.foregroundMuted }}>
                      后台计算 ({tasks.length})
                    </Text>
                    {tasks.map((task) => {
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
          findSessionTasks(g, myKey).length > 0 &&
          getEffectiveBoundSessions(g, liveSessions).some((s) => boundSessionKey(s) === myKey),
      ),
    [goals, liveSessions, myKey],
  );

  const summary = useMemo(
    () => resolveComposerPillSummary(boundGoals, myKey),
    [boundGoals, myKey],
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
