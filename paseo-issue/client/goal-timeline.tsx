import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, Markdown, TextInput } from "@getpaseo/plugin/client/ui";
import type {
  CommentAttentionKind,
  Goal,
  GoalActivityEvent,
  GoalCommentEntry,
  GoalPatch,
  GoalStatus,
  GoalTimelineEntry,
  GoalTimelineListOutput,
} from "../shared/contracts";
import { formatDeadlineAt } from "../shared/deadline";
import { COMPUTATION_STATUS_LABEL } from "../shared/computation";
import { ISSUE_PRIORITIES } from "../shared/priority";
import { stripMarkdownPreview, type AttentionKind, type LiveInboxItem } from "./linear-view-model";
import { ActionBtn, MONO_FONT, ProviderBadge } from "./primitives";
import { formatShortRelativeTime, hairline, STATUS_META, type Colors, type GoalPalette } from "./theme";
import { borderlessInputStyle } from "./web";

export interface GoalTimelineProps {
  goal: Goal;
  nowMs: number;
  busy: boolean;
  compact?: boolean;
  colors: Colors;
  palette: GoalPalette;
  liveAttentions?: readonly LiveInboxItem[];
  focusCommentId?: string | null;
  onLoadTimeline?: (goalId: string) => Promise<GoalTimelineListOutput>;
  onAddComment?: (input: {
    goalId: string;
    body: string;
    nextStatus?: GoalStatus;
    needsHuman?: boolean;
    attentionKind?: CommentAttentionKind;
    replyToId?: string;
    resolveAttentionId?: string;
    notifyAgent?: boolean;
  }) => Promise<unknown>;
  onResolveAttention?: (goalId: string, entryId: string, action?: "resolve" | "dismiss", resolution?: string) => Promise<unknown>;
  onApprovePermission?: (serverId: string, agentId: string, requestId?: string) => Promise<unknown>;
  onResumeSession?: (goalId: string, serverId: string, agentId: string, prompt?: string) => Promise<unknown>;
  onDispatchSession?: (goalId: string) => Promise<unknown>;
  onPatchGoal?: (patch: GoalPatch) => Promise<unknown>;
  onDeleteComment?: (goalId: string, entryId: string) => Promise<unknown>;
  onOpenSession?: (serverId: string, agentId: string) => void;
}

export function formatActivitySummary(event: GoalActivityEvent): string {
  switch (event.type) {
    case "created":
      return event.origin === "handoff" ? "由父会话 Handoff 自动创建了该目标" : "创建了该目标";
    case "status_changed":
      return `将状态从「${STATUS_META[event.from].label}」改为「${STATUS_META[event.to].label}」`;
    case "priority_changed":
      return `将优先级从「${ISSUE_PRIORITIES[event.from].label}」改为「${ISSUE_PRIORITIES[event.to].label}」`;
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
      return event.role === "subagent" ? `自动绑定子会话「${event.sessionTitle}」` : `绑定会话「${event.sessionTitle}」`;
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

function attentionTone(
  kind: AttentionKind,
  colors: Colors,
  palette: GoalPalette,
): { tag: string; color: string; bg: string; border: string } {
  switch (kind) {
    case "permission":
      return { tag: "@我 · 待审批", color: colors.statusWarning, bg: palette.warningSoft, border: palette.warningBorder };
    case "session_error":
      return { tag: "@我 · 会话报错", color: colors.statusDanger, bg: palette.dangerSoft, border: palette.dangerBorder };
    case "review":
      return { tag: "@我 · 待验收", color: colors.statusSuccess, bg: palette.successSoft, border: palette.successBorder };
    case "session_stopped":
      return { tag: "@我 · 会话已停", color: colors.statusWarning, bg: palette.warningSoft, border: palette.warningBorder };
    default:
      return { tag: "@我 · 待回复", color: colors.accent, bg: palette.accentSoft, border: palette.accentBorder };
  }
}

type ReplyMode = "question_send" | "question_note" | "reject_review" | "deny_permission";

export function GoalTimeline({
  goal,
  nowMs,
  busy,
  compact = false,
  colors,
  palette,
  liveAttentions = [],
  focusCommentId,
  onLoadTimeline,
  onAddComment,
  onResolveAttention,
  onApprovePermission,
  onResumeSession,
  onDispatchSession,
  onPatchGoal,
  onDeleteComment,
  onOpenSession,
}: GoalTimelineProps) {
  const [entries, setEntries] = useState<GoalTimelineEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mode, setMode] = useState<"all" | "comment">("comment");
  const [draft, setDraft] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [replyingKey, setReplyingKey] = useState<string | null>(null);
  const [replyMode, setReplyMode] = useState<ReplyMode>("question_send");
  const [replyDraft, setReplyDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  useEffect(() => {
    setDraft("");
    setLoadError(null);
    setReplyingKey(null);
    setReplyDraft("");
    setConfirmDeleteId(null);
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

  const commentById = useMemo(() => {
    const map = new Map<string, GoalCommentEntry>();
    for (const e of entries) {
      if (e.kind === "comment") map.set(e.id, e);
    }
    return map;
  }, [entries]);

  const commentCount = useMemo(
    () => entries.filter((entry) => entry.kind === "comment").length,
    [entries],
  );
  const visibleEntries = useMemo(
    () => (mode === "comment" ? entries.filter((entry) => entry.kind === "comment") : entries),
    [entries, mode],
  );

  const openLiveCards = useMemo(
    () => liveAttentions.filter((item): item is LiveInboxItem => item.source === "live"),
    [liveAttentions],
  );

  const submitComment = async (nextStatus?: GoalStatus) => {
    if (!onAddComment || submitting) return;
    if (!draft.trim()) return;
    setSubmitting(true);
    try {
      const result = await onAddComment({
        goalId: goal.id,
        body: draft,
        nextStatus,
        ...(nextStatus === "in_progress" ? { notifyAgent: true } : {}),
      });
      if (result !== false) {
        setDraft("");
        setRefreshTick((n) => n + 1);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const submitInlineReply = async (opts: {
    replyToCommentId?: string;
    resolveAttentionId?: string;
    mode: ReplyMode;
    notifyAgent: boolean;
  }) => {
    if (!onAddComment || submitting || !replyDraft.trim()) return;
    setSubmitting(true);
    try {
      const nextStatus: GoalStatus | undefined =
        opts.mode === "reject_review" ? "in_progress" : undefined;
      const res = await onAddComment({
        goalId: goal.id,
        body: replyDraft,
        nextStatus,
        replyToId: opts.replyToCommentId,
        resolveAttentionId: opts.resolveAttentionId,
        notifyAgent: opts.notifyAgent,
      });
      if (res !== false) {
        setReplyingKey(null);
        setReplyDraft("");
        setRefreshTick((n) => n + 1);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const removeComment = async (entryId: string) => {
    if (!onDeleteComment || busy) return;
    setConfirmDeleteId(null);
    const result = await onDeleteComment(goal.id, entryId);
    if (result !== false) setRefreshTick((n) => n + 1);
  };

  const renderInlineReplyBox = (opts: { key: string; replyToCommentId?: string; resolveAttentionId?: string }) => {
    const placeholder =
      replyMode === "reject_review"
        ? "说明需要返工或补充的点，发送后自动退回「推进中」并通知 Agent…"
        : replyMode === "deny_permission"
          ? "说明拒绝权限的原因或替代方案，发送给 Agent…"
          : replyMode === "question_note"
            ? "仅作为时间线备注记录（不会唤醒空闲 Agent）…"
            : "回复 Agent（发送会立即唤醒空闲会话，仅备注则只写入评论时间线）…";
    return (
      <View
        style={{
          marginTop: 4,
          padding: 10,
          borderRadius: 8,
          backgroundColor: palette.subtle,
          borderWidth: hairline(),
          borderColor: palette.borderStrong,
          gap: 8,
        }}
      >
        <TextInput
          value={replyDraft}
          onChangeText={setReplyDraft}
          multiline
          placeholder={placeholder}
          placeholderTextColor={palette.textMuted}
          style={[
            {
              minHeight: 48,
              fontSize: 13,
              lineHeight: 19,
              color: colors.foreground,
              backgroundColor: "transparent",
              textAlignVertical: "top",
            },
            borderlessInputStyle(),
          ]}
        />
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
          <Text style={{ fontSize: 11, color: palette.textMuted }}>
            {replyMode === "question_note" ? "仅记录备注，不唤醒空闲 Agent · 支持 Markdown" : "支持标准 Markdown"}
          </Text>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <ActionBtn label="取消" size="xs" variant="ghost" colors={colors} palette={palette} onPress={() => { setReplyingKey(null); setReplyDraft(""); }} />
            {replyMode === "reject_review" ? (
              <ActionBtn
                label="打回并发送给 Agent"
                size="xs"
                variant="primary"
                disabled={busy || submitting || !replyDraft.trim()}
                colors={colors}
                palette={palette}
                onPress={() => void submitInlineReply({ replyToCommentId: opts.replyToCommentId, resolveAttentionId: opts.resolveAttentionId, mode: "reject_review", notifyAgent: true })}
              />
            ) : replyMode === "deny_permission" ? (
              <ActionBtn
                label="拒绝并发送说明"
                size="xs"
                variant="primary"
                disabled={busy || submitting || !replyDraft.trim()}
                colors={colors}
                palette={palette}
                onPress={() => void submitInlineReply({ replyToCommentId: opts.replyToCommentId, resolveAttentionId: opts.resolveAttentionId, mode: "deny_permission", notifyAgent: true })}
              />
            ) : replyMode === "question_note" ? (
              <ActionBtn
                label="仅留备注"
                size="xs"
                variant="primary"
                disabled={busy || submitting || !replyDraft.trim()}
                colors={colors}
                palette={palette}
                onPress={() => void submitInlineReply({ replyToCommentId: opts.replyToCommentId, resolveAttentionId: opts.resolveAttentionId, mode: "question_note", notifyAgent: false })}
              />
            ) : (
              <>
                <ActionBtn
                  label="仅留备注"
                  size="xs"
                  variant="outline"
                  disabled={busy || submitting || !replyDraft.trim()}
                  colors={colors}
                  palette={palette}
                  onPress={() => void submitInlineReply({ replyToCommentId: opts.replyToCommentId, resolveAttentionId: opts.resolveAttentionId, mode: "question_send", notifyAgent: false })}
                />
                <ActionBtn
                  label="回复并发送给 Agent"
                  size="xs"
                  variant="primary"
                  disabled={busy || submitting || !replyDraft.trim()}
                  colors={colors}
                  palette={palette}
                  onPress={() => void submitInlineReply({ replyToCommentId: opts.replyToCommentId, resolveAttentionId: opts.resolveAttentionId, mode: "question_send", notifyAgent: true })}
                />
              </>
            )}
          </View>
        </View>
      </View>
    );
  };

  return (
    <View style={{ gap: 12 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>动态与评论</Text>
        <View
          style={{
            flexDirection: "row",
            borderRadius: 6,
            backgroundColor: palette.subtle,
            borderWidth: hairline(),
            borderColor: palette.border,
            padding: 2,
            gap: 2,
          }}
        >
          {(
            [
              { id: "comment", label: `仅评论 ${commentCount}` },
              { id: "all", label: `全部 ${entries.length}` },
            ] as const
          ).map((tab) => {
            const active = mode === tab.id;
            return (
              <Pressable
                key={tab.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                hitSlop={compact ? 6 : 2}
                onPress={() => setMode(tab.id)}
                style={{
                  minHeight: compact ? 30 : undefined,
                  paddingVertical: compact ? 5 : 2,
                  paddingHorizontal: compact ? 10 : 8,
                  borderRadius: 4,
                  justifyContent: "center",
                  backgroundColor: active ? palette.surface : "transparent",
                }}
              >
                <Text style={{ fontSize: compact ? 12 : 11.5, fontWeight: active ? "600" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                  {tab.label}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {loadError ? (
        <Text style={{ fontSize: 12, color: colors.statusDanger }}>加载时间线失败：{loadError}</Text>
      ) : loading && entries.length === 0 && openLiveCards.length === 0 ? (
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>正在加载动态与评论…</Text>
      ) : visibleEntries.length === 0 && openLiveCards.length === 0 ? (
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
          {mode === "comment" ? "暂无评论。用评论记录进展、验证结论或交接备注。" : "暂无动态记录。"}
        </Text>
      ) : (
        <View style={{ gap: 11 }}>
          {visibleEntries.map((entry) => {
            if (entry.kind === "activity") {
              const initial = entry.actor.label.slice(0, 1);
              return (
                <View key={entry.id} style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <View
                    style={{
                      width: 18,
                      height: 18,
                      borderRadius: 9,
                      backgroundColor: entry.actor.kind === "agent" ? palette.accentSoft : palette.elevated,
                      alignItems: "center",
                      justifyContent: "center",
                      flexShrink: 0,
                    }}
                  >
                    <Text style={{ fontSize: 10, fontWeight: "600", color: entry.actor.kind === "agent" ? colors.accent : colors.foregroundMuted }}>
                      {initial}
                    </Text>
                  </View>
                  <Text style={{ flex: 1, fontSize: 12.5, lineHeight: 18, color: colors.foregroundMuted }}>
                    <Text style={{ fontWeight: "500", color: colors.foreground }}>{entry.actor.label}</Text>{" "}
                    {formatActivitySummary(entry.event)} · {formatShortRelativeTime(entry.createdAt, nowMs)}
                  </Text>
                </View>
              );
            }

            const attn = entry.attention ?? null;
            const isOpenAttn = attn?.status === "open";
            const tone = attn ? attentionTone(attn.kind, colors, palette) : null;
            const isFocused = Boolean(focusCommentId && focusCommentId === entry.id);
            const quoted = entry.replyToId ? commentById.get(entry.replyToId) : undefined;
            const canJump = Boolean(entry.author.serverId && entry.author.agentId && onOpenSession);
            const isReplying = replyingKey === entry.id;

            return (
              <View
                key={entry.id}
                style={{
                  paddingHorizontal: compact ? 12 : 14,
                  paddingVertical: compact ? 10 : 12,
                  borderRadius: 10,
                  backgroundColor: isOpenAttn && tone ? tone.bg : palette.surface,
                  borderWidth: isFocused ? 2 : isOpenAttn ? 1.5 : hairline(),
                  borderColor: isFocused ? colors.accent : isOpenAttn && tone ? tone.border : palette.border,
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0, flexWrap: "wrap" }}>
                    {entry.author.kind === "agent" ? (
                      <ProviderBadge
                        provider={entry.author.provider}
                        title={entry.author.label}
                        hostId={entry.author.serverId}
                        size={18}
                        showDot={false}
                        dimIdle={false}
                        colors={colors}
                        palette={palette}
                      />
                    ) : (
                      <View
                        style={{
                          width: 18,
                          height: 18,
                          borderRadius: 9,
                          backgroundColor: palette.elevated,
                          alignItems: "center",
                          justifyContent: "center",
                        }}
                      >
                        <Text style={{ fontSize: 10, fontWeight: "600", color: colors.foregroundMuted }}>
                          {entry.author.label.slice(0, 1)}
                        </Text>
                      </View>
                    )}
                    <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                      {entry.author.label}
                    </Text>
                    {canJump ? (
                      <Pressable
                        onPress={() => onOpenSession!(entry.author.serverId!, entry.author.agentId!)}
                        style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4, backgroundColor: palette.accentSoft }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: "500", color: colors.accent }}>Agent ↗</Text>
                      </Pressable>
                    ) : null}
                    <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                      {formatShortRelativeTime(entry.createdAt, nowMs)}
                    </Text>
                  </View>

                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    {attn && isOpenAttn && tone ? (
                      <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: tone.border }}>
                        <Text style={{ fontSize: 11, fontWeight: "600", color: tone.color }}>● {tone.tag}</Text>
                      </View>
                    ) : attn?.resolution ? (
                      <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: palette.canvas, borderWidth: hairline(), borderColor: palette.border }}>
                        <Text style={{ fontSize: 11, fontWeight: "500", color: colors.foregroundMuted }}>{attn.resolution}</Text>
                      </View>
                    ) : null}
                    {onAddComment && !goal.archivedAt && !isOpenAttn ? (
                      <Pressable
                        disabled={busy}
                        accessibilityRole="button"
                        accessibilityLabel="回复评论"
                        hitSlop={compact ? 8 : 4}
                        onPress={() => {
                          setConfirmDeleteId(null);
                          if (isReplying) {
                            setReplyingKey(null);
                            setReplyDraft("");
                          } else {
                            setReplyingKey(entry.id);
                            setReplyMode("question_note");
                            setReplyDraft("");
                          }
                        }}
                        style={{ paddingHorizontal: compact ? 6 : 4, paddingVertical: compact ? 4 : 2 }}
                      >
                        <Text style={{ fontSize: compact ? 12 : 11, color: isReplying ? colors.accent : colors.foregroundMuted }}>
                          {isReplying ? "收起" : "回复"}
                        </Text>
                      </Pressable>
                    ) : null}
                    {onDeleteComment && !goal.archivedAt && !isOpenAttn ? (
                      confirmDeleteId === entry.id ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                          <Pressable
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel="确认删除评论"
                            hitSlop={compact ? 8 : 4}
                            onPress={() => void removeComment(entry.id)}
                            style={{ paddingHorizontal: 6, paddingVertical: compact ? 4 : 2, borderRadius: 4, backgroundColor: palette.dangerSoft }}
                          >
                            <Text style={{ fontSize: compact ? 12 : 11, fontWeight: "600", color: colors.statusDanger }}>确认删除</Text>
                          </Pressable>
                          <Pressable
                            disabled={busy}
                            accessibilityRole="button"
                            accessibilityLabel="取消删除评论"
                            hitSlop={compact ? 8 : 4}
                            onPress={() => setConfirmDeleteId(null)}
                            style={{ paddingHorizontal: 4, paddingVertical: compact ? 4 : 2 }}
                          >
                            <Text style={{ fontSize: compact ? 12 : 11, color: colors.foregroundMuted }}>取消</Text>
                          </Pressable>
                        </View>
                      ) : (
                        <Pressable
                          disabled={busy}
                          accessibilityRole="button"
                          accessibilityLabel="删除评论"
                          hitSlop={compact ? 8 : 4}
                          onPress={() => setConfirmDeleteId(entry.id)}
                          style={{ paddingHorizontal: compact ? 6 : 4, paddingVertical: compact ? 4 : 2 }}
                        >
                          <Text style={{ fontSize: compact ? 12 : 11, color: colors.foregroundMuted }}>删除</Text>
                        </Pressable>
                      )
                    ) : null}
                  </View>
                </View>

                {quoted ? (
                  <View
                    style={{
                      paddingVertical: 4,
                      paddingHorizontal: 9,
                      borderLeftWidth: 2,
                      borderLeftColor: palette.borderStrong,
                      backgroundColor: palette.subtle,
                      borderTopRightRadius: 5,
                      borderBottomRightRadius: 5,
                    }}
                  >
                    <Text numberOfLines={1} style={{ fontSize: 12, color: palette.textMuted }}>
                      回复 @{quoted.author.label}：{stripMarkdownPreview(quoted.body)}
                    </Text>
                  </View>
                ) : null}

                <View style={{ width: "100%", minWidth: 0 }}>
                  <Markdown>{entry.body}</Markdown>
                </View>

                {isOpenAttn && attn && !goal.archivedAt ? (
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
                    {attn.kind === "review" ? (
                      <>
                        {onPatchGoal ? (
                          <ActionBtn
                            label="验收通过"
                            size="xs"
                            variant="success"
                            disabled={busy}
                            colors={colors}
                            palette={palette}
                            onPress={() => void onPatchGoal({ id: goal.id, status: "done" })}
                          />
                        ) : null}
                        <ActionBtn
                          label="打回并回复"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          colors={colors}
                          palette={palette}
                          onPress={() => {
                            setReplyingKey(entry.id);
                            setReplyMode("reject_review");
                            setReplyDraft("");
                          }}
                        />
                        {onResolveAttention ? (
                          <ActionBtn
                            label="忽略"
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            colors={colors}
                            palette={palette}
                            onPress={() => void onResolveAttention(goal.id, entry.id, "dismiss")}
                          />
                        ) : null}
                      </>
                    ) : attn.kind === "permission" ? (
                      <>
                        {entry.author.serverId && entry.author.agentId && onApprovePermission ? (
                          <ActionBtn
                            label="批准并继续"
                            size="xs"
                            variant="amber"
                            disabled={busy}
                            colors={colors}
                            palette={palette}
                            onPress={async () => {
                              await onApprovePermission(entry.author.serverId!, entry.author.agentId!, attn.requestId ?? undefined);
                              if (onResolveAttention) await onResolveAttention(goal.id, entry.id, "resolve", "已批准 ✓");
                            }}
                          />
                        ) : null}
                        <ActionBtn
                          label="拒绝并说明"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          colors={colors}
                          palette={palette}
                          onPress={() => {
                            setReplyingKey(entry.id);
                            setReplyMode("deny_permission");
                            setReplyDraft("");
                          }}
                        />
                        {onResolveAttention ? (
                          <ActionBtn
                            label="忽略"
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            colors={colors}
                            palette={palette}
                            onPress={() => void onResolveAttention(goal.id, entry.id, "dismiss")}
                          />
                        ) : null}
                      </>
                    ) : (
                      <>
                        <ActionBtn
                          label="回复并发送给 Agent"
                          size="xs"
                          variant="primary"
                          disabled={busy}
                          colors={colors}
                          palette={palette}
                          onPress={() => {
                            setReplyingKey(entry.id);
                            setReplyMode("question_send");
                            setReplyDraft("");
                          }}
                        />
                        <ActionBtn
                          label="仅留备注"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          colors={colors}
                          palette={palette}
                          onPress={() => {
                            setReplyingKey(entry.id);
                            setReplyMode("question_note");
                            setReplyDraft("");
                          }}
                        />
                        {onResolveAttention ? (
                          <ActionBtn
                            label="忽略"
                            size="xs"
                            variant="ghost"
                            disabled={busy}
                            colors={colors}
                            palette={palette}
                            onPress={() => void onResolveAttention(goal.id, entry.id, "dismiss")}
                          />
                        ) : null}
                      </>
                    )}
                  </View>
                ) : null}

                {isReplying ? renderInlineReplyBox({ key: entry.id, replyToCommentId: entry.id, resolveAttentionId: isOpenAttn ? entry.id : undefined }) : null}
              </View>
            );
          })}

          {openLiveCards.map((item) => {
            const tone = attentionTone(item.kind, colors, palette);
            const isReplying = replyingKey === item.key;
            const isFocused = Boolean(focusCommentId && focusCommentId === item.virtualId);
            return (
              <View
                key={item.key}
                style={{
                  paddingHorizontal: compact ? 12 : 14,
                  paddingVertical: compact ? 10 : 12,
                  borderRadius: 10,
                  backgroundColor: tone.bg,
                  borderWidth: isFocused ? 2 : 1.5,
                  borderColor: isFocused ? colors.accent : tone.border,
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0, flexWrap: "wrap" }}>
                    {item.author.kind === "agent" ? (
                      <ProviderBadge
                        provider={item.author.provider}
                        title={item.author.label}
                        hostId={item.author.serverId}
                        size={18}
                        showDot={false}
                        dimIdle={false}
                        colors={colors}
                        palette={palette}
                      />
                    ) : null}
                    <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                      {item.author.label}
                    </Text>
                    {item.serverId && item.agentId && onOpenSession ? (
                      <Pressable
                        onPress={() => onOpenSession(item.serverId!, item.agentId!)}
                        style={{ paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4, backgroundColor: palette.accentSoft }}
                      >
                        <Text style={{ fontSize: 11, fontWeight: "500", color: colors.accent }}>Agent ↗</Text>
                      </Pressable>
                    ) : null}
                    <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                      {formatShortRelativeTime(item.createdAt, nowMs)}
                    </Text>
                  </View>
                  <View style={{ paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: tone.border }}>
                    <Text style={{ fontSize: 11, fontWeight: "600", color: tone.color }}>● {tone.tag}</Text>
                  </View>
                </View>

                <View style={{ width: "100%", minWidth: 0 }}>
                  <Markdown>{item.snippet}</Markdown>
                </View>

                {!goal.archivedAt ? (
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                    {item.kind === "permission" && item.serverId && item.agentId && onApprovePermission ? (
                      <ActionBtn
                        label="批准并继续"
                        size="xs"
                        variant="amber"
                        disabled={busy}
                        colors={colors}
                        palette={palette}
                        onPress={() => void onApprovePermission(item.serverId!, item.agentId!, item.requestId ?? undefined)}
                      />
                    ) : item.kind === "review" ? (
                      <>
                        {onPatchGoal ? (
                          <ActionBtn
                            label="验收通过"
                            size="xs"
                            variant="success"
                            disabled={busy}
                            colors={colors}
                            palette={palette}
                            onPress={() => void onPatchGoal({ id: goal.id, status: "done" })}
                          />
                        ) : null}
                        <ActionBtn
                          label="打回并回复"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          colors={colors}
                          palette={palette}
                          onPress={() => {
                            setReplyingKey(item.key);
                            setReplyMode("reject_review");
                            setReplyDraft("");
                          }}
                        />
                      </>
                    ) : (
                      <>
                        {item.serverId && item.agentId && onResumeSession ? (
                          <ActionBtn
                            label={item.kind === "session_error" ? "重试恢复" : "发送续推指令"}
                            size="xs"
                            variant="primary"
                            disabled={busy}
                            colors={colors}
                            palette={palette}
                            onPress={() => void onResumeSession(goal.id, item.serverId!, item.agentId!)}
                          />
                        ) : onDispatchSession ? (
                          <ActionBtn
                            label="派新会话恢复"
                            size="xs"
                            variant="primary"
                            disabled={busy}
                            colors={colors}
                            palette={palette}
                            onPress={() => void onDispatchSession(goal.id)}
                          />
                        ) : null}
                        {onPatchGoal ? (
                          <>
                            <ActionBtn
                              label="送人审"
                              size="xs"
                              variant="outline"
                              disabled={busy}
                              colors={colors}
                              palette={palette}
                              onPress={() => void onPatchGoal({ id: goal.id, status: "in_review" })}
                            />
                            <ActionBtn
                              label="忽略本次提醒"
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              colors={colors}
                              palette={palette}
                              onPress={() =>
                                void onPatchGoal({
                                  id: goal.id,
                                  ...(item.taskId
                                    ? { dismissTaskId: item.taskId }
                                    : item.kind === "session_error" && item.serverId && item.agentId
                                      ? { clearPendingCheck: true, dismissErrorSessionKey: `${item.serverId}:${item.agentId}` }
                                      : { clearPendingCheck: true }),
                                })
                              }
                            />
                          </>
                        ) : null}
                      </>
                    )}
                  </View>
                ) : null}

                {isReplying ? renderInlineReplyBox({ key: item.key }) : null}
              </View>
            );
          })}
        </View>
      )}

      {onAddComment && !goal.archivedAt ? (
        <View
          style={{
            paddingHorizontal: compact ? 12 : 14,
            paddingTop: compact ? 10 : 11,
            paddingBottom: 9,
            borderRadius: 10,
            borderWidth: hairline(),
            borderColor: palette.borderStrong,
            backgroundColor: palette.surface,
            gap: 8,
          }}
        >
          <TextInput
            value={draft}
            onChangeText={setDraft}
            multiline
            accessibilityLabel="发表评论（Markdown）"
            placeholder="写下评论…"
            placeholderTextColor={palette.textMuted}
            style={[
              {
                minHeight: 50,
                fontSize: 13.5,
                lineHeight: 20,
                color: colors.foreground,
                backgroundColor: "transparent",
                textAlignVertical: "top",
              },
              borderlessInputStyle(),
            ]}
          />
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <Text style={{ fontSize: 11.5, color: palette.textMuted, flexShrink: 1 }}>
              {compact ? "仅备注 · 支持 Markdown" : "默认仅记录备注，不唤醒空闲 Agent · 支持标准 Markdown"}
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, marginLeft: "auto" }}>
              {goal.status === "in_review" ? (
                <>
                  <ActionBtn
                    label={compact ? "打回" : "评论并打回"}
                    size="xs"
                    variant="outline"
                    disabled={busy || submitting || !draft.trim()}
                    colors={colors}
                    palette={palette}
                    onPress={() => void submitComment("in_progress")}
                  />
                  <ActionBtn
                    label={compact ? "通过" : "评论并通过"}
                    size="xs"
                    variant="success"
                    disabled={busy || submitting || !draft.trim()}
                    colors={colors}
                    palette={palette}
                    onPress={() => void submitComment("done")}
                  />
                </>
              ) : null}
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={submitting ? "发送中" : "发表评论"}
                disabled={busy || submitting || !draft.trim()}
                onPress={() => void submitComment()}
                style={{
                  width: compact ? 36 : 26,
                  height: compact ? 36 : 26,
                  borderRadius: compact ? 18 : 13,
                  backgroundColor: draft.trim() ? colors.foreground : palette.active,
                  alignItems: "center",
                  justifyContent: "center",
                  opacity: draft.trim() ? 1 : 0.6,
                }}
              >
                <Icon name="ArrowUp" size={compact ? 16 : 13} color={draft.trim() ? colors.surface0 : colors.foregroundMuted} />
              </Pressable>
            </View>
          </View>
        </View>
      ) : null}
    </View>
  );
}
