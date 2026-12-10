import { Text, View } from "react-native";
import type { Goal, LiveSession } from "../shared/contracts";
import { getComputationStatusLabel, getComputationTiming } from "../shared/computation";
import { formatDuration, makeSessionKey } from "../shared/health";
import { ActionBtn, MONO_FONT, SectionHeader } from "./primitives";
import { hairline, type Colors, type GoalPalette } from "./theme";

function formatTimestamp(ms: number | null): string {
  return ms === null ? "未知" : new Date(ms).toLocaleString(undefined, {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false,
  });
}

export function ComputationTasks({ goal, liveSessions, nowMs, busy, colors, palette, onSetAutoNudge, onRemove, onFollowup }: {
  goal: Goal;
  liveSessions: Readonly<Record<string, LiveSession>>;
  nowMs: number;
  busy: boolean;
  colors: Colors;
  palette: GoalPalette;
  onSetAutoNudge: (enabled: boolean) => void;
  onRemove: (id: string) => void;
  onFollowup: (serverId: string, agentId: string, prompt: string) => void;
}) {
  return (
    <View style={{ gap: 8 }}>
      <SectionHeader title={`后台计算 (${goal.tasks.length})`} colors={colors} />
      <Text style={{ fontSize: 11.5, color: colors.foregroundMuted, lineHeight: 17 }}>
        {goal.tasks.length ? "计算完成后，由 Agent 检查结果并继续推进目标。停止监控不会终止计算。" : "可让关联 Agent 登记后台计算任务，持续追踪进度和心跳。"}
      </Text>
      <View style={{ padding: 10, gap: 7, borderRadius: 9, backgroundColor: palette.elevated, borderWidth: hairline(), borderColor: palette.border }}>
        <Text style={{ fontSize: 11.5, color: colors.foreground, lineHeight: 17 }}>
          异常、中止或完成后，若 Agent 在 1 分钟内未跟进，则提醒你。自动催促仅在此处授权后启用。
        </Text>
        <ActionBtn
          label={goal.taskAutoNudge ? "已授权自动催促 · 点击关闭" : "授权此目标自动催促 Agent"}
          variant={goal.taskAutoNudge ? "primary" : "default"}
          disabled={busy || Boolean(goal.archivedAt)}
          colors={colors}
          palette={palette}
          onPress={() => onSetAutoNudge(!goal.taskAutoNudge)}
        />
      </View>
      {goal.tasks.map((task) => {
        const live = liveSessions[makeSessionKey(task.serverId, task.agentId)];
        const bound = goal.sessions.some((s) => s.serverId === task.serverId && s.agentId === task.agentId);
        const canFollowup = bound && live?.hostOnline && live.status === "idle" && live.attentionReason !== "permission";
        const tone = task.status === "running" || task.status === "completed" ? colors.statusSuccess : colors.statusWarning;
        const heartbeatMs = task.lastHeartbeatAt ? Date.parse(task.lastHeartbeatAt) : NaN;
        const timing = getComputationTiming(task, nowMs);
        const statusLabel = getComputationStatusLabel(task);
        const lastProgressMs = task.lastProgressAt ? Date.parse(task.lastProgressAt) : NaN;
        return (
          <View key={task.id} style={{ padding: 10, gap: 7, borderRadius: 9, backgroundColor: palette.canvas, borderWidth: hairline(), borderColor: palette.border }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text numberOfLines={2} style={{ flex: 1, fontSize: 12, fontWeight: "600", color: colors.foreground }}>{task.title}</Text>
              <Text style={{ fontSize: 11, fontWeight: "600", color: tone }}>{statusLabel}</Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View style={{ flex: 1, height: 5, borderRadius: 3, backgroundColor: palette.elevated, overflow: "hidden" }}>
                {task.progress !== null ? <View style={{ width: `${task.progress}%`, height: 5, backgroundColor: tone }} /> : null}
              </View>
              <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>{task.progress === null ? "进度待上报" : `${Math.round(task.progress)}%`}</Text>
            </View>
            {task.message ? <Text numberOfLines={3} style={{ fontSize: 11.5, lineHeight: 16, color: colors.foregroundMuted }}>{task.message}</Text> : null}
            <View style={{ gap: 3 }}>
              <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>
                开始时间：{formatTimestamp(timing.startedAtMs)}{timing.startIsRegistration ? "（登记时间）" : ""}
              </Text>
              <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>
                持续时间：{timing.elapsedMs === null ? "未知" : formatDuration(timing.elapsedMs)}
              </Text>
              <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>
                预期完成时间：{timing.estimatedCompletionAtMs !== null
                  ? `${formatTimestamp(timing.estimatedCompletionAtMs)}${timing.estimateIsExtrapolated ? "（按进度估算）" : ""}${timing.estimatedCompletionAtMs < nowMs ? "（已超时）" : ""}`
                  : task.status === "running" ? "进度不足，待估算" : task.status === "stalled" ? "异常，待更新" : "已结束"}
              </Text>
            </View>
            <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>
              {Number.isNaN(heartbeatMs) ? "尚未收到心跳" : `最近心跳 ${formatDuration(Math.max(0, nowMs - heartbeatMs))}前`}
              {task.progressStaleAfterMs ? ` · 假活阈值 ${formatDuration(task.progressStaleAfterMs)}` : ""}
              {!Number.isNaN(lastProgressMs) && task.progressStaleAfterMs ? `（最近进展 ${formatDuration(Math.max(0, nowMs - lastProgressMs))}前）` : ""}
              {!bound ? " · 会话已解绑" : !live?.hostOnline ? " · 会话离线" : ""}
              {task.acknowledgedAt ? " · 本次提醒已处理" : task.handledAt ? " · 已提醒" : ""}
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {task.attentionAt && !task.acknowledgedAt ? (
                <ActionBtn label="催 Agent 跟进" size="xs" disabled={busy || !canFollowup || Boolean(goal.archivedAt)} colors={colors} palette={palette}
                  onPress={() => onFollowup(task.serverId, task.agentId, `请检查 Issue「${goal.title}」的后台任务「${task.title}」：${statusLabel}${task.progress === null ? "" : `，进度 ${task.progress}%`}。${task.message} 请核实真实日志/状态并继续推进，更新 Issue 状态。`)} />
              ) : null}
              <ActionBtn label="停止监控" size="xs" variant="ghost" disabled={busy} colors={colors} palette={palette} onPress={() => onRemove(task.id)} />
            </View>
          </View>
        );
      })}
    </View>
  );
}
