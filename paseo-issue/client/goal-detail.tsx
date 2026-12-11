import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { copyText, Icon, Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type {
  CommentAttentionKind,
  Goal,
  GoalPatch,
  GoalStatus,
  GoalTimelineListOutput,
  HostInfo,
  LiveSession,
  RecoveryMode,
} from "../shared/contracts";
import { normalizeLabels } from "../shared/labels";
import { BACKGROUND_WORK_KIND_LABEL, NATIVE_HEARTBEAT_OUTCOME_LABEL } from "../shared/native-heartbeat.ts";
import { ISSUE_PRIORITIES } from "../shared/priority";
import {
  formatClock,
  getAncestors,
  getChildren,
  getDescendants,
  getDownstream,
  getEffectiveBoundSessions,
  wouldCreateDepCycle,
  type GoalHealth,
} from "../shared/health";
import { addDaysDeadline, deadlineTimezoneLabel, formatDeadlineAt, formatDeadlineInput, parseDeadlineInput } from "../shared/deadline";
import { ComputationTasks } from "./computation-tasks";
import { GoalTimeline } from "./goal-timeline";
import { KeyResults } from "./key-results";
import { filterBindableSessions, getGoalOpenAttentions, pickPrimarySessions, type LiveInboxItem } from "./linear-view-model";
import { ActionBtn, LiveDot, MONO_FONT, ProviderBadge, StatusRing, WorkingCapsule } from "./primitives";
import {
  dueDatePresets,
  formatShortRelativeTime,
  hairline,
  labelDotColor,
  RECOVERY_MODE_META,
  sessionVisual,
  STATUS_META,
  STATUS_ORDER,
  type Colors,
  type GoalPalette,
} from "./theme";
import { borderlessInputStyle } from "./web";
import { findBindableSubIssues } from "./sub-issue-binding";

export interface GoalDetailProps {
  goal: Goal;
  allGoals: readonly Goal[];
  radar?: ReadonlyMap<string, GoalHealth>;
  liveSessions: Readonly<Record<string, LiveSession>>;
  hosts: readonly HostInfo[];
  selfHostId?: string;
  nowMs: number;
  busy?: boolean;
  compact?: boolean;
  width?: number;
  showProps?: boolean;
  embeddedInInbox?: boolean;
  focusCommentId?: string | null;
  backLabel?: string;
  prevNext?: { index: number; total: number; onPrev?: () => void; onNext?: () => void };
  colors: Colors;
  palette: GoalPalette;
  onCloseMobile?: () => void;
  onBack?: () => void;
  onToggleProps?: () => void;
  onSelectGoal: (id: string) => void;
  onFocusSubtree?: (id: string | null) => void;
  onPatchGoal: (patch: GoalPatch) => Promise<unknown>;
  onArchiveGoal: (id: string, archived: boolean) => Promise<unknown>;
  onRemoveGoal: (id: string, cascade: boolean) => Promise<unknown>;
  onAddSubGoal: (parentId: string, title: string) => Promise<unknown>;
  onBindSession: (input: {
    goalId: string;
    serverId: string;
    hostLabel: string;
    agentId: string;
    workspaceId?: string | null;
    workspaceName?: string | null;
    title?: string;
    provider?: string;
  }) => Promise<unknown>;
  onUnbindSession: (goalId: string, agentId: string, serverId?: string) => Promise<unknown>;
  onApprovePermission: (serverId: string, agentId: string, requestId?: string) => Promise<unknown>;
  onResumeSession: (goalId: string, serverId: string, agentId: string, prompt?: string) => Promise<unknown>;
  onDispatchSession: (goalId: string, serverId?: string, provider?: string) => Promise<unknown>;
  onRefreshSessions?: () => Promise<unknown> | void;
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
  onDeleteComment?: (goalId: string, entryId: string) => Promise<unknown>;
  onOpenSession?: (serverId: string, agentId: string) => void;
}

export function GoalDetail({
  goal,
  allGoals,
  radar,
  liveSessions,
  hosts,
  selfHostId = "local",
  nowMs,
  busy = false,
  compact = false,
  width,
  showProps = true,
  embeddedInInbox = false,
  focusCommentId = null,
  backLabel = "Issues",
  prevNext,
  colors,
  palette,
  onCloseMobile,
  onBack,
  onToggleProps,
  onSelectGoal,
  onPatchGoal,
  onArchiveGoal,
  onRemoveGoal,
  onAddSubGoal,
  onBindSession,
  onUnbindSession,
  onApprovePermission,
  onResumeSession,
  onDispatchSession,
  onRefreshSessions,
  onLoadTimeline,
  onAddComment,
  onResolveAttention,
  onDeleteComment,
  onOpenSession,
}: GoalDetailProps) {
  const toast = useToast();
  const info = radar?.get(goal.id);
  const ancestors = useMemo(() => getAncestors(allGoals, goal.id), [allGoals, goal.id]);
  const parentGoal = ancestors.length > 0 ? ancestors[ancestors.length - 1] : null;
  const parentChildren = useMemo(
    () => (parentGoal ? getChildren(allGoals, parentGoal.id, false) : []),
    [allGoals, parentGoal],
  );
  const parentDone = parentChildren.filter((c) => c.status === "done").length;

  const children = useMemo(() => getChildren(allGoals, goal.id, Boolean(goal.archivedAt)), [allGoals, goal.id, goal.archivedAt]);
  const childDone = children.filter((c) => c.status === "done").length;
  const allDescCount = useMemo(() => getDescendants(allGoals, goal.id, true).length, [allGoals, goal.id]);
  const downstream = useMemo(() => getDownstream(allGoals, goal.id, false), [allGoals, goal.id]);

  const openAttentions = useMemo(
    () => getGoalOpenAttentions(goal, liveSessions, radar),
    [goal, liveSessions, radar],
  );
  const liveAttentions = useMemo(
    () => openAttentions.filter((item): item is LiveInboxItem => item.source === "live"),
    [openAttentions],
  );
  const resolvedSessions = useMemo(
    () => pickPrimarySessions(goal, liveSessions),
    [goal, liveSessions],
  );

  const mainScrollRef = useRef<{ scrollTo?: (opts: { y: number; animated?: boolean }) => void } | null>(null);
  const [activityY, setActivityY] = useState(0);

  // Inline editable title & click-to-edit Markdown description
  const [titleDraft, setTitleDraft] = useState(goal.title);
  const [descDraft, setDescDraft] = useState(goal.description);
  const [titleDirty, setTitleDirty] = useState(false);
  const [descDirty, setDescDirty] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [editingDesc, setEditingDesc] = useState(false);
  const [localPropsOpen, setLocalPropsOpen] = useState(false);

  // Inline pickers & menus
  type PanelKind = "none" | "more" | "status" | "priority" | "due" | "labels" | "dispatch" | "session" | "parent" | "dep" | "recovery" | "delete";
  const [activePanel, setActivePanel] = useState<PanelKind>("none");
  const [customDue, setCustomDue] = useState(formatDeadlineInput(goal.dueAt));
  const [sessionSearch, setSessionSearch] = useState("");
  const [labelDraft, setLabelDraft] = useState("");
  const [addingSub, setAddingSub] = useState(false);
  const [subTitle, setSubTitle] = useState("");
  const [bindingSub, setBindingSub] = useState(false);
  const [subSearch, setSubSearch] = useState("");
  const [subBindingBusy, setSubBindingBusy] = useState(false);
  const [subBindingError, setSubBindingError] = useState<string | null>(null);
  const [moreExpanded, setMoreExpanded] = useState(false);

  useEffect(() => {
    setTitleDraft(goal.title);
    setDescDraft(goal.description);
    setTitleDirty(false);
    setDescDirty(false);
    setEditingTitle(false);
    setEditingDesc(false);
    setCustomDue(formatDeadlineInput(goal.dueAt));
    setActivePanel("none");
    setSessionSearch("");
    setLabelDraft("");
    setAddingSub(false);
    setSubTitle("");
    setBindingSub(false);
    setSubSearch("");
    setSubBindingError(null);
    setLocalPropsOpen(false);
    setMoreExpanded(goal.keyResults.length > 0 || goal.dependencies.length > 0);
  }, [goal.id]);

  useEffect(() => {
    if (!titleDirty) setTitleDraft(goal.title);
  }, [goal.title, titleDirty]);

  useEffect(() => {
    if (!descDirty) setDescDraft(goal.description);
    else if (descDraft === goal.description) setDescDirty(false);
  }, [goal.description, descDirty, descDraft]);

  const togglePanel = (p: PanelKind) => {
    if (p === "due" && activePanel !== "due") setCustomDue(formatDeadlineInput(goal.dueAt));
    if (p === "dispatch" && activePanel !== "dispatch") void onRefreshSessions?.();
    setActivePanel((prev) => (prev === p ? "none" : p));
  };

  const copyGoalPath = async () => {
    const path = [...ancestors, goal].map((item) => item.title).join(" / ");
    try {
      await copyText(path);
      toast.show("目标路径已复制", { variant: "success" });
    } catch (err) {
      toast.error(`复制目标路径失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const copyIdentifier = async () => {
    if (!goal.identifier) return;
    try {
      await copyText(goal.identifier);
      toast.show(`已复制编号 ${goal.identifier}`, { variant: "success" });
    } catch (err) {
      toast.error(`复制编号失败：${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const allKnownLabels = useMemo(() => {
    const seen = new Map<string, string>();
    for (const g of allGoals) {
      for (const label of g.labels ?? []) {
        const key = label.toLowerCase();
        if (!seen.has(key)) seen.set(key, label);
      }
    }
    return [...seen.values()].sort((a, b) => a.localeCompare(b));
  }, [allGoals]);

  const toggleLabel = async (label: string) => {
    const current = goal.labels ?? [];
    const targetKey = label.trim().toLowerCase();
    const exists = current.some((item) => item.toLowerCase() === targetKey);
    const next = exists
      ? current.filter((item) => item.toLowerCase() !== targetKey)
      : normalizeLabels([...current, label]);
    await onPatchGoal({ id: goal.id, labels: next });
  };

  const submitNewLabel = async () => {
    const raw = labelDraft.trim().replace(/^#+/, "");
    if (!raw) return;
    const next = normalizeLabels([...(goal.labels ?? []), raw]);
    const result = await onPatchGoal({ id: goal.id, labels: next });
    if (result !== false) setLabelDraft("");
  };

  const commitTitle = async () => {
    const next = titleDraft.trim();
    if (!next) {
      setTitleDraft(goal.title);
      setTitleDirty(false);
      setEditingTitle(false);
      return;
    }
    setTitleDirty(false);
    setEditingTitle(false);
    if (next !== goal.title) {
      await onPatchGoal({ id: goal.id, title: next });
    }
  };

  const commitDesc = async () => {
    const next = descDraft;
    if (next !== goal.description) {
      const res = await onPatchGoal({ id: goal.id, description: next });
      if (res !== false) {
        setDescDirty(false);
        setEditingDesc(false);
      }
    } else {
      setDescDirty(false);
      setEditingDesc(false);
    }
  };

  const eligibleParents = useMemo(() => {
    const descIds = new Set(getDescendants(allGoals, goal.id, true).map((d) => d.id));
    const list: Array<{ g: Goal; d: number }> = [];
    const walk = (pid: string | null, d: number) => {
      for (const item of allGoals.filter((x) => !x.archivedAt && x.parentId === pid)) {
        if (item.id === goal.id || descIds.has(item.id)) continue;
        list.push({ g: item, d });
        walk(item.id, d + 1);
      }
    };
    walk(null, 0);
    return list;
  }, [allGoals, goal.id]);

  const eligibleDeps = useMemo(
    () => allGoals.filter((x) => !x.archivedAt && x.id !== goal.id && !goal.dependencies.includes(x.id) && !wouldCreateDepCycle(allGoals, goal.id, x.id)),
    [allGoals, goal.id, goal.dependencies],
  );

  const bindableSubIssues = useMemo(
    () => findBindableSubIssues(allGoals, goal, subSearch),
    [allGoals, goal, subSearch],
  );

  const bindSubIssue = async (candidate: Goal) => {
    if (busy || subBindingBusy) return;
    setSubBindingBusy(true);
    setSubBindingError(null);
    try {
      const result = await onPatchGoal({ id: candidate.id, parentId: goal.id });
      if (result === false) {
        setSubBindingError("绑定失败，请重试");
        return;
      }
      setBindingSub(false);
      setSubSearch("");
    } catch (err) {
      setSubBindingError(err instanceof Error ? err.message : "绑定失败，请重试");
    } finally {
      setSubBindingBusy(false);
    }
  };

  const availableSessions = useMemo(
    () => filterBindableSessions(liveSessions, getEffectiveBoundSessions(goal, liveSessions), sessionSearch),
    [liveSessions, goal, sessionSearch],
  );

  const onlineHosts = useMemo(() => hosts.filter((h) => h.self || h.status === "online"), [hosts]);
  const presets = useMemo(() => dueDatePresets(nowMs, goal.dueAt), [nowMs, goal.dueAt]);

  const submitSub = async () => {
    const t = subTitle.trim();
    if (!t) return;
    setSubTitle("");
    setAddingSub(false);
    await onAddSubGoal(goal.id, t);
  };

  const firstAttn = openAttentions[0] ?? null;
  const anchorColor =
    firstAttn?.kind === "session_error"
      ? colors.statusDanger
      : firstAttn?.kind === "permission" || firstAttn?.kind === "session_stopped"
        ? colors.statusWarning
        : firstAttn?.kind === "review"
          ? colors.statusSuccess
          : colors.accent;
  const anchorVerb =
    firstAttn?.kind === "permission"
      ? "待你审批"
      : firstAttn?.kind === "session_error"
        ? "运行报错待处理"
        : firstAttn?.kind === "review"
          ? "待你验收"
          : firstAttn?.kind === "session_stopped"
            ? "待你确认"
            : "待你回复";

  const backHandler = onBack ?? onCloseMobile;
  const effectiveShowProps = onToggleProps ? showProps : compact ? localPropsOpen : showProps;
  const togglePropsVisibility = onToggleProps ?? (compact ? () => setLocalPropsOpen((v) => !v) : undefined);
  const isCompactQuickPanel =
    activePanel === "status" ||
    activePanel === "priority" ||
    activePanel === "due" ||
    activePanel === "dispatch";
  const showCompactPropsCard = compact && effectiveShowProps;
  const showCompactQuickPicker = compact && !effectiveShowProps && isCompactQuickPanel;
  const handleToggleMobileProps = () => {
    if (showCompactPropsCard) {
      togglePropsVisibility?.();
      setActivePanel("none");
      return;
    }
    setActivePanel("none");
    togglePropsVisibility?.();
  };

  const priority = ISSUE_PRIORITIES.find((item) => item.value === goal.priority) ?? ISSUE_PRIORITIES[0];

  const renderStatusPicker = () => (
    <View style={{ padding: 6, borderRadius: 8, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 3 }}>
      {STATUS_ORDER.map((st) => {
        const selected = goal.status === st;
        return (
          <Pressable
            key={st}
            disabled={busy}
            onPress={async () => {
              await onPatchGoal({ id: goal.id, status: st });
              setActivePanel("none");
            }}
            style={{
              minHeight: compact ? 36 : 28,
              paddingHorizontal: 8,
              borderRadius: 5,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              backgroundColor: selected ? palette.active : "transparent",
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <StatusRing status={st} size={14} colors={colors} />
              <Text style={{ fontSize: 12.5, fontWeight: selected ? "600" : "400", color: colors.foreground }}>
                {STATUS_META[st].label}
              </Text>
            </View>
            {selected ? <Text style={{ fontSize: 12, color: colors.accent }}>✓</Text> : null}
          </Pressable>
        );
      })}
    </View>
  );

  const renderPriorityPicker = () => (
    <View style={{ padding: 6, borderRadius: 8, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 3 }}>
      {ISSUE_PRIORITIES.map((item) => (
        <Pressable
          key={item.value}
          accessibilityRole="button"
          accessibilityLabel={`优先级：${item.label}`}
          accessibilityState={{ selected: goal.priority === item.value }}
          disabled={busy || Boolean(goal.archivedAt)}
          onPress={async () => {
            try {
              const result = await onPatchGoal({ id: goal.id, priority: item.value });
              if (result !== false) setActivePanel("none");
            } catch (err) {
              toast.error(err instanceof Error ? err.message : "设置优先级失败");
            }
          }}
          style={{ minHeight: compact ? 36 : 30, paddingHorizontal: 8, borderRadius: 5, flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: goal.priority === item.value ? palette.active : "transparent" }}
        >
          <Icon icon={item.icon} size={14} color={colors.foregroundMuted} />
          <Text style={{ flex: 1, fontSize: 12.5, color: colors.foreground }}>{item.label}</Text>
          {goal.priority === item.value ? <Icon name="Check" size={12} color={colors.accent} /> : null}
        </Pressable>
      ))}
    </View>
  );

  const renderDuePicker = () => (
    <View style={{ padding: 10, borderRadius: 8, backgroundColor: palette.elevated, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 8 }}>
      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>
        截止时间（{deadlineTimezoneLabel()}）
      </Text>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
        {presets.map((p) => (
          <ActionBtn
            key={p.label}
            label={p.label}
            size="xs"
            disabled={busy}
            variant={goal.dueAt === p.value ? "primary" : "default"}
            colors={colors}
            palette={palette}
            onPress={async () => {
              if (await onPatchGoal({ id: goal.id, dueAt: p.value }) !== false) {
                setCustomDue(formatDeadlineInput(p.value));
                setActivePanel("none");
              }
            }}
          />
        ))}
        {goal.dueAt ? (
          <ActionBtn
            label="清除"
            size="xs"
            variant="ghost"
            disabled={busy}
            colors={colors}
            palette={palette}
            onPress={async () => {
              if (await onPatchGoal({ id: goal.id, dueAt: null }) !== false) {
                setCustomDue("");
                setActivePanel("none");
              }
            }}
          />
        ) : null}
      </View>
      <View style={{ flexDirection: "row", gap: 6 }}>
        <TextInput
          value={customDue}
          onChangeText={setCustomDue}
          placeholder="YYYY-MM-DD HH:mm"
          accessibilityLabel="目标截止时间"
          placeholderTextColor={colors.foregroundMuted}
          style={{
            flex: 1,
            fontSize: 11.5,
            fontFamily: MONO_FONT,
            color: colors.foreground,
            backgroundColor: palette.subtle,
            borderWidth: hairline(),
            borderColor: palette.borderStrong,
            borderRadius: 6,
            paddingVertical: compact ? 7 : 4,
            paddingHorizontal: 7,
          }}
        />
        <ActionBtn
          label="应用"
          size="xs"
          variant="primary"
          disabled={busy}
          colors={colors}
          palette={palette}
          onPress={async () => {
            try {
              const dueAt = customDue === formatDeadlineInput(goal.dueAt) ? goal.dueAt : parseDeadlineInput(customDue);
              if (await onPatchGoal({ id: goal.id, dueAt }) !== false) setActivePanel("none");
            } catch (error) {
              toast.error(error instanceof Error ? error.message : String(error));
            }
          }}
        />
      </View>
    </View>
  );

  const renderDispatchPicker = () => (
    <View style={{ padding: 9, borderRadius: 8, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 6 }}>
      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>派发新会话</Text>
      {onlineHosts.length > 0 ? onlineHosts.map((h) => (
        <Pressable
          key={h.serverId}
          disabled={busy}
          onPress={async () => {
            setActivePanel("none");
            await onDispatchSession(goal.id, h.serverId);
          }}
          style={{
            minHeight: compact ? 34 : 28,
            paddingHorizontal: 8,
            borderRadius: 5,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            backgroundColor: palette.canvas,
          }}
        >
          <Text style={{ fontSize: 12, color: colors.foreground }}>@{h.label}{h.self ? "（本机）" : ""}</Text>
          <Text style={{ fontSize: 11, color: colors.accent }}>新开</Text>
        </Pressable>
      )) : (
        <ActionBtn
          label="立即派发新会话"
          size="xs"
          variant="primary"
          disabled={busy}
          colors={colors}
          palette={palette}
          onPress={async () => {
            setActivePanel("none");
            await onDispatchSession(goal.id);
          }}
        />
      )}

      <View style={{ height: hairline(), backgroundColor: palette.border, marginVertical: 2 }} />
      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>绑定已有会话</Text>
      <TextInput
        value={sessionSearch}
        onChangeText={setSessionSearch}
        placeholder="搜索标题、分支、主机或最新消息…"
        placeholderTextColor={palette.textMuted}
        style={[
          {
            height: compact ? 34 : 28,
            fontSize: 12,
            color: colors.foreground,
            backgroundColor: palette.subtle,
            borderWidth: hairline(),
            borderColor: palette.borderStrong,
            borderRadius: 5,
            paddingHorizontal: 8,
          },
          borderlessInputStyle(),
        ]}
      />
      {availableSessions.length === 0 ? (
        <Text style={{ fontSize: 11.5, color: colors.foregroundMuted, paddingVertical: 2 }}>暂无可绑定的会话</Text>
      ) : availableSessions.slice(0, 8).map((s) => {
        const vis = sessionVisual(s, colors);
        return (
          <Pressable
            key={s.key}
            disabled={busy}
            accessibilityRole="button"
            accessibilityLabel={`绑定会话 ${s.title}`}
            onPress={async () => {
              await onBindSession({
                goalId: goal.id,
                serverId: s.serverId,
                hostLabel: s.hostLabel,
                agentId: s.agentId,
                workspaceId: s.workspaceId,
                workspaceName: s.workspaceName,
                title: s.title,
                provider: s.provider,
              });
              setActivePanel("none");
            }}
            style={({ pressed }) => ({
              paddingVertical: compact ? 8 : 6,
              paddingHorizontal: 7,
              borderRadius: 6,
              backgroundColor: pressed ? palette.hover : "transparent",
              gap: 3,
            })}
          >
            {/* Row 1: Session Title (primary) + Bind CTA */}
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <Text
                numberOfLines={1}
                style={{ flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: "500", color: colors.foreground }}
              >
                {s.title}
              </Text>
              <Text style={{ fontSize: 11, fontWeight: "500", color: colors.accent, flexShrink: 0 }}>绑定</Text>
            </View>

            {/* Row 2: Branch -> Host -> Status */}
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              {s.branch ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3, maxWidth: "60%" }}>
                  <Icon name="GitBranch" size={10.5} color={colors.foregroundMuted} />
                  <Text
                    numberOfLines={1}
                    style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted, flexShrink: 1 }}
                  >
                    {s.branch}
                  </Text>
                </View>
              ) : null}
              <Text numberOfLines={1} style={{ fontSize: 11, color: colors.foregroundMuted }}>
                @{s.hostLabel}
              </Text>
              <Text numberOfLines={1} style={{ fontSize: 10.5, color: vis.color }}>
                · {vis.label}
              </Text>
            </View>

            {/* Row 3: Latest User Message */}
            {s.lastUserMessage ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <Icon name="MessageSquare" size={10} color={palette.textMuted} />
                <Text
                  numberOfLines={1}
                  style={{ flex: 1, minWidth: 0, fontSize: 11, color: palette.textMuted }}
                >
                  {s.lastUserMessage}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
  );

  const renderSidebar = () => (
    <View style={{ gap: 16 }}>
      {/* Properties */}
      <View style={{ gap: 4 }}>
        <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, marginBottom: 4 }}>属性</Text>
        <Pressable
          disabled={busy || Boolean(goal.archivedAt)}
          onPress={() => togglePanel("status")}
          style={({ pressed }) => ({
            minHeight: compact ? 38 : 30,
            paddingHorizontal: compact ? 8 : 8,
            marginHorizontal: compact ? 0 : -8,
            borderRadius: 6,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            backgroundColor: activePanel === "status" ? palette.elevated : pressed ? palette.hover : "transparent",
          })}
        >
          <Text style={{ width: 52, fontSize: 12, color: colors.foregroundMuted }}>状态</Text>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 7 }}>
            <StatusRing status={goal.status} size={14} colors={colors} />
            <Text style={{ fontSize: 13, color: colors.foreground }}>{STATUS_META[goal.status].label}</Text>
          </View>
        </Pressable>

        {activePanel === "status" ? renderStatusPicker() : null}

        <Pressable
          accessibilityRole="button"
          accessibilityLabel="设置优先级"
          disabled={busy || Boolean(goal.archivedAt)}
          onPress={() => togglePanel("priority")}
          style={({ pressed }) => ({
            minHeight: compact ? 38 : 30,
            paddingHorizontal: compact ? 8 : 8,
            marginHorizontal: compact ? 0 : -8,
            borderRadius: 6,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            backgroundColor: activePanel === "priority" ? palette.elevated : pressed ? palette.hover : "transparent",
          })}
        >
          <Text style={{ width: 52, fontSize: 12, color: colors.foregroundMuted }}>优先级</Text>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 7 }}>
            <Icon icon={priority.icon} size={14} color={colors.foregroundMuted} />
            <Text style={{ fontSize: 13, color: colors.foreground }}>{priority.label}</Text>
          </View>
        </Pressable>
        {activePanel === "priority" ? renderPriorityPicker() : null}

        <Pressable
          disabled={busy || Boolean(goal.archivedAt)}
          onPress={() => togglePanel("due")}
          style={({ pressed }) => ({
            minHeight: compact ? 38 : 30,
            paddingHorizontal: compact ? 8 : 8,
            marginHorizontal: compact ? 0 : -8,
            borderRadius: 6,
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            backgroundColor: activePanel === "due" ? palette.elevated : pressed ? palette.hover : "transparent",
          })}
        >
          <Text style={{ width: 52, fontSize: 12, color: colors.foregroundMuted }}>截止</Text>
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 7 }}>
            <Icon name="Calendar" size={13} color={info?.overdue ? colors.statusDanger : colors.foregroundMuted} />
            <Text
              numberOfLines={1}
              style={{
                flexShrink: 1,
                fontSize: 13,
                fontWeight: info?.overdue ? "600" : "400",
                color: info?.overdue ? colors.statusDanger : goal.dueAt ? colors.foreground : colors.foregroundMuted,
              }}
            >
              {goal.dueAt ? (info?.dueLabel || formatDeadlineAt(goal.dueAt)) : "设置截止时间"}
            </Text>
          </View>
        </Pressable>

        {activePanel === "due" ? renderDuePicker() : null}
      </View>

      <View style={{ height: hairline(), backgroundColor: palette.border }} />

      {/* Labels */}
      <View style={{ gap: 6 }}>
        <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, marginBottom: 2 }}>标签</Text>
        {(goal.labels ?? []).length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {(goal.labels ?? []).map((label) => (
              <Pressable
                key={label}
                accessibilityRole="button"
                accessibilityLabel={`移除标签 ${label}`}
                disabled={busy || Boolean(goal.archivedAt)}
                onPress={() => void toggleLabel(label)}
                style={{
                  minHeight: compact ? 28 : 22,
                  paddingHorizontal: compact ? 10 : 8,
                  borderRadius: 999,
                  backgroundColor: palette.surface,
                  borderWidth: hairline(),
                  borderColor: palette.border,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <LiveDot color={labelDotColor(label, colors)} size={6} />
                <Text style={{ fontSize: compact ? 12 : 11.5, color: colors.foreground }}>{label}</Text>
                {!goal.archivedAt ? <Text style={{ fontSize: compact ? 12 : 11, color: colors.foregroundMuted }}>×</Text> : null}
              </Pressable>
            ))}
          </View>
        ) : null}

        {!goal.archivedAt ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="管理标签"
            disabled={busy}
            onPress={() => togglePanel("labels")}
            style={({ pressed }) => ({
              minHeight: compact ? 38 : 30,
              paddingHorizontal: compact ? 8 : 8,
              marginHorizontal: compact ? 0 : -8,
              borderRadius: 6,
              flexDirection: "row",
              alignItems: "center",
              gap: 8,
              backgroundColor: activePanel === "labels" ? palette.elevated : pressed ? palette.hover : "transparent",
            })}
          >
            <Icon name="Tag" size={13} color={colors.foregroundMuted} />
            <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>添加标签</Text>
          </Pressable>
        ) : null}

        {activePanel === "labels" && !goal.archivedAt ? (
          <View style={{ padding: 9, borderRadius: 8, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 6 }}>
            <View style={{ flexDirection: "row", gap: 5 }}>
              <TextInput
                value={labelDraft}
                onChangeText={setLabelDraft}
                onSubmitEditing={() => void submitNewLabel()}
                accessibilityLabel="新标签名称"
                placeholder="输入新标签回车添加…"
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  flex: 1,
                  height: compact ? 34 : 28,
                  fontSize: 12,
                  color: colors.foreground,
                  backgroundColor: palette.subtle,
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 5,
                  paddingHorizontal: 8,
                }}
              />
              <ActionBtn label="添加" size="xs" variant="primary" disabled={busy || !labelDraft.trim()} colors={colors} palette={palette} onPress={() => void submitNewLabel()} />
            </View>
            {allKnownLabels.map((label) => {
              const on = (goal.labels ?? []).some((item) => item.toLowerCase() === label.toLowerCase());
              return (
                <Pressable
                  key={label}
                  accessibilityRole="button"
                  accessibilityState={{ selected: on }}
                  disabled={busy}
                  onPress={() => void toggleLabel(label)}
                  style={{
                    minHeight: compact ? 34 : 27,
                    paddingHorizontal: 8,
                    borderRadius: 5,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    backgroundColor: on ? palette.active : "transparent",
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <LiveDot color={labelDotColor(label, colors)} size={6} />
                    <Text style={{ fontSize: 12.5, fontWeight: on ? "600" : "400", color: colors.foreground }}>{label}</Text>
                  </View>
                  {on ? <Text style={{ fontSize: 12, color: colors.accent }}>✓</Text> : null}
                </Pressable>
              );
            })}
          </View>
        ) : null}
      </View>

      <View style={{ height: hairline(), backgroundColor: palette.border }} />

      {/* Sessions */}
      <View style={{ gap: 6 }}>
        <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, marginBottom: 2 }}>
          会话{resolvedSessions.length > 0 ? ` · ${resolvedSessions.length} 已绑定` : ""}
        </Text>
        {resolvedSessions.map((item) => {
          const s = item.bound;
          const live = item.live;
          const isRunning = item.status === "running";
          const turnMs = isRunning && live?.turnStartedAt && !Number.isNaN(Date.parse(live.turnStartedAt))
            ? Math.max(0, nowMs - Date.parse(live.turnStartedAt))
            : null;
          const subTime = turnMs !== null
            ? formatClock(turnMs)
            : live?.lastActivityAt
              ? formatShortRelativeTime(live.lastActivityAt, nowMs)
              : null;
          const subMeta = [
            live?.branch || item.workspaceName || null,
            `@${item.hostLabel}`,
            subTime,
          ].filter(Boolean).join(" · ");

          return (
            <View key={`${s.serverId}:${s.agentId}`} style={{ paddingVertical: 6, paddingHorizontal: compact ? 0 : 8, marginHorizontal: compact ? 0 : -8, borderRadius: 7, gap: 3 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
                  <ProviderBadge
                    provider={item.provider}
                    title={item.title}
                    hostId={s.serverId}
                    status={item.status}
                    size={20}
                    showDot
                    dimIdle
                    colors={colors}
                    palette={palette}
                  />
                  <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground, flexShrink: 1 }}>
                    {item.title}
                  </Text>
                  {resolvedSessions.length > 1 || s.role === "subagent" ? (
                    <View style={{ paddingHorizontal: 5, paddingVertical: 1, borderRadius: 4, backgroundColor: palette.elevated }}>
                      <Text style={{ fontSize: 10, fontWeight: "600", color: colors.foregroundMuted }}>
                        {s.role === "subagent" ? "子" : s.role === "helper" ? "协助" : s.role === "handoff" ? "交接" : "主"}
                      </Text>
                    </View>
                  ) : null}
                </View>

                <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
                  <WorkingCapsule
                    goal={{ ...goal, sessions: [s] }}
                    liveSessions={liveSessions}
                    compact
                    includeLiveSubagents={false}
                    colors={colors}
                    palette={palette}
                    onPress={onOpenSession ? () => onOpenSession(s.serverId, s.agentId) : undefined}
                  />
                  {!goal.archivedAt ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`解绑会话 ${item.title}`}
                      hitSlop={compact ? 8 : 4}
                      onPress={() => void onUnbindSession(goal.id, s.agentId, s.serverId)}
                      style={{ width: compact ? 28 : 18, height: compact ? 28 : 18, alignItems: "center", justifyContent: "center" }}
                    >
                      <Text style={{ fontSize: compact ? 15 : 12, color: colors.foregroundMuted }}>×</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>

              <Text numberOfLines={1} style={{ paddingLeft: 27, fontSize: 11, color: colors.foregroundMuted }}>
                {subMeta}
              </Text>
              {live?.nativeHeartbeats?.map((heartbeat) => (
                <Text key={heartbeat.id} numberOfLines={2} style={{ paddingLeft: 27, fontSize: 11, color: colors.foregroundMuted }}>
                  {`原生心跳 · ${heartbeat.name || heartbeat.id} · ${NATIVE_HEARTBEAT_OUTCOME_LABEL[heartbeat.lastOutcome]}${heartbeat.lastWakeAt ? ` · 最近唤醒 ${formatShortRelativeTime(heartbeat.lastWakeAt, nowMs)}` : ""}`}
                </Text>
              ))}
              {live?.backgroundWork?.map((bg) => (
                <Text key={bg.id} numberOfLines={2} style={{ paddingLeft: 27, fontSize: 11, color: colors.foregroundMuted }}>
                  {`${BACKGROUND_WORK_KIND_LABEL[bg.kind] ?? `后台任务 (${bg.kind})`} · ${bg.description || bg.command || bg.id}`}
                </Text>
              ))}
              {item.summary ? (
                <Text numberOfLines={1} style={{ paddingLeft: 27, fontSize: 11, color: colors.foreground }}>
                  {item.summary}
                </Text>
              ) : null}
            </View>
          );
        })}

        {!goal.archivedAt ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="绑定或派发会话"
              disabled={busy}
              onPress={() => {
                if (activePanel === "dispatch" || activePanel === "session") {
                  setActivePanel("none");
                } else {
                  togglePanel("dispatch");
                }
              }}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: compact ? 38 : 30,
                paddingHorizontal: compact ? 8 : 8,
                marginHorizontal: compact ? 0 : -8,
                borderRadius: 6,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                backgroundColor: activePanel === "dispatch" || activePanel === "session" ? palette.elevated : pressed ? palette.hover : "transparent",
              })}
            >
              <Icon name="Terminal" size={13} color={colors.foregroundMuted} />
              <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
                {resolvedSessions.length > 0 ? "派发新会话 / 绑定" : "绑定 / 派发会话"}
              </Text>
            </Pressable>
          </View>
        ) : null}

        {activePanel === "dispatch" && !goal.archivedAt ? renderDispatchPicker() : null}
      </View>

      {/* Background Job (shown only when registered) */}
      {goal.tasks.length > 0 ? (
        <>
          <View style={{ height: hairline(), backgroundColor: palette.border }} />
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted }}>后台任务</Text>
            <ComputationTasks
              goal={goal}
              liveSessions={liveSessions}
              nowMs={nowMs}
              busy={busy}
              colors={colors}
              palette={palette}
              onSetAutoNudge={(enabled) => void onPatchGoal({ id: goal.id, taskAutoNudge: enabled })}
              onRemove={(id) => void onPatchGoal({ id: goal.id, removeTaskId: id })}
              onFollowup={(sid, aid, prompt) => void onResumeSession(goal.id, sid, aid, prompt)}
            />
          </View>
        </>
      ) : null}

      <View style={{ height: hairline(), backgroundColor: palette.border }} />

      {/* More collapsible: KRs, Dependencies, Hierarchy, Recovery */}
      <View style={{ gap: 8 }}>
        <Pressable
          onPress={() => setMoreExpanded((v) => !v)}
          style={{ minHeight: compact ? 32 : undefined, flexDirection: "row", alignItems: "center", gap: 5 }}
        >
          <Icon name={moreExpanded ? "ChevronDown" : "ChevronRight"} size={12} color={colors.foregroundMuted} />
          <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted }}>更多 · 验收项与策略</Text>
        </Pressable>

        {moreExpanded ? (
          <View style={{ gap: 12, paddingTop: 2 }}>
            <KeyResults goal={goal} busy={busy} nowMs={nowMs} colors={colors} palette={palette} onPatchGoal={onPatchGoal} />

            {/* Dependencies */}
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted }}>前置依赖</Text>
                {!goal.archivedAt ? (
                  <ActionBtn label="+ 添加" size="xs" colors={colors} palette={palette} onPress={() => togglePanel("dep")} />
                ) : null}
              </View>
              {goal.dependencies.length > 0 || downstream.length > 0 ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                  {goal.dependencies.map((depId) => {
                    const dep = allGoals.find((x) => x.id === depId);
                    if (!dep) return null;
                    return (
                      <Pressable
                        key={dep.id}
                        onPress={() => onSelectGoal(dep.id)}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          paddingVertical: 3,
                          paddingHorizontal: 7,
                          borderRadius: 6,
                          backgroundColor: palette.surface,
                          borderWidth: hairline(),
                          borderColor: palette.border,
                        }}
                      >
                        <StatusRing status={dep.status} size={11} colors={colors} />
                        <Text numberOfLines={1} style={{ fontSize: 11, color: colors.foreground, maxWidth: 110 }}>
                          {dep.title}
                        </Text>
                        {!goal.archivedAt ? (
                          <Pressable
                            hitSlop={4}
                            onPress={(e) => {
                              e.stopPropagation?.();
                              void onPatchGoal({ id: goal.id, dependencies: goal.dependencies.filter((x) => x !== dep.id) });
                            }}
                          >
                            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>×</Text>
                          </Pressable>
                        ) : null}
                      </Pressable>
                    );
                  })}
                  {downstream.map((d) => (
                    <Pressable
                      key={d.id}
                      onPress={() => onSelectGoal(d.id)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingVertical: 3,
                        paddingHorizontal: 7,
                        borderRadius: 6,
                        backgroundColor: palette.accentSoft,
                      }}
                    >
                      <Text numberOfLines={1} style={{ fontSize: 11, color: colors.accent, maxWidth: 120 }}>
                        解锁 → {d.title}
                      </Text>
                    </Pressable>
                  ))}
                </View>
              ) : (
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>暂无前置或下游依赖</Text>
              )}

              {activePanel === "dep" ? (
                <View style={{ padding: 8, borderRadius: 7, backgroundColor: palette.elevated, gap: 4 }}>
                  {eligibleDeps.length === 0 ? (
                    <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>无可选前置目标</Text>
                  ) : eligibleDeps.slice(0, 6).map((d) => (
                    <Pressable
                      key={d.id}
                      onPress={async () => {
                        await onPatchGoal({ id: goal.id, dependencies: [...goal.dependencies, d.id] });
                        setActivePanel("none");
                      }}
                      style={{ paddingVertical: 4, paddingHorizontal: 6, borderRadius: 5, backgroundColor: palette.surface, flexDirection: "row", justifyContent: "space-between", gap: 6 }}
                    >
                      <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foreground, flex: 1 }}>
                        {d.title}
                      </Text>
                      <Text style={{ fontSize: 11, color: colors.accent }}>+ 前置</Text>
                    </Pressable>
                  ))}
                </View>
              ) : null}
            </View>

            {/* Hierarchy & Auto-Recovery */}
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {!goal.archivedAt ? (
                <ActionBtn label={goal.parentId ? "调整父级" : "设为子目标"} size="xs" variant={activePanel === "parent" ? "primary" : "default"} colors={colors} palette={palette} onPress={() => togglePanel("parent")} />
              ) : null}
              <ActionBtn label={`策略：${RECOVERY_MODE_META[goal.recovery.mode].label}`} size="xs" variant={activePanel === "recovery" ? "primary" : "default"} colors={colors} palette={palette} onPress={() => togglePanel("recovery")} />
            </View>

            {activePanel === "parent" ? (
              <View style={{ padding: 8, borderRadius: 7, backgroundColor: palette.elevated, gap: 4 }}>
                <Pressable
                  onPress={async () => {
                    await onPatchGoal({ id: goal.id, parentId: null });
                    setActivePanel("none");
                  }}
                  style={{ paddingVertical: 5, paddingHorizontal: 6, borderRadius: 5, backgroundColor: palette.surface, flexDirection: "row", justifyContent: "space-between" }}
                >
                  <Text style={{ fontSize: 11.5, color: colors.foreground }}>作为顶层目标</Text>
                  <Text style={{ fontSize: 11, color: colors.accent }}>{!goal.parentId ? "当前" : "移至顶层"}</Text>
                </Pressable>
                {eligibleParents.slice(0, 8).map(({ g: p, d }) => (
                  <Pressable
                    key={p.id}
                    onPress={async () => {
                      await onPatchGoal({ id: goal.id, parentId: p.id });
                      setActivePanel("none");
                    }}
                    style={{ paddingVertical: 5, paddingHorizontal: 6, borderRadius: 5, backgroundColor: palette.surface, flexDirection: "row", justifyContent: "space-between", gap: 6 }}
                  >
                    <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foreground, paddingLeft: d * 10, flex: 1 }}>
                      {p.title}
                    </Text>
                    <Text style={{ fontSize: 11, color: colors.accent }}>{goal.parentId === p.id ? "当前" : "选为父级"}</Text>
                  </Pressable>
                ))}
              </View>
            ) : null}

            {activePanel === "recovery" ? (
              <View style={{ padding: 8, borderRadius: 7, backgroundColor: palette.elevated, gap: 4 }}>
                {(["retry_errors", "auto_continue", "notify_only"] as RecoveryMode[]).map((m) => {
                  const selected = goal.recovery.mode === m;
                  return (
                    <Pressable
                      key={m}
                      onPress={async () => {
                        await onPatchGoal({ id: goal.id, recoveryMode: m });
                        setActivePanel("none");
                      }}
                      style={{ padding: 6, borderRadius: 5, backgroundColor: selected ? palette.selected : palette.surface, gap: 2 }}
                    >
                      <Text style={{ fontSize: 11.5, fontWeight: "600", color: selected ? colors.accent : colors.foreground }}>
                        {RECOVERY_MODE_META[m].label}{selected ? " ✓" : ""}
                      </Text>
                      <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>{RECOVERY_MODE_META[m].desc}</Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );

  const mainDocumentContent = (
    <View style={{ width: "100%", maxWidth: 720, gap: 18 }}>
      {/* Single-line attention anchor pill */}
      {firstAttn ? (
        <Pressable
          onPress={() => mainScrollRef.current?.scrollTo?.({ y: Math.max(0, activityY - 12), animated: true })}
          style={{
            alignSelf: "flex-start",
            paddingVertical: 3,
            paddingHorizontal: 9,
            borderRadius: 999,
            backgroundColor: palette.subtle,
            borderWidth: hairline(),
            borderColor: palette.border,
            flexDirection: "row",
            alignItems: "center",
            gap: 7,
          }}
        >
          <LiveDot color={anchorColor} size={6} />
          <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foregroundMuted }}>
            {openAttentions.length} 条来自 {firstAttn.author.label} 的消息{anchorVerb} ↓
          </Text>
        </Pressable>
      ) : null}

      {/* Archived Banner */}
      {goal.archivedAt ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8, padding: 9, borderRadius: 8, backgroundColor: palette.elevated, borderWidth: hairline(), borderColor: palette.borderStrong }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>已归档 · 不计入进行中视图</Text>
          <ActionBtn label="恢复活跃" size="xs" colors={colors} palette={palette} onPress={() => void onArchiveGoal(goal.id, false)} />
        </View>
      ) : null}

      {/* Safe Inline Delete Confirmation */}
      {activePanel === "delete" ? (
        <View style={{ padding: 12, borderRadius: 9, backgroundColor: palette.dangerSoft, borderWidth: hairline(), borderColor: palette.dangerBorder, gap: 8 }}>
          <Text style={{ fontSize: 13, fontWeight: "700", color: colors.statusDanger }}>确认删除「{goal.title}」？</Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted, lineHeight: 17 }}>
            {allDescCount > 0
              ? `该目标下还有 ${allDescCount} 个子目标，请选择保留子目标上移或连同删除（已绑定的 Paseo 会话不受影响）。`
              : "删除后不可撤销；若仅想移出进行中视图保留记录，可使用「归档」。"}
          </Text>
          <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: 6 }}>
            <ActionBtn label="取消" size="xs" colors={colors} palette={palette} onPress={() => setActivePanel("none")} />
            {allDescCount > 0 ? (
              <>
                <ActionBtn label="仅删当前（子目标上移）" size="xs" colors={colors} palette={palette} onPress={() => void onRemoveGoal(goal.id, false)} />
                <ActionBtn label={`连同 ${allDescCount} 个子目标删除`} size="xs" variant="danger" colors={colors} palette={palette} onPress={() => void onRemoveGoal(goal.id, true)} />
              </>
            ) : (
              <ActionBtn label="确认删除" size="xs" variant="danger" colors={colors} palette={palette} onPress={() => void onRemoveGoal(goal.id, false)} />
            )}
          </View>
        </View>
      ) : null}

      {/* Borderless Inline Editable Title (tap-to-edit on compact mobile to avoid accidental keyboard) */}
      <View style={{ gap: 4 }}>
        {compact && !editingTitle && !goal.archivedAt ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="点击编辑标题"
            onPress={() => setEditingTitle(true)}
            style={({ pressed }) => ({
              paddingVertical: 2,
              borderRadius: 6,
              backgroundColor: pressed ? palette.hover : "transparent",
            })}
          >
            <Text
              style={{
                fontSize: 19,
                fontWeight: "600",
                lineHeight: 26,
                color: titleDraft ? colors.foreground : colors.foregroundMuted,
                letterSpacing: -0.3,
              }}
            >
              {titleDraft || "输入问题标题…"}
            </Text>
          </Pressable>
        ) : (
          <TextInput
            value={titleDraft}
            editable={!goal.archivedAt}
            autoFocus={compact && editingTitle}
            onChangeText={(txt) => {
              setTitleDraft(txt);
              setTitleDirty(txt.trim() !== goal.title);
            }}
            onBlur={() => void commitTitle()}
            onSubmitEditing={() => void commitTitle()}
            placeholder="输入问题标题…"
            placeholderTextColor={colors.foregroundMuted}
            style={[
              {
                fontSize: compact ? 19 : 22,
                fontWeight: "600",
                color: colors.foreground,
                letterSpacing: -0.3,
                paddingVertical: 2,
                backgroundColor: "transparent",
              },
              borderlessInputStyle(),
            ]}
          />
        )}
        {titleDirty ? (
          <View style={{ flexDirection: "row", gap: 6 }}>
            <ActionBtn label="保存标题" size="xs" variant="primary" colors={colors} palette={palette} onPress={() => void commitTitle()} />
            <ActionBtn label="取消" size="xs" variant="ghost" colors={colors} palette={palette} onPress={() => { setTitleDraft(goal.title); setTitleDirty(false); setEditingTitle(false); }} />
          </View>
        ) : null}
      </View>

      {/* Parent Issue Link */}
      {parentGoal ? (
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 7, marginTop: compact ? 0 : -8 }}>
          <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>所属父问题</Text>
          <Pressable
            onPress={() => onSelectGoal(parentGoal.id)}
            style={({ pressed }) => ({
              paddingHorizontal: 6,
              paddingVertical: 2,
              borderRadius: 5,
              backgroundColor: pressed ? palette.hover : "transparent",
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
            })}
          >
            <StatusRing status={parentGoal.status} size={13} colors={colors} />
            <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground, maxWidth: compact ? 170 : 240 }}>
              {parentGoal.title}
            </Text>
          </Pressable>
          <View style={{ paddingHorizontal: 7, height: 22, borderRadius: 999, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: palette.border, flexDirection: "row", alignItems: "center", gap: 4 }}>
            <StatusRing status="todo" size={11} colors={colors} />
            <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>{parentDone}/{parentChildren.length}</Text>
          </View>
        </View>
      ) : null}

      {/* Mobile Quick Properties Single-Row Pill Bar + Focused Single Picker / Full Properties Card */}
      {compact ? (
        <View style={{ gap: 10 }}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 2 }}
          >
            <Pressable
              disabled={busy || Boolean(goal.archivedAt)}
              onPress={() => togglePanel("status")}
              style={{
                height: 34,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: activePanel === "status" ? palette.accentSoft : palette.canvas,
                borderWidth: hairline(),
                borderColor: activePanel === "status" ? palette.accentBorder : palette.borderStrong,
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
              }}
            >
              <StatusRing status={goal.status} size={13} colors={colors} />
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground }}>{STATUS_META[goal.status].label}</Text>
              <Icon name="ChevronDown" size={11} color={colors.foregroundMuted} />
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="快捷设置优先级"
              disabled={busy || Boolean(goal.archivedAt)}
              onPress={() => togglePanel("priority")}
              style={{ height: 34, paddingHorizontal: 10, borderRadius: 8, backgroundColor: activePanel === "priority" ? palette.accentSoft : palette.canvas, borderWidth: hairline(), borderColor: activePanel === "priority" ? palette.accentBorder : palette.borderStrong, flexDirection: "row", alignItems: "center", gap: 6 }}
            >
              <Icon icon={priority.icon} size={13} color={colors.foregroundMuted} />
              <Text style={{ fontSize: 12.5, color: colors.foreground }}>{priority.value ? priority.label : "优先级"}</Text>
            </Pressable>

            <Pressable
              disabled={busy || Boolean(goal.archivedAt)}
              onPress={() => togglePanel("due")}
              style={{
                height: 34,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: activePanel === "due" ? palette.accentSoft : palette.canvas,
                borderWidth: hairline(),
                borderColor: activePanel === "due" ? palette.accentBorder : palette.borderStrong,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
              }}
            >
              <Icon name="Calendar" size={12} color={info?.overdue ? colors.statusDanger : colors.foregroundMuted} />
              <Text
                style={{
                  fontSize: 12.5,
                  color: info?.overdue ? colors.statusDanger : goal.dueAt ? colors.foreground : colors.foregroundMuted,
                }}
              >
                {goal.dueAt ? (info?.dueLabel || formatDeadlineAt(goal.dueAt)) : "截止"}
              </Text>
            </Pressable>

            {resolvedSessions.length > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                <WorkingCapsule
                  goal={goal}
                  liveSessions={liveSessions}
                  compact
                  colors={colors}
                  palette={palette}
                  onPress={onOpenSession ? () => onOpenSession(resolvedSessions[0].bound.serverId, resolvedSessions[0].bound.agentId) : undefined}
                />
                {resolvedSessions.length > 1 ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`查看全部 ${resolvedSessions.length} 个会话`}
                    onPress={handleToggleMobileProps}
                    style={{
                      height: 28,
                      paddingHorizontal: 7,
                      borderRadius: 999,
                      backgroundColor: palette.elevated,
                      borderWidth: hairline(),
                      borderColor: palette.borderStrong,
                      justifyContent: "center",
                    }}
                  >
                    <Text style={{ fontSize: 11, fontFamily: MONO_FONT, fontWeight: "600", color: colors.foregroundMuted }}>
                      +{resolvedSessions.length - 1}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            ) : !goal.archivedAt ? (
              <Pressable
                disabled={busy}
                onPress={() => togglePanel("dispatch")}
                style={{
                  height: 34,
                  paddingHorizontal: 10,
                  borderRadius: 8,
                  backgroundColor: activePanel === "dispatch" ? palette.accentSoft : palette.canvas,
                  borderWidth: hairline(),
                  borderColor: activePanel === "dispatch" ? palette.accentBorder : palette.borderStrong,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                }}
              >
                <Icon name="Terminal" size={12} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>+ 会话</Text>
              </Pressable>
            ) : null}

            <Pressable
              onPress={handleToggleMobileProps}
              accessibilityRole="button"
              accessibilityLabel="切换属性详情"
              style={{
                height: 34,
                paddingHorizontal: 10,
                borderRadius: 8,
                backgroundColor: showCompactPropsCard ? palette.accentSoft : palette.canvas,
                borderWidth: hairline(),
                borderColor: showCompactPropsCard ? palette.accentBorder : palette.borderStrong,
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
              }}
            >
              <Icon name="SlidersHorizontal" size={12} color={showCompactPropsCard ? colors.accent : colors.foregroundMuted} />
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: showCompactPropsCard ? colors.accent : colors.foreground }}>属性</Text>
              <Icon name={showCompactPropsCard ? "ChevronUp" : "ChevronDown"} size={11} color={showCompactPropsCard ? colors.accent : colors.foregroundMuted} />
            </Pressable>
          </ScrollView>

          {showCompactQuickPicker ? (
            <View style={{ gap: 6 }}>
              {activePanel === "status" ? renderStatusPicker() : null}
              {activePanel === "priority" ? renderPriorityPicker() : null}
              {activePanel === "due" ? renderDuePicker() : null}
              {activePanel === "dispatch" && !goal.archivedAt ? renderDispatchPicker() : null}
            </View>
          ) : null}

          {showCompactPropsCard ? (
            <View
              style={{
                padding: 14,
                borderRadius: 10,
                backgroundColor: palette.canvas,
                borderWidth: hairline(),
                borderColor: palette.border,
              }}
            >
              {renderSidebar()}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Click-to-edit Standard Markdown Description (render <Markdown> directly without Pressable wrapper) */}
      {editingDesc ? (
        <View style={{ gap: 6 }}>
          <TextInput
            value={descDraft}
            onChangeText={(txt) => {
              setDescDraft(txt);
              // Newlines, indentation and trailing spaces are meaningful Markdown edits.
              setDescDirty(txt !== goal.description);
            }}
            onBlur={() => void commitDesc()}
            multiline
            accessibilityLabel="目标说明（Markdown）"
            placeholder="添加说明…"
            placeholderTextColor={palette.textMuted}
            style={[
              {
                minHeight: 110,
                fontSize: 14,
                lineHeight: 22,
                color: colors.foreground,
                backgroundColor: palette.subtle,
                borderWidth: hairline(),
                borderColor: descDirty ? colors.accent : palette.borderStrong,
                borderRadius: 8,
                padding: 12,
                textAlignVertical: "top",
              },
              borderlessInputStyle(),
            ]}
          />
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
            <Text style={{ fontSize: 11, color: palette.textMuted }}>支持标准 Markdown</Text>
            <View style={{ flexDirection: "row", gap: 6 }}>
              <ActionBtn
                label="取消"
                size="xs"
                variant="ghost"
                colors={colors}
                palette={palette}
                onPress={() => {
                  if (descDirty) {
                    setDescDraft(goal.description);
                    setDescDirty(false);
                  } else {
                    setEditingDesc(false);
                  }
                }}
              />
              <ActionBtn
                label="保存内容"
                size="xs"
                variant="primary"
                disabled={busy || !descDirty}
                colors={colors}
                palette={palette}
                onPress={() => void commitDesc()}
              />
            </View>
          </View>
        </View>
      ) : descDraft.trim() ? (
        <View style={{ width: "100%", minWidth: 0, gap: 6 }}>
          {!goal.archivedAt ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foregroundMuted }}>说明</Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="点击编辑目标说明"
                hitSlop={compact ? 8 : 4}
                onPress={() => setEditingDesc(true)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: 7,
                  paddingVertical: compact ? 5 : 3,
                  borderRadius: 5,
                  backgroundColor: pressed ? palette.hover : "transparent",
                })}
              >
                <Icon name="Pencil" size={11} color={palette.textMuted} />
                <Text style={{ fontSize: 11.5, color: palette.textMuted }}>编辑</Text>
              </Pressable>
            </View>
          ) : null}
          <View style={{ width: "100%", minWidth: 0 }}>
            <Markdown>{descDraft}</Markdown>
          </View>
        </View>
      ) : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="点击编辑目标说明"
          disabled={Boolean(goal.archivedAt)}
          onPress={() => setEditingDesc(true)}
          style={({ pressed }) => ({
            minHeight: 40,
            paddingVertical: 6,
            paddingHorizontal: 2,
            borderRadius: 6,
            backgroundColor: pressed ? palette.hover : "transparent",
            justifyContent: "center",
          })}
        >
          <Text style={{ fontSize: 14, lineHeight: 22, color: palette.textMuted }}>添加说明…</Text>
        </Pressable>
      )}

      {/* Sub-issues */}
      {children.length > 0 || addingSub || bindingSub ? (
        <View style={{ gap: 4 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foregroundMuted }}>子问题</Text>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                <StatusRing status={childDone === children.length && children.length > 0 ? "done" : "todo"} size={12} colors={colors} />
                <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: palette.textMuted }}>{childDone}/{children.length}</Text>
              </View>
            </View>
            {!goal.archivedAt ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, justifyContent: "flex-end" }}>
                <ActionBtn label="新建" icon="Plus" size="xs" variant="ghost" disabled={busy || subBindingBusy} colors={colors} palette={palette} onPress={() => { setAddingSub(true); setBindingSub(false); }} />
                <ActionBtn label="绑定已有问题" icon="Link" size="xs" variant="ghost" disabled={busy || subBindingBusy} colors={colors} palette={palette} onPress={() => { setBindingSub(true); setAddingSub(false); setSubBindingError(null); }} />
              </View>
            ) : null}
          </View>

          {children.map((c) => {
            const ci = radar?.get(c.id);
            return (
              <Pressable
                key={c.id}
                onPress={() => onSelectGoal(c.id)}
                style={({ pressed }) => ({
                  minHeight: compact ? 40 : 36,
                  paddingHorizontal: compact ? 6 : 8,
                  marginHorizontal: compact ? 0 : -8,
                  borderRadius: 6,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  backgroundColor: pressed ? palette.hover : "transparent",
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
                  <StatusRing status={c.status} size={14} colors={colors} />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 13,
                      color: c.status === "done" ? colors.foregroundMuted : colors.foreground,
                      textDecorationLine: c.status === "done" ? "line-through" : "none",
                      flexShrink: 1,
                    }}
                  >
                    {c.title}
                  </Text>
                </View>
                {ci?.dueLabel && ci.dueLabel !== "—" ? (
                  <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: ci.overdue ? colors.statusDanger : ci.dueSoon ? colors.statusWarning : colors.foregroundMuted }}>
                    {ci.dueLabel}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}

          {bindingSub ? (
            <View style={{ gap: 6, padding: 8, borderRadius: 8, backgroundColor: palette.subtle, borderWidth: hairline(), borderColor: palette.border }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                <TextInput
                  value={subSearch}
                  onChangeText={setSubSearch}
                  accessibilityLabel="搜索可绑定的子问题"
                  placeholder="按编号或标题搜索 Issue…"
                  placeholderTextColor={colors.foregroundMuted}
                  editable={!subBindingBusy}
                  autoFocus
                  style={[{ flex: 1, minWidth: 0, height: 34, fontSize: 13, color: colors.foreground, paddingHorizontal: 8 }, borderlessInputStyle()]}
                />
                <ActionBtn label="取消绑定" size="xs" variant="ghost" disabled={subBindingBusy} colors={colors} palette={palette} onPress={() => { setBindingSub(false); setSubSearch(""); setSubBindingError(null); }} />
              </View>
              <ScrollView style={{ maxHeight: 240 }}>
                {bindableSubIssues.length === 0 ? (
                  <Text style={{ fontSize: 12, padding: 8, color: colors.foregroundMuted }}>没有可绑定的 Issue</Text>
                ) : bindableSubIssues.map((candidate) => {
                  const previousParent = candidate.parentId ? allGoals.find((item) => item.id === candidate.parentId) : null;
                  return (
                    <Pressable
                      key={candidate.id}
                      accessibilityRole="button"
                      accessibilityLabel={`绑定子问题 ${candidate.identifier || ""} ${candidate.title}`.trim()}
                      disabled={busy || subBindingBusy}
                      onPress={() => void bindSubIssue(candidate)}
                      style={({ pressed }) => ({ padding: 8, borderRadius: 6, gap: 4, opacity: busy || subBindingBusy ? 0.5 : 1, backgroundColor: pressed ? palette.hover : "transparent" })}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                        <StatusRing status={candidate.status} size={13} colors={colors} />
                        <Text numberOfLines={1} style={{ flex: 1, fontSize: 12.5, color: colors.foreground }}>{candidate.title}</Text>
                        <Icon name="Plus" size={12} color={colors.accent} />
                      </View>
                      {candidate.parentId ? (
                        <Text numberOfLines={2} style={{ fontSize: 11, color: colors.foregroundMuted }}>将从「{previousParent?.title || "原父问题"}」移入当前问题</Text>
                      ) : null}
                    </Pressable>
                  );
                })}
              </ScrollView>
              {subBindingBusy ? <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>正在绑定…</Text> : null}
              {subBindingError ? <Text accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusDanger }}>{subBindingError}</Text> : null}
            </View>
          ) : null}

          {addingSub ? (
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, paddingTop: 4 }}>
              <TextInput
                value={subTitle}
                onChangeText={setSubTitle}
                onSubmitEditing={() => void submitSub()}
                placeholder="输入子问题标题，回车添加…"
                placeholderTextColor={colors.foregroundMuted}
                style={[
                  {
                    flex: 1,
                    minWidth: 160,
                    height: compact ? 34 : 30,
                    fontSize: 13,
                    color: colors.foreground,
                    backgroundColor: palette.subtle,
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                    borderRadius: 6,
                    paddingHorizontal: 10,
                  },
                  borderlessInputStyle(),
                ]}
              />
              <ActionBtn label="添加" size="xs" variant="primary" colors={colors} palette={palette} onPress={() => void submitSub()} />
              <ActionBtn label="取消" size="xs" variant="ghost" colors={colors} palette={palette} onPress={() => { setAddingSub(false); setSubTitle(""); }} />
            </View>
          ) : null}
        </View>
      ) : !goal.archivedAt ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          <ActionBtn label="新建子问题" icon="Plus" size="xs" variant="ghost" colors={colors} palette={palette} onPress={() => setAddingSub(true)} />
          <ActionBtn label="绑定已有问题" icon="Link" size="xs" variant="ghost" disabled={busy || subBindingBusy} colors={colors} palette={palette} onPress={() => { setBindingSub(true); setSubBindingError(null); }} />
        </View>
      ) : null}

      <View style={{ height: hairline(), backgroundColor: palette.border }} />

      <View onLayout={(event) => setActivityY(event.nativeEvent.layout.y)}>
        <GoalTimeline
          goal={goal}
          nowMs={nowMs}
          busy={busy}
          compact={compact}
          colors={colors}
          palette={palette}
          liveAttentions={liveAttentions}
          focusCommentId={focusCommentId}
          onLoadTimeline={onLoadTimeline}
          onAddComment={onAddComment}
          onResolveAttention={onResolveAttention}
          onApprovePermission={onApprovePermission}
          onResumeSession={onResumeSession}
          onDispatchSession={(gid) => onDispatchSession(gid)}
          onPatchGoal={onPatchGoal}
          onDeleteComment={onDeleteComment}
          onOpenSession={onOpenSession}
        />
      </View>
    </View>
  );

  return (
    <View
      style={{
        flex: width ? undefined : 1,
        width,
        minWidth: 0,
        minHeight: 0,
        backgroundColor: palette.surface,
        position: "relative",
      }}
    >
      {!embeddedInInbox && activePanel === "more" ? (
        <Pressable
          onPress={() => setActivePanel("none")}
          accessibilityLabel="关闭更多菜单"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 90 }}
        />
      ) : null}

      {/* Standalone Topbar when viewing full-canvas Issue Detail */}
      {!embeddedInInbox ? (
        <View
          style={{
            height: compact ? 48 : 44,
            paddingHorizontal: compact ? 10 : 18,
            borderBottomWidth: hairline(),
            borderBottomColor: palette.border,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: compact ? 6 : 12,
            zIndex: 20,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 4 : 6, flex: 1, minWidth: 0 }}>
            {backHandler ? (
              <Pressable
                onPress={backHandler}
                hitSlop={compact ? 6 : 2}
                style={({ pressed }) => ({
                  minHeight: compact ? 36 : undefined,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 3,
                  paddingVertical: 4,
                  paddingHorizontal: compact ? 4 : 7,
                  borderRadius: 6,
                  backgroundColor: pressed ? palette.hover : "transparent",
                })}
              >
                <Icon name="ChevronLeft" size={compact ? 16 : 14} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 13, fontWeight: "500", color: colors.foregroundMuted }}>{backLabel}</Text>
              </Pressable>
            ) : null}
            {!compact ? <Text style={{ fontSize: 12, color: palette.textMuted }}>›</Text> : null}
            <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
              {goal.title}
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 4 : 6, flexShrink: 0 }}>
            {!compact ? (
              <>
                <Pressable
                  onPress={() => void copyGoalPath()}
                  accessibilityLabel="复制目标路径"
                  style={({ pressed }) => ({
                    width: 28,
                    height: 28,
                    borderRadius: 999,
                    borderWidth: hairline(),
                    borderColor: palette.border,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: pressed ? palette.hover : "transparent",
                  })}
                >
                  <Icon name="Link2" size={13} color={colors.foregroundMuted} />
                </Pressable>
                {goal.identifier ? (
                  <Pressable
                    onPress={() => void copyIdentifier()}
                    accessibilityLabel={`复制编号 ${goal.identifier}`}
                    style={({ pressed }) => ({
                      width: 28,
                      height: 28,
                      borderRadius: 999,
                      borderWidth: hairline(),
                      borderColor: palette.border,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? palette.hover : "transparent",
                    })}
                  >
                    <Icon name="Copy" size={13} color={colors.foregroundMuted} />
                  </Pressable>
                ) : null}
              </>
            ) : null}
            {prevNext ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 2 : 4 }}>
                <Text style={{ fontSize: compact ? 11 : 12, fontFamily: MONO_FONT, color: palette.textMuted, marginHorizontal: compact ? 2 : 4 }}>
                  {prevNext.index + 1}/{prevNext.total}
                </Text>
                <ActionBtn icon="ArrowDown" size="xs" variant="ghost" disabled={!prevNext.onNext} colors={colors} palette={palette} onPress={() => prevNext.onNext?.()} />
                <ActionBtn icon="ArrowUp" size="xs" variant="ghost" disabled={!prevNext.onPrev} colors={colors} palette={palette} onPress={() => prevNext.onPrev?.()} />
              </View>
            ) : null}
            {!compact && togglePropsVisibility ? (
              <Pressable
                onPress={togglePropsVisibility}
                accessibilityLabel="显示或隐藏属性栏"
                style={({ pressed }) => ({
                  width: 28,
                  height: 28,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: effectiveShowProps ? palette.active : pressed ? palette.hover : "transparent",
                })}
              >
                <Icon name="PanelRight" size={14} color={effectiveShowProps ? colors.foreground : colors.foregroundMuted} />
              </Pressable>
            ) : null}
            <Pressable
              onPress={() => togglePanel("more")}
              accessibilityRole="button"
              accessibilityLabel="更多操作"
              hitSlop={compact ? 6 : 2}
              style={({ pressed }) => ({
                width: compact ? 34 : 28,
                height: compact ? 34 : 28,
                borderRadius: 6,
                alignItems: "center",
                justifyContent: "center",
                backgroundColor: activePanel === "more" ? palette.active : pressed ? palette.hover : "transparent",
              })}
            >
              <Icon name="MoreHorizontal" size={compact ? 16 : 14} color={activePanel === "more" ? colors.foreground : colors.foregroundMuted} />
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Floating Standalone "More" Popover Menu (right-aligned under trigger) */}
      {!embeddedInInbox && activePanel === "more" ? (
        <View
          style={{
            position: "absolute",
            top: compact ? 48 : 44,
            right: compact ? 10 : 18,
            zIndex: 100,
            minWidth: 188,
            padding: 8,
            borderRadius: 9,
            backgroundColor: palette.surface,
            borderWidth: hairline(),
            borderColor: palette.borderStrong,
            gap: 4,
            shadowColor: "#000000",
            shadowOpacity: palette.isDark ? 0.45 : 0.12,
            shadowRadius: Platform.OS === "web" ? 24 : 14,
            shadowOffset: { width: 0, height: 8 },
            elevation: 6,
          }}
        >
          {goal.identifier ? (
            <Pressable
              onPress={() => {
                setActivePanel("none");
                void copyIdentifier();
              }}
              style={({ pressed }) => ({
                height: 28,
                paddingHorizontal: 8,
                borderRadius: 5,
                justifyContent: "center",
                backgroundColor: pressed ? palette.hover : "transparent",
              })}
            >
              <Text style={{ fontSize: 12.5, color: colors.foreground }}>复制编号</Text>
            </Pressable>
          ) : null}
          <Pressable
            onPress={() => {
              setActivePanel("none");
              void copyGoalPath();
            }}
            style={({ pressed }) => ({
              height: 28,
              paddingHorizontal: 8,
              borderRadius: 5,
              justifyContent: "center",
              backgroundColor: pressed ? palette.hover : "transparent",
            })}
          >
            <Text style={{ fontSize: 12.5, color: colors.foreground }}>复制目标路径</Text>
          </Pressable>
          <Pressable
            onPress={() => {
              setActivePanel("none");
              void onArchiveGoal(goal.id, !goal.archivedAt);
            }}
            style={({ pressed }) => ({
              height: 28,
              paddingHorizontal: 8,
              borderRadius: 5,
              justifyContent: "center",
              backgroundColor: pressed ? palette.hover : "transparent",
            })}
          >
            <Text style={{ fontSize: 12.5, color: colors.foreground }}>{goal.archivedAt ? "恢复目标" : "归档目标"}</Text>
          </Pressable>
          <Pressable
            onPress={() => setActivePanel("delete")}
            style={({ pressed }) => ({
              height: 28,
              paddingHorizontal: 8,
              borderRadius: 5,
              justifyContent: "center",
              backgroundColor: pressed ? palette.hover : "transparent",
            })}
          >
            <Text style={{ fontSize: 12.5, color: colors.statusDanger }}>删除目标</Text>
          </Pressable>
        </View>
      ) : null}

      {/* Document Flow + Right Properties Sidebar */}
      {compact ? (
        <ScrollView
          ref={mainScrollRef as never}
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 14, gap: 20, paddingBottom: 48 }}
        >
          {mainDocumentContent}
        </ScrollView>
      ) : (
        <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
          <ScrollView
            ref={mainScrollRef as never}
            style={{ flex: 1, minWidth: 0 }}
            contentContainerStyle={{ paddingHorizontal: 48, paddingTop: 28, paddingBottom: 64, alignItems: "flex-start" }}
          >
            {mainDocumentContent}
          </ScrollView>
          {effectiveShowProps ? (
            <View style={{ width: 272, flexShrink: 0, borderLeftWidth: hairline(), borderLeftColor: palette.border }}>
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 22, paddingTop: 22, paddingBottom: 48 }}>
                {renderSidebar()}
              </ScrollView>
            </View>
          ) : null}
        </View>
      )}
    </View>
  );
}
