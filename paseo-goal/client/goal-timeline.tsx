import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Markdown, TextInput } from "@getpaseo/plugin/client/ui";
import type {
  Goal,
  GoalActivityEvent,
  GoalStatus,
  GoalTimelineEntry,
  GoalTimelineListOutput,
} from "../shared/contracts";
import { formatDeadlineAt } from "../shared/deadline";
import { COMPUTATION_STATUS_LABEL } from "../shared/computation";
import { ActionBtn, MONO_FONT, SectionHeader } from "./primitives";
import { hairline, STATUS_META, type Colors, type GoalPalette } from "./theme";

export interface GoalTimelineProps {
  goal: Goal;
  nowMs: number;
  busy: boolean;
  colors: Colors;
  palette: GoalPalette;
  onLoadTimeline?: (goalId: string) => Promise<GoalTimelineListOutput>;
  onAddComment?: (input: { goalId: string; body: string; nextStatus?: GoalStatus }) => Promise<unknown>;
  onDeleteComment?: (goalId: string, entryId: string) => Promise<unknown>;
  onOpenSession?: (serverId: string, agentId: string) => void;
}

export function formatActivitySummary(event: GoalActivityEvent): string {
  switch (event.type) {
    case "created":
      return event.origin === "handoff"
        ? "由父会话 Handoff 自动创建了该目标"
        : event.origin === "agent_tool"
          ? "创建了该目标"
          : "创建了该目标";
    case "status_changed":
      return `将状态从「${STATUS_META[event.from].label}」改为「${STATUS_META[event.to].label}」`;
    case "labels_changed": {
      const parts: string[] = [];
      if (event.added.length > 0) parts.push(`添加标签 ${event.added.map((l) => `#${l}`).join(" ")}`);
      if (event.removed.length > 0) parts.push(`移除标签 ${event.removed.map((l) => `#${l}`).join(" ")}`);
      return parts.join("，") || "更新了标签";
    }
    case "due_changed":
      if (!event.to) return "清除了截止时间";
      if (!event.from) return `设置截止时间为 ${formatDeadlineAt(event.to)}`;
      return `将截止时间调整为 ${formatDeadlineAt(event.to)}`;
    case "parent_changed":
      if (!event.toLabel) return "移至顶层目标";
      return `移动到「${event.toLabel}」下`;
    case "deps_changed": {
      const parts: string[] = [];
      if (event.added.length > 0) parts.push(`新增前置依赖 ${event.added.join("、")}`);
      if (event.removed.length > 0) parts.push(`移除前置依赖 ${event.removed.join("、")}`);
      return parts.join("，") || "更新了前置依赖";
    }
    case "kr_changed":
      return event.summary;
    case "session_bound":
      return `绑定会话「${event.sessionTitle}」`;
    case "session_unbound":
      return `解绑会话「${event.sessionTitle}」`;
    case "recovery_event":
      return event.summary;
    case "computation_event": {
      const statusLabel = COMPUTATION_STATUS_LABEL[event.status] ?? event.status;
      const pct = event.progress === null ? "" : ` (${event.progress}%)`;
      return `后台任务「${event.taskTitle}」状态变为${statusLabel}${pct}${event.message ? `：${event.message}` : ""}`;
    }
    case "archived":
      return event.archived ? "归档了该目标" : "恢复了该目标";
  }
}

function formatTimelineTime(iso: string, nowMs: number): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffMs = nowMs - ts;
  if (diffMs >= 0 && diffMs < 60_000) return "刚刚";
  if (diffMs >= 0 && diffMs < 3600_000) return `${Math.floor(diffMs / 60_000)} 分钟前`;
  if (diffMs >= 0 && diffMs < 86_400_000) return `${Math.floor(diffMs / 3600_000)} 小时前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const mi = String(d.getMinutes()).padStart(2, "0");
  return `${mm}/${dd} ${hh}:${mi}`;
}

export function GoalTimeline({
  goal,
  nowMs,
  busy,
  colors,
  palette,
  onLoadTimeline,
  onAddComment,
  onDeleteComment,
  onOpenSession,
}: GoalTimelineProps) {
  const [entries, setEntries] = useState<GoalTimelineEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<"all" | "comment">("all");
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);

  useEffect(() => {
    setDraft("");
    setLoadError(null);
  }, [goal.id]);

  useEffect(() => {
    if (!onLoadTimeline) {
      setEntries([]);
      return;
    }
    let active = true;
    setLoading(true);
    setLoadError(null);
    void onLoadTimeline(goal.id)
      .then((res) => {
        if (!active) return;
        setEntries(res.entries);
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [goal.id, goal.lastActivityAt, goal.commentCount, refreshTick, onLoadTimeline]);

  const commentCount = useMemo(
    () => entries.filter((entry) => entry.kind === "comment").length,
    [entries],
  );
  const visibleEntries = useMemo(
    () => (mode === "comment" ? entries.filter((entry) => entry.kind === "comment") : entries),
    [entries, mode],
  );

  const submitComment = async (nextStatus?: GoalStatus) => {
    if (!onAddComment || submitting) return;
    const body = draft;
    if (!body.trim()) return;
    setSubmitting(true);
    try {
      const result = await onAddComment({ goalId: goal.id, body, nextStatus });
      if (result !== false) {
        setDraft("");
        setRefreshTick((n) => n + 1);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const removeComment = async (entryId: string) => {
    if (!onDeleteComment || busy) return;
    const result = await onDeleteComment(goal.id, entryId);
    if (result !== false) setRefreshTick((n) => n + 1);
  };

  return (
    <View style={{ gap: 8 }}>
      <SectionHeader
        title={`动态与评论 (${entries.length})`}
        colors={colors}
        trailing={
          <View
            style={{
              flexDirection: "row",
              borderRadius: 6,
              backgroundColor: palette.canvas,
              borderWidth: hairline(),
              borderColor: palette.border,
              padding: 2,
              gap: 2,
            }}
          >
            {(
              [
                { id: "all", label: `全部 ${entries.length}` },
                { id: "comment", label: `仅评论 ${commentCount}` },
              ] as const
            ).map((tab) => {
              const active = mode === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  accessibilityRole="tab"
                  accessibilityState={{ selected: active }}
                  onPress={() => setMode(tab.id)}
                  style={{
                    paddingVertical: 2,
                    paddingHorizontal: 7,
                    borderRadius: 4,
                    backgroundColor: active ? palette.elevated : "transparent",
                  }}
                >
                  <Text style={{ fontSize: 10.5, fontWeight: active ? "700" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                    {tab.label}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        }
      />

      {loadError ? (
        <Text style={{ fontSize: 11.5, color: colors.statusDanger }}>加载时间线失败：{loadError}</Text>
      ) : loading && entries.length === 0 ? (
        <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>正在加载动态与评论…</Text>
      ) : visibleEntries.length === 0 ? (
        <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
          {mode === "comment" ? "暂无评论。用评论记录进展、验证结论或交接备注。" : "暂无动态记录。"}
        </Text>
      ) : (
        <View style={{ gap: 8 }}>
          {visibleEntries.map((entry) => {
            if (entry.kind === "activity") {
              return (
                <View
                  key={entry.id}
                  style={{
                    flexDirection: "row",
                    alignItems: "flex-start",
                    gap: 8,
                    paddingHorizontal: 4,
                  }}
                >
                  <View
                    style={{
                      width: 6,
                      height: 6,
                      borderRadius: 3,
                      marginTop: 6,
                      backgroundColor: entry.actor.kind === "agent" ? colors.accent : colors.foregroundMuted,
                    }}
                  />
                  <Text style={{ flex: 1, fontSize: 11.5, lineHeight: 17, color: colors.foregroundMuted }}>
                    <Text style={{ fontWeight: "600", color: colors.foreground }}>{entry.actor.label}</Text>{" "}
                    {formatActivitySummary(entry.event)}
                  </Text>
                  <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                    {formatTimelineTime(entry.createdAt, nowMs)}
                  </Text>
                </View>
              );
            }

            const canJumpSession = Boolean(entry.author.serverId && entry.author.agentId && onOpenSession);
            return (
              <View
                key={entry.id}
                style={{
                  padding: 10,
                  borderRadius: 8,
                  backgroundColor: palette.canvas,
                  borderWidth: hairline(),
                  borderColor: entry.author.kind === "agent" ? palette.borderStrong : palette.border,
                  gap: 6,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                    {canJumpSession ? (
                      <Pressable
                        onPress={() => onOpenSession!(entry.author.serverId!, entry.author.agentId!)}
                        style={{ flexDirection: "row", alignItems: "center", gap: 5 }}
                      >
                        <Text style={{ fontSize: 11.5, fontWeight: "700", color: colors.accent }}>
                          {entry.author.label}
                        </Text>
                        <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>Agent ↗</Text>
                      </Pressable>
                    ) : (
                      <Text style={{ fontSize: 11.5, fontWeight: "700", color: colors.foreground }}>
                        {entry.author.label}
                      </Text>
                    )}
                    <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                      {formatTimelineTime(entry.createdAt, nowMs)}
                    </Text>
                  </View>
                  {onDeleteComment && !goal.archivedAt ? (
                    <Pressable
                      disabled={busy}
                      accessibilityRole="button"
                      accessibilityLabel="删除评论"
                      onPress={() => void removeComment(entry.id)}
                      style={{ paddingHorizontal: 4, paddingVertical: 2 }}
                    >
                      <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>删除</Text>
                    </Pressable>
                  ) : null}
                </View>
                <Markdown>{entry.body}</Markdown>
              </View>
            );
          })}
        </View>
      )}

      {onAddComment && !goal.archivedAt ? (
        <View style={{ gap: 6, marginTop: 2 }}>
          <TextInput
            value={draft}
            onChangeText={setDraft}
            multiline
            accessibilityLabel="发表评论（Markdown）"
            placeholder="写下进展、验证结论、打回意见或交接备注（支持 Markdown）…"
            placeholderTextColor={colors.foregroundMuted}
            style={{
              minHeight: 68,
              fontSize: 12.5,
              lineHeight: 19,
              color: colors.foreground,
              backgroundColor: palette.canvas,
              borderWidth: hairline(),
              borderColor: palette.borderStrong,
              borderRadius: 8,
              padding: 9,
              textAlignVertical: "top",
            }}
          />
          <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: 6 }}>
            {goal.status === "in_review" ? (
              <>
                <ActionBtn
                  label="评论并打回"
                  size="xs"
                  disabled={busy || submitting || !draft.trim()}
                  colors={colors}
                  palette={palette}
                  onPress={() => void submitComment("in_progress")}
                />
                <ActionBtn
                  label="评论并完成"
                  size="xs"
                  disabled={busy || submitting || !draft.trim()}
                  colors={colors}
                  palette={palette}
                  onPress={() => void submitComment("done")}
                />
              </>
            ) : null}
            <ActionBtn
              label={submitting ? "发送中…" : "发表评论"}
              size="xs"
              variant="primary"
              disabled={busy || submitting || !draft.trim()}
              colors={colors}
              palette={palette}
              onPress={() => void submitComment()}
            />
          </View>
        </View>
      ) : null}
    </View>
  );
}
