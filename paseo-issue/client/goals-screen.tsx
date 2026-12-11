import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, useWindowDimensions, View, type ViewStyle } from "react-native";
import { useSettings, type PluginScreenProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { Goal, GoalStatus, LiveSession } from "../shared/contracts";
import { evaluateGoalRadar, formatDueShort, getChildren, type GoalHealth } from "../shared/health";
import { goalSettings } from "../shared/settings";
import { getIssuePriority, ISSUE_PRIORITIES } from "../shared/priority";
import { IssuePriorityPicker } from "./issue-priority-picker";
import { IssueViewControls, hasIssueFilters } from "./issue-view-controls";
import { DEFAULT_ISSUE_VIEW, DEFAULT_INBOX_VIEW, type IssueViewOptions } from "./issue-view-options";
import { parseQuickGoalInput } from "../shared/labels";
import { goalKey, goalOwner } from "./fleet-store";
import { useFleetGoalTracker } from "./fleet-tracker";
import { GoalDetail } from "./goal-detail";
import { useLiveClock } from "./goal-store";
import {
  buildInboxItems,
  computeIssueGroups,
  computeRangeSelection,
  filterInboxItems,
  groupInboxItems,
  getDisplayedIssueIds,
  getGoalOpenAttentions,
  pickPrimarySessions,
  resolveInitialView,
  resolveViewportMode,
  stripMarkdownPreview,
  type InboxItem,
  type IssueFilters,
  type IssueScope,
} from "./linear-view-model";
import { ActionBtn, ModeSwitch, MONO_FONT, ProviderBadge, RowCheckbox, StatusRing, WorkingCapsule } from "./primitives";
import { ResourceProposalsBanner, ResourcesScreen, ResourceStrip } from "./resources-screen";
import { openGoalSession } from "./session-navigation";
import { buildPalette, formatShortRelativeTime, hairline, labelDotColor, STATUS_META, type Colors, type GoalPalette } from "./theme";
import { borderlessInputStyle, extractEventModifiers, useWebEscapeKey } from "./web";

type InboxKindFilter = "all" | "human" | "runtime";

function attentionPrefixText(item: InboxItem): string {
  const isPartial = item.source === "live" && Boolean(item.partial);
  switch (item.kind) {
    case "review":
      return "待验收";
    case "question":
      return "@我 待回复";
    case "permission":
      return "待审批";
    case "session_error":
      return isPartial ? "局部异常" : "会话报错";
    case "session_stopped":
      return isPartial ? "局部异常" : "会话已停";
  }
}

function attentionBadgeColor(kind: InboxItem["kind"], colors: Colors): string {
  switch (kind) {
    case "review":
      return colors.statusSuccess;
    case "question":
      return colors.accent;
    case "permission":
      return colors.statusWarning;
    case "session_error":
      return colors.statusDanger;
    case "session_stopped":
      return colors.statusWarning;
  }
}

function rowAttentionHint(
  goal: Goal,
  liveSessions: Readonly<Record<string, LiveSession>>,
  radar: ReadonlyMap<string, GoalHealth>,
  hasCapsulePermission: boolean,
  hasCapsuleError: boolean,
): { text: string; tone: "danger" | "warning" | "accent" | "success" } | null {
  const items = getGoalOpenAttentions(goal, liveSessions, radar);
  if (items.length === 0) return null;
  const top = items[0];
  if (top.kind === "permission" && hasCapsulePermission) return null;
  if (top.kind === "session_error" && hasCapsuleError) return null;
  if (top.kind === "session_error") return { text: "会话报错", tone: "danger" };
  if (top.kind === "review") return { text: "待验收", tone: "success" };
  if (top.kind === "question") return { text: "@我 待回复", tone: "accent" };
  if (top.kind === "permission") return { text: "待审批", tone: "warning" };
  return { text: "会话已停", tone: "warning" };
}

function FilterChip({
  label,
  onClear,
  colors,
  palette,
}: {
  label: string;
  onClear: () => void;
  colors: Colors;
  palette: GoalPalette;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`移除筛选：${label}`}
      onPress={onClear}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 24,
        paddingHorizontal: 8,
        borderRadius: 999,
        backgroundColor: palette.accentSoft,
        opacity: pressed ? 0.78 : 1,
      })}
    >
      <Text numberOfLines={1} style={{ fontSize: 11.5, fontWeight: "500", color: colors.accent, maxWidth: 160 }}>
        {label}
      </Text>
      <Icon name="X" size={11} color={colors.accent} />
    </Pressable>
  );
}

function popoverContainerStyle(palette: GoalPalette): ViewStyle {
  return {
    position: "absolute",
    zIndex: 100,
    minWidth: 220,
    maxWidth: 280,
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
  };
}

export function GoalsScreen({ theme, layout, navigation, params, host }: PluginScreenProps) {
  const colors = theme.colors;
  const palette = useMemo(() => buildPalette(colors), [colors]);
  const toast = useToast();
  const settings = useSettings(goalSettings);
  const defaultView = settings.status === "ready" ? settings.values.defaultIssueView : "inbox_if_nonempty";
  const compact = layout?.compact ?? false;
  const { width: screenWidth } = useWindowDimensions();
  const {
    isMobile,
    isNarrowPhone,
    isDesktopTwoPane,
    inboxPaneWidth,
    detailCompactStandalone,
    detailCompactInbox,
  } = useMemo(() => resolveViewportMode(compact, screenWidth), [compact, screenWidth]);

  const tracker = useFleetGoalTracker(host.id, null);
  const {
    snapshot,
    hosts: trackerHosts,
    busy,
    loading,
    error,
    createHostId,
    saveGoal,
    patchGoal,
    archiveGoal,
    removeGoal,
    bindSession,
    unbindSession,
    approvePermission,
    resumeSession,
    dispatchSession,
    refreshSessions,
    refreshSessionsQuietly,
    listTimeline,
    addComment,
    resolveAttention,
    deleteComment,
  } = tracker;

  const allGoals = snapshot?.goals ?? [];
  const liveSessions: Readonly<Record<string, LiveSession>> = snapshot?.liveSessions ?? {};
  const hostsInfo = snapshot?.hosts ?? [];
  const goalsById = useMemo(() => new Map(allGoals.map((g) => [g.id, g])), [allGoals]);

  const paramGoalKey = useMemo(() => {
    if (!params?.goalId) return null;
    if (params.goalId.startsWith("[")) return params.goalId;
    return goalKey(params.hostId ?? host.id, params.goalId);
  }, [params?.goalId, params?.hostId, host.id]);

  const [selectedView, setView] = useState<"inbox" | "issues" | "resources" | null>(paramGoalKey ? "issues" : null);
  const [selectedId, setSelectedId] = useState<string | null>(paramGoalKey);

  // Inbox state
  const [inboxSelectedId, setInboxSelectedId] = useState<string | null>(null);
  const [inboxFocusCommentId, setInboxFocusCommentId] = useState<string | null>(null);
  const [inboxMobileOpen, setInboxMobileOpen] = useState(false);
  const [inboxShowProps, setInboxShowProps] = useState(() => !isMobile);
  const [issueDetailShowProps, setIssueDetailShowProps] = useState(() => !isMobile);
  const [inboxKindFilter, setInboxKindFilter] = useState<InboxKindFilter>("all");
  const [inboxFilters, setInboxFilters] = useState<IssueFilters>({ onlyAttention: false, hostId: null, label: null });
  const [inboxOptions, setInboxOptions] = useState<IssueViewOptions>(DEFAULT_INBOX_VIEW);
  const [inboxOverflowOpen, setInboxOverflowOpen] = useState(false);
  const [inboxDetailMenuOpen, setInboxDetailMenuOpen] = useState(false);
  const [confirmDeleteInbox, setConfirmDeleteInbox] = useState(false);

  // Issues list state
  const [scope, setScope] = useState<IssueScope>("all");
  const [filters, setFilters] = useState<IssueFilters>({ onlyAttention: false, hostId: null, label: null });
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [issueOptions, setIssueOptions] = useState<IssueViewOptions>(DEFAULT_ISSUE_VIEW);

  // Multi-selection state
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(null);
  const [manualSelectMode, setManualSelectMode] = useState(false);
  const [hoveredRowId, setHoveredRowId] = useState<string | null>(null);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const [batchBusy, setBatchBusy] = useState(false);

  const prevIsMobileRef = useRef(isMobile);
  useEffect(() => {
    if (prevIsMobileRef.current !== isMobile) {
      prevIsMobileRef.current = isMobile;
      setInboxShowProps(!isMobile);
      setIssueDetailShowProps(!isMobile);
      if (!isMobile) setManualSelectMode(false);
    }
  }, [isMobile]);

  // Inline quick-add state (matching HTML .quick-add-row)
  const [quickAddGroup, setQuickAddGroup] = useState<GoalStatus | null>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [quickHostId, setQuickHostId] = useState<string | null>(null);

  // Sync deep-link params
  useEffect(() => {
    if (!paramGoalKey) return;
    const direct = goalsById.get(paramGoalKey);
    const byRaw = direct ?? allGoals.find((g) => goalOwner(g.id).id === params?.goalId);
    setView("issues");
    setSelectedId(byRaw?.id ?? paramGoalKey);
    setInboxMobileOpen(false);
  }, [paramGoalKey, params?.goalId, allGoals, goalsById]);

  const hasLiveClockNeed = useMemo(
    () =>
      Boolean(
        selectedId ||
          selectedView === "inbox" ||
          filters.due || inboxFilters.due || issueOptions.completed === "week" || inboxOptions.completed === "week" ||
          allGoals.some(
            (g) => !g.archivedAt && (g.status === "in_progress" || g.status === "in_review" || g.tasks.length > 0),
          ) ||
          Object.values(liveSessions).some(
            (s) => s.status === "running" || s.status === "initializing" || s.attentionReason === "permission" || Boolean(s.pendingPermissionId),
          ),
      ),
    [selectedId, selectedView, allGoals, liveSessions, filters.due, inboxFilters.due, issueOptions.completed, inboxOptions.completed],
  );
  const nowMs = useLiveClock(hasLiveClockNeed);

  const radar = useMemo(() => evaluateGoalRadar(allGoals, liveSessions, nowMs), [allGoals, liveSessions, nowMs]);

  const allInboxItems = useMemo(() => buildInboxItems(allGoals, liveSessions, radar), [allGoals, liveSessions, radar]);
  const view: "inbox" | "issues" | "resources" = selectedView ?? resolveInitialView(allInboxItems.length, Boolean(paramGoalKey), defaultView);

  useEffect(() => {
    if (selectedView !== null || !snapshot || loading || settings.status === "loading") return;
    if (trackerHosts.some((trackerHost) => trackerHost.client && !trackerHost.snapshot && !trackerHost.error)) return;
    setView(resolveInitialView(allInboxItems.length, Boolean(paramGoalKey), defaultView));
  }, [selectedView, snapshot, loading, trackerHosts, settings.status, allInboxItems.length, paramGoalKey, defaultView]);
  const openGoalIds = useMemo(() => new Set(allInboxItems.map((item) => item.goal.id)), [allInboxItems]);

  const visibleInboxItems = useMemo(() => {
    const kindItems = allInboxItems.filter((item) => inboxKindFilter === "all" || (inboxKindFilter === "human"
      ? item.kind === "question" || item.kind === "review"
      : item.kind === "permission" || item.kind === "session_error" || item.kind === "session_stopped"));
    return filterInboxItems(kindItems, inboxFilters, inboxOptions, liveSessions, nowMs, (g) => goalOwner(g.id).hostId);
  }, [allInboxItems, inboxKindFilter, inboxFilters, inboxOptions, liveSessions, nowMs]);
  const inboxGroups = useMemo(() => groupInboxItems(visibleInboxItems, inboxOptions.grouping), [visibleInboxItems, inboxOptions.grouping]);

  const activeInboxItem = useMemo(
    () => visibleInboxItems.find((item) => item.goal.id === inboxSelectedId) ?? visibleInboxItems[0] ?? null,
    [visibleInboxItems, inboxSelectedId],
  );

  useEffect(() => {
    if (visibleInboxItems.length === 0) {
      if (inboxSelectedId !== null) setInboxSelectedId(null);
      if (inboxMobileOpen) setInboxMobileOpen(false);
      return;
    }
    if (!inboxSelectedId || !visibleInboxItems.some((item) => item.goal.id === inboxSelectedId)) {
      const first = visibleInboxItems[0];
      setInboxSelectedId(first.goal.id);
      setInboxFocusCommentId(first.source === "comment" ? first.commentId : null);
    }
  }, [visibleInboxItems, inboxSelectedId, inboxMobileOpen]);

  const selectedGoal = useMemo(() => (selectedId ? goalsById.get(selectedId) ?? null : null), [selectedId, goalsById]);

  const issueGroups = useMemo(
    () => computeIssueGroups(allGoals, scope, filters, openGoalIds, quickAddGroup, (g) => goalOwner(g.id).hostId, issueOptions, liveSessions, nowMs),
    [allGoals, scope, filters, openGoalIds, quickAddGroup, issueOptions, liveSessions, nowMs],
  );

  const displayedIds = useMemo(() => getDisplayedIssueIds(issueGroups, collapsedGroups), [issueGroups, collapsedGroups]);
  const activeSelectedIds = useMemo(() => {
    return displayedIds.filter((id) => selectedIds.has(id));
  }, [displayedIds, selectedIds]);
  const isSelecting = activeSelectedIds.length > 0 || (isMobile && manualSelectMode);

  const visibleIssueList = useMemo(
    () => displayedIds.map((id) => goalsById.get(id)).filter((g): g is Goal => Boolean(g)),
    [displayedIds, goalsById],
  );

  const issuePrevNext = useMemo(() => {
    if (!selectedGoal) return undefined;
    const idx = visibleIssueList.findIndex((g) => g.id === selectedGoal.id);
    if (idx < 0) return undefined;
    return {
      index: idx,
      total: visibleIssueList.length,
      onPrev: idx > 0 ? () => setSelectedId(visibleIssueList[idx - 1].id) : undefined,
      onNext: idx < visibleIssueList.length - 1 ? () => setSelectedId(visibleIssueList[idx + 1].id) : undefined,
    };
  }, [selectedGoal, visibleIssueList]);

  const hostLabelMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of trackerHosts) map.set(h.hostId, h.label);
    return map;
  }, [trackerHosts]);

  const closeAllPopovers = useCallback(() => {
    setInboxOverflowOpen(false);
    setInboxDetailMenuOpen(false);
  }, []);

  const openNewIssueQuickAdd = useCallback(
    (groupStatus: GoalStatus = "todo") => {
      setView("issues");
      setSelectedId(null);
      closeAllPopovers();
      setConfirmDeleteInbox(false);
      setConfirmBatchDelete(false);
      setManualSelectMode(false);
      if (scope === "archived") setScope("all");
      setCollapsedGroups((prev) => ({ ...prev, [groupStatus]: false, ungrouped: false, "quick-add": false }));
      setQuickAddGroup(groupStatus);
      setQuickTitle("");
      setQuickHostId(filters.hostId ?? null);
    },
    [closeAllPopovers, scope, filters.hostId],
  );

  const handleClosePopovers = useCallback(() => {
    if (inboxOverflowOpen) return setInboxOverflowOpen(false);
    if (inboxDetailMenuOpen) return setInboxDetailMenuOpen(false);
    if (confirmDeleteInbox) return setConfirmDeleteInbox(false);
    if (confirmBatchDelete) return setConfirmBatchDelete(false);
    if (quickAddGroup) {
      setQuickAddGroup(null);
      setQuickTitle("");
      return;
    }
    if (activeSelectedIds.length > 0 || manualSelectMode) {
      setSelectedIds(new Set());
      setSelectionAnchorId(null);
      setManualSelectMode(false);
    }
  }, [
    inboxOverflowOpen,
    inboxDetailMenuOpen,
    confirmDeleteInbox,
    confirmBatchDelete,
    quickAddGroup,
    activeSelectedIds.length,
    manualSelectMode,
  ]);

  useWebEscapeKey(
    Boolean(
      inboxOverflowOpen ||
        inboxDetailMenuOpen ||
        confirmDeleteInbox ||
        confirmBatchDelete ||
        quickAddGroup ||
        activeSelectedIds.length > 0 ||
        manualSelectMode,
    ),
    handleClosePopovers,
  );

  // Actions
  const handleSwitchView = useCallback((nextView: "inbox" | "issues" | "resources") => {
    setView(nextView);
    setInboxOverflowOpen(false);
    setInboxDetailMenuOpen(false);
    setConfirmDeleteInbox(false);
    setConfirmBatchDelete(false);
    setManualSelectMode(false);
    if (nextView === "inbox") {
      setInboxMobileOpen(false);
    }
  }, []);

  const handleToggleRowSelection = useCallback(
    (goalId: string, mods: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => {
      setConfirmBatchDelete(false);
      if (mods.shiftKey && selectionAnchorId) {
        const next = computeRangeSelection(displayedIds, [...selectedIds], selectionAnchorId, goalId, true);
        setSelectedIds(new Set(next));
        return;
      }
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(goalId)) next.delete(goalId);
        else next.add(goalId);
        return next;
      });
      setSelectionAnchorId(goalId);
    },
    [displayedIds, selectedIds, selectionAnchorId],
  );

  const handleRowPress = useCallback(
    (goalId: string, event: unknown) => {
      const mods = extractEventModifiers(event);
      if (mods.shiftKey || mods.metaKey || mods.ctrlKey) {
        handleToggleRowSelection(goalId, mods);
        return;
      }
      setSelectedId(goalId);
    },
    [handleToggleRowSelection],
  );

  const handleBatchComplete = useCallback(async () => {
    const targets = activeSelectedIds.filter((id) => {
      const g = goalsById.get(id);
      return g && !g.archivedAt && g.status !== "done";
    });
    if (targets.length === 0) {
      setSelectedIds(new Set());
      setManualSelectMode(false);
      return;
    }
    setBatchBusy(true);
    try {
      await Promise.all(targets.map((id) => patchGoal({ id, status: "done" })));
      setSelectedIds(new Set());
      setSelectionAnchorId(null);
      setManualSelectMode(false);
      toast.show(`已完成 ${targets.length} 项 Issue`, { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批量完成失败");
    } finally {
      setBatchBusy(false);
    }
  }, [activeSelectedIds, goalsById, patchGoal, toast]);

  const batchAllArchived = useMemo(
    () => activeSelectedIds.length > 0 && activeSelectedIds.every((id) => Boolean(goalsById.get(id)?.archivedAt)),
    [activeSelectedIds, goalsById],
  );

  const handleBatchArchiveToggle = useCallback(async () => {
    const shouldArchive = !batchAllArchived;
    const targets = activeSelectedIds.filter((id) => {
      const g = goalsById.get(id);
      return g && (shouldArchive ? !g.archivedAt : Boolean(g.archivedAt));
    });
    if (targets.length === 0) {
      setSelectedIds(new Set());
      setManualSelectMode(false);
      return;
    }
    setBatchBusy(true);
    try {
      await Promise.all(targets.map((id) => archiveGoal(id, shouldArchive)));
      setSelectedIds(new Set());
      setSelectionAnchorId(null);
      setManualSelectMode(false);
      toast.show(`${shouldArchive ? "已归档" : "已恢复"} ${targets.length} 项 Issue`, { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批量归档失败");
    } finally {
      setBatchBusy(false);
    }
  }, [activeSelectedIds, batchAllArchived, goalsById, archiveGoal, toast]);

  const handleBatchDeleteConfirm = useCallback(async () => {
    if (activeSelectedIds.length === 0) return;
    setBatchBusy(true);
    try {
      const depthOf = (id: string): number => {
        let d = 0;
        let cur = goalsById.get(id)?.parentId ?? null;
        while (cur && d < 20) {
          d += 1;
          cur = goalsById.get(cur)?.parentId ?? null;
        }
        return d;
      };
      const ordered = [...activeSelectedIds].sort((a, b) => depthOf(b) - depthOf(a));
      for (const id of ordered) {
        if (!goalsById.has(id)) continue;
        await removeGoal(id);
      }
      setSelectedIds(new Set());
      setSelectionAnchorId(null);
      setConfirmBatchDelete(false);
      setManualSelectMode(false);
      toast.show(`已删除 ${ordered.length} 项 Issue`, { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "批量删除失败");
    } finally {
      setBatchBusy(false);
    }
  }, [activeSelectedIds, goalsById, removeGoal, toast]);

  const handleSubmitQuickAdd = useCallback(
    async (groupStatus: GoalStatus) => {
      const parsed = parseQuickGoalInput(quickTitle);
      if (!parsed.title) return;
      const targetHost = quickHostId ?? filters.hostId ?? createHostId;
      try {
        const nextSnap = await saveGoal(
          {
            title: parsed.title,
            description: "",
            status: groupStatus,
            labels: parsed.labels,
          },
          targetHost,
        );
        setQuickTitle("");
        setQuickAddGroup(null);
        if (scope === "archived") setScope("all");
        const created = [...nextSnap.goals]
          .filter((g) => g.title === parsed.title)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        toast.show(`已创建 ${created?.identifier ? `${created.identifier} ` : ""}${parsed.title}`, { variant: "success" });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "创建 Issue 失败");
      }
    },
    [quickTitle, quickHostId, filters.hostId, createHostId, saveGoal, scope, toast],
  );

  const handleBatchDismissInbox = useCallback(async () => {
    const persisted = visibleInboxItems.filter((item) => item.source === "comment");
    setInboxOverflowOpen(false);
    if (persisted.length === 0) {
      toast.show("当前仅剩会话审批/中断/验收状态项，请在对应 Issue 中处理。", { variant: "info" });
      return;
    }
    try {
      await Promise.all(
        persisted.map((item) => resolveAttention(item.goal.id, item.commentId, "dismiss")),
      );
      toast.show(`已已知/归档 ${persisted.length} 条评论提醒`, { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略提醒失败");
    }
  }, [visibleInboxItems, resolveAttention, toast]);

  const handleAddSubGoal = useCallback(
    async (parentId: string, title: string, description = "") => {
      const parentHost = goalOwner(parentId).hostId;
      const parsed = parseQuickGoalInput(title);
      if (!parsed.title) return;
      await saveGoal(
        {
          title: parsed.title,
          description,
          status: "todo",
          parentId,
          labels: parsed.labels,
        },
        parentHost,
      );
    },
    [saveGoal],
  );

  // Consistent GoalDetail wrapper across Inbox & Issues
  const renderGoalDetail = (
    goal: Goal,
    opts: {
      embeddedInInbox: boolean;
      showProps: boolean;
      focusCommentId: string | null;
      backLabel: string;
      prevNext?: { index: number; total: number; onPrev?: () => void; onNext?: () => void };
      onBack?: () => void;
      onToggleProps?: () => void;
    },
  ) => (
    <GoalDetail
      goal={goal}
      allGoals={allGoals}
      liveSessions={liveSessions}
      hosts={hostsInfo}
      radar={radar}
      selfHostId={host.id}
      nowMs={nowMs}
      busy={busy || batchBusy}
      compact={opts.embeddedInInbox ? detailCompactInbox : detailCompactStandalone}
      colors={colors}
      palette={palette}
      showProps={opts.showProps}
      embeddedInInbox={opts.embeddedInInbox}
      focusCommentId={opts.focusCommentId}
      backLabel={opts.backLabel}
      prevNext={opts.prevNext}
      onBack={opts.onBack}
      onToggleProps={opts.onToggleProps}
      onSelectGoal={(id) => {
        if (opts.embeddedInInbox) {
          const inInbox = visibleInboxItems.some((x) => x.goal.id === id);
          if (inInbox) {
            setInboxSelectedId(id);
            setInboxFocusCommentId(null);
          } else {
            setView("issues");
            setSelectedId(id);
          }
        } else {
          setSelectedId(id);
        }
      }}
      onPatchGoal={async (patch) => {
        await patchGoal(patch);
      }}
      onArchiveGoal={async (id, archived) => {
        await archiveGoal(id, archived);
      }}
      onRemoveGoal={async (id, cascade) => {
        await removeGoal(id, cascade);
        if (selectedId === id) setSelectedId(null);
        if (inboxSelectedId === id) setInboxSelectedId(null);
        if (!isDesktopTwoPane) setInboxMobileOpen(false);
      }}
      onAddSubGoal={handleAddSubGoal}
      onBindSession={async (input) => {
        await bindSession(input);
      }}
      onUnbindSession={async (goalId, agentId, serverId) => {
        await unbindSession(goalId, agentId, serverId);
      }}
      onApprovePermission={async (serverId, agentId, requestId) => {
        await approvePermission(goal.id, serverId, agentId, requestId);
      }}
      onResumeSession={async (goalId, serverId, agentId, prompt) => {
        await resumeSession(goalId, serverId, agentId, prompt);
      }}
      onDispatchSession={async (goalId, serverId, provider) => {
        await dispatchSession({ goalId, serverId, provider });
      }}
      onRefreshSessions={() => {
        void refreshSessionsQuietly();
      }}
      onOpenSession={(serverId, agentId) => openGoalSession(navigation, serverId, agentId)}
      onLoadTimeline={listTimeline}
      onAddComment={addComment}
      onResolveAttention={async (goalId, entryId, action, resolution) => {
        await resolveAttention(goalId, entryId, action, resolution);
      }}
      onDeleteComment={deleteComment}
    />
  );

  if ((loading && !snapshot) || (!paramGoalKey && selectedView === null && settings.status === "loading")) {
    return (
      <View style={{ flex: 1, backgroundColor: palette.surface, alignItems: "center", justifyContent: "center", padding: 24, gap: 10 }}>
        <Loading />
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>加载目标队列...</Text>
      </View>
    );
  }

  // Shared Issue Row Renderer (keeps visual order 1-to-1 with getDisplayedIssueIds)
  const renderIssueRow = (g: Goal) => {
    const isRowSelected = selectedIds.has(g.id);
    const isRowHovered = hoveredRowId === g.id;
    const showCheckbox = isSelecting || isRowSelected || isRowHovered;
    const sessions = pickPrimarySessions(g, liveSessions);
    const hasCapsulePermission = sessions.some((s) => s.status === "permission");
    const hasCapsuleError = sessions.some((s) => s.status === "error");
    const hint = rowAttentionHint(g, liveSessions, radar, hasCapsulePermission, hasCapsuleError);
    const childGoals = getChildren(allGoals, g.id, false);
    const childDone = childGoals.filter((c) => c.status === "done").length;
    const due = formatDueShort(g.dueAt, g.status, nowMs);
    const dateText = due ? due.label : formatShortRelativeTime(g.updatedAt, nowMs);
    const dateColor = due?.overdue ? colors.statusDanger : due?.dueSoon ? colors.statusWarning : colors.foregroundMuted;
    const parentGoal = g.parentId ? goalsById.get(g.parentId) ?? null : null;

    const hintColor = hint
      ? hint.tone === "success"
        ? colors.statusSuccess
        : hint.tone === "warning"
          ? colors.statusWarning
          : hint.tone === "accent"
            ? colors.accent
            : colors.statusDanger
      : colors.foregroundMuted;

    if (isMobile) {
      return (
        <Pressable
          key={g.id}
          onLongPress={() => {
            setManualSelectMode(true);
            handleToggleRowSelection(g.id, { shiftKey: false, metaKey: false, ctrlKey: false });
          }}
          onPress={(e) => {
            if (isSelecting) {
              handleToggleRowSelection(g.id, { shiftKey: false, metaKey: false, ctrlKey: false });
            } else {
              handleRowPress(g.id, e);
            }
          }}
          style={({ pressed }) => ({
            position: "relative",
            minHeight: 62,
            paddingLeft: 14,
            paddingRight: 14,
            paddingVertical: 10,
            borderBottomWidth: hairline(),
            borderBottomColor: palette.border,
            backgroundColor: isRowSelected ? palette.selected : pressed ? palette.hover : "transparent",
            flexDirection: "row",
            alignItems: "flex-start",
            gap: 8,
            opacity: g.archivedAt ? 0.55 : 1,
          })}
        >
          {isSelecting ? (
            <View style={{ width: 22, paddingTop: 2, alignItems: "center" }}>
              <RowCheckbox
                checked={isRowSelected}
                visible
                accessibilityLabel={`选择 ${g.identifier || g.title}`}
                colors={colors}
                palette={palette}
                onPress={(mods) => handleToggleRowSelection(g.id, mods)}
              />
            </View>
          ) : null}

          <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
            {/* Line 1: 2-line title + date */}
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
              <Text
                numberOfLines={2}
                style={{
                  flex: 1,
                  fontSize: 14,
                  lineHeight: 20,
                  fontWeight: "500",
                  color: g.status === "done" ? palette.textMuted : colors.foreground,
                  textDecorationLine: g.status === "done" ? "line-through" : "none",
                }}
              >
                {g.title}
              </Text>
              <Text
                style={{
                  fontSize: 11.5,
                  fontFamily: MONO_FONT,
                  color: dateColor,
                  opacity: due ? 1 : 0.72,
                  marginTop: 3,
                }}
              >
                {dateText}
              </Text>
            </View>

            {/* Line 2: G-x + WorkingCapsule + attention hint + sub-issues + comments + labels */}
            <View
              style={{
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 6,
              }}
            >
              <IssuePriorityPicker goal={g} busy={busy} compact colors={colors} palette={palette} onPatchGoal={patchGoal} />
              {g.identifier ? (
                <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: palette.textMuted }}>{g.identifier}</Text>
              ) : null}

              {sessions.length > 0 ? (
                <WorkingCapsule
                  goal={g}
                  liveSessions={liveSessions}
                  compact
                  colors={colors}
                  palette={palette}
                  onPress={() => {
                    const first = sessions[0];
                    if (first) openGoalSession(navigation, first.bound.serverId, first.bound.agentId);
                  }}
                />
              ) : null}

              {hint ? (
                <Text style={{ fontSize: 11.5, fontWeight: "500", color: hintColor }}>
                  {hint.text}
                </Text>
              ) : null}

              {childGoals.length > 0 ? (
                <View
                  style={{
                    height: 21,
                    paddingHorizontal: 7,
                    borderRadius: 999,
                    borderWidth: hairline(),
                    borderColor: palette.border,
                    backgroundColor: palette.surface,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <StatusRing status={childDone === childGoals.length ? "done" : "todo"} size={11} colors={colors} />
                  <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                    {childDone}/{childGoals.length}
                  </Text>
                </View>
              ) : null}

              {g.commentCount > 0 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                  <Icon name="MessageSquare" size={11.5} color={palette.textMuted} />
                  <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: palette.textMuted }}>{g.commentCount}</Text>
                </View>
              ) : null}

              {g.labels.slice(0, 2).map((lbl) => {
                const activeLbl = filters.label === lbl;
                return (
                  <Pressable
                    key={lbl}
                    onPress={(e) => {
                      e.stopPropagation?.();
                      setFilters((f) => ({ ...f, label: f.label === lbl ? null : lbl }));
                    }}
                    style={{
                      height: 21,
                      paddingHorizontal: 8,
                      borderRadius: 999,
                      borderWidth: hairline(),
                      borderColor: activeLbl ? palette.accentBorder : palette.border,
                      backgroundColor: activeLbl ? palette.accentSoft : palette.surface,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: labelDotColor(lbl, colors) }} />
                    <Text numberOfLines={1} style={{ fontSize: 11.5, color: activeLbl ? colors.accent : colors.foregroundMuted, maxWidth: 84 }}>
                      {lbl}
                    </Text>
                  </Pressable>
                );
              })}

              {parentGoal ? (
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: palette.textMuted, maxWidth: 150 }}>
                  › {parentGoal.title}
                </Text>
              ) : null}
            </View>
          </View>
        </Pressable>
      );
    }

    return (
        <Pressable
          key={g.id}
          onHoverIn={() => setHoveredRowId(g.id)}
          onHoverOut={() => setHoveredRowId((prev) => (prev === g.id ? null : prev))}
          onPress={(e) => handleRowPress(g.id, e)}
          style={({ pressed }) => ({
            height: 42,
            paddingLeft: 16,
            paddingRight: 18,
            borderBottomWidth: hairline(),
            borderBottomColor: palette.border,
            backgroundColor: isRowSelected
              ? palette.selected
              : pressed || isRowHovered
                ? palette.hover
                : "transparent",
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            opacity: g.archivedAt ? 0.55 : 1,
          })}
        >
          {/* Left Cluster (HTML .issue-left) */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 9, flex: 1, minWidth: 0 }}>
            <RowCheckbox
              checked={isRowSelected}
              visible={showCheckbox}
              accessibilityLabel={`选择 ${g.identifier || g.title}`}
              colors={colors}
              palette={palette}
              onPress={(mods) => handleToggleRowSelection(g.id, mods)}
            />

            <IssuePriorityPicker goal={g} busy={busy} compact={false} colors={colors} palette={palette} onPatchGoal={patchGoal} />
            <Text style={{ minWidth: 34, fontSize: 12, fontFamily: MONO_FONT, color: palette.textMuted }}>
              {g.identifier || "—"}
            </Text>

            <Text
              numberOfLines={1}
              style={{
                fontSize: 13,
                fontWeight: "500",
                color: g.status === "done" ? palette.textMuted : colors.foreground,
                textDecorationLine: g.status === "done" ? "line-through" : "none",
                flexShrink: 1,
              }}
            >
              {g.title}
            </Text>

            {g.commentCount > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                <Icon name="MessageSquare" size={11} color={palette.textMuted} />
                <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: palette.textMuted }}>{g.commentCount}</Text>
              </View>
            ) : null}

            {parentGoal ? (
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: palette.textMuted, flexShrink: 2 }}>
                › {parentGoal.title}
              </Text>
            ) : null}
          </View>

          {/* Right Cluster (HTML .issue-right) */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 10, flexShrink: 0 }}>
            {childGoals.length > 0 && !compact ? (
              <View
                style={{
                  height: 22,
                  paddingHorizontal: 7,
                  borderRadius: 999,
                  borderWidth: hairline(),
                  borderColor: palette.border,
                  backgroundColor: palette.surface,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <StatusRing status={childDone === childGoals.length ? "done" : "todo"} size={11} colors={colors} />
                <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                  {childDone}/{childGoals.length}
                </Text>
              </View>
            ) : null}

            {!compact
              ? g.labels.slice(0, 2).map((lbl) => {
                  const activeLbl = filters.label === lbl;
                  return (
                    <Pressable
                      key={lbl}
                      onPress={(e) => {
                        e.stopPropagation?.();
                        setFilters((f) => ({ ...f, label: f.label === lbl ? null : lbl }));
                      }}
                      style={{
                        height: 21,
                        paddingHorizontal: 8,
                        borderRadius: 999,
                        borderWidth: hairline(),
                        borderColor: activeLbl ? palette.accentBorder : palette.border,
                        backgroundColor: activeLbl ? palette.accentSoft : palette.surface,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                      }}
                    >
                      <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: labelDotColor(lbl, colors) }} />
                      <Text numberOfLines={1} style={{ fontSize: 11.5, color: activeLbl ? colors.accent : colors.foregroundMuted, maxWidth: 84 }}>
                        {lbl}
                      </Text>
                    </Pressable>
                  );
                })
              : null}

            {hint && !compact ? (
              <Text style={{ fontSize: 11.5, fontWeight: "500", color: hintColor }}>
                {hint.text}
              </Text>
            ) : null}

            {sessions.length > 0 ? (
              <WorkingCapsule
                goal={g}
                liveSessions={liveSessions}
                colors={colors}
                palette={palette}
                onPress={() => {
                  const first = sessions[0];
                  if (first) openGoalSession(navigation, first.bound.serverId, first.bound.agentId);
                }}
              />
            ) : null}

            <Text
              style={{
                minWidth: 56,
                textAlign: "right",
                fontSize: 12,
                color: dateColor,
              }}
            >
              {due ? dateText : ""}
            </Text>
          </View>
        </Pressable>
    );
  };

  const renderQuickAddHostChip = () => {
    const writable = trackerHosts.filter((h) => Boolean(h.client));
    if (writable.length <= 1) return null;
    const activeHost = quickHostId ?? filters.hostId ?? createHostId;
    return (
      <Pressable
        onPress={() => {
          const idx = writable.findIndex((h) => h.hostId === activeHost);
          const next = writable[(idx + 1) % writable.length];
          if (next) setQuickHostId(next.hostId);
        }}
        style={{
          height: 24,
          paddingHorizontal: 8,
          borderRadius: 6,
          backgroundColor: palette.surface,
          borderWidth: hairline(),
          borderColor: palette.border,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
        }}
      >
        <Icon name="Server" size={11} color={palette.textMuted} />
        <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
          {hostLabelMap.get(activeHost) ?? host.label}
        </Text>
      </Pressable>
    );
  };

  const renderActiveFilters = (current: IssueFilters, onChange: (next: IssueFilters) => void) => {
    const chips = [
      ...(current.onlyAttention ? [{ key: "onlyAttention", label: "待我处理", cleared: false }] : []),
      ...(current.hostId ? [{ key: "hostId", label: `@${hostLabelMap.get(current.hostId) ?? current.hostId}`, cleared: null }] : []),
      ...(current.label ? [{ key: "label", label: `#${current.label}`, cleared: null }] : []),
      ...(current.statuses?.length ? [{ key: "statuses", label: current.statuses.map((status) => STATUS_META[status].label).join(" / "), cleared: [] }] : []),
      ...(current.priorities?.length ? [{ key: "priorities", label: `优先级：${current.priorities.map((priority) => ISSUE_PRIORITIES.find((item) => item.value === priority)?.label).join(" / ")}`, cleared: [] }] : []),
      ...(current.provider ? [{ key: "provider", label: current.provider, cleared: null }] : []),
      ...(current.relation ? [{ key: "relation", label: { root: "顶层 Issue", child: "子 issue", dependencies: "有前置依赖" }[current.relation], cleared: null }] : []),
      ...(current.due ? [{ key: "due", label: { overdue: "已逾期", week: "未来一周", none: "无截止时间" }[current.due], cleared: null }] : []),
    ];
    return chips.map(({ key, label, cleared }) => <FilterChip key={key} label={label}
      onClear={() => onChange({ ...current, [key]: cleared })} colors={colors} palette={palette} />);
  };

  // ---------------------------------------------------------------------------
  // 0) Resources & Historical Utilization View (M2)
  // ---------------------------------------------------------------------------
  if (view === "resources") {
    return (
      <View style={{ flex: 1, backgroundColor: palette.surface }}>
        <View
          style={{
            height: isMobile ? 48 : 44,
            paddingLeft: 12,
            paddingRight: 12,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            borderBottomWidth: hairline(),
            borderBottomColor: palette.border,
          }}
        >
          <ModeSwitch view={view} unreadCount={allInboxItems.length} compact={isNarrowPhone} onChange={handleSwitchView} colors={colors} palette={palette} />
        </View>
        <ResourcesScreen goals={allGoals} colors={colors} palette={palette} />
      </View>
    );
  }

  // ---------------------------------------------------------------------------
  // 1) Inbox Two-Pane View
  // ---------------------------------------------------------------------------
  if (view === "inbox") {
    if (!isDesktopTwoPane && inboxMobileOpen && activeInboxItem) {
      return (
        <View style={{ flex: 1, backgroundColor: palette.surface }}>
          {renderGoalDetail(activeInboxItem.goal, {
            embeddedInInbox: false,
            showProps: inboxShowProps,
            focusCommentId: inboxFocusCommentId ?? (activeInboxItem.source === "comment" ? activeInboxItem.commentId : null),
            backLabel: "Inbox",
            onBack: () => setInboxMobileOpen(false),
            onToggleProps: () => setInboxShowProps((v) => !v),
          })}
        </View>
      );
    }

    const inboxActiveGoal = activeInboxItem?.goal ?? null;
    const anyInboxPopoverOpen = inboxOverflowOpen || inboxDetailMenuOpen;

    return (
      <View style={{ flex: 1, backgroundColor: palette.surface, flexDirection: "row", position: "relative" }}>
        {anyInboxPopoverOpen ? (
          <Pressable
            onPress={closeAllPopovers}
            accessibilityLabel="关闭弹窗"
            style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 90 }}
          />
        ) : null}

        {/* Left Inbox Feed */}
        <View
          style={{
            width: isDesktopTwoPane ? inboxPaneWidth : "100%",
            borderRightWidth: isDesktopTwoPane ? hairline() : 0,
            borderRightColor: palette.border,
            backgroundColor: palette.surface,
            position: "relative",
            zIndex: inboxOverflowOpen ? 100 : 10,
          }}
        >
          {inboxOverflowOpen ? (
            <Pressable
              onPress={closeAllPopovers}
              accessibilityLabel="关闭弹窗"
              style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 95 }}
            />
          ) : null}

          {/* Header */}
          <View
            style={{
              height: isMobile ? 48 : 44,
              paddingLeft: 12,
              paddingRight: 12,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              borderBottomWidth: hairline(),
              borderBottomColor: palette.border,
              zIndex: 20,
            }}
          >
            <ModeSwitch view={view} unreadCount={allInboxItems.length} compact={isNarrowPhone} onChange={handleSwitchView} colors={colors} palette={palette} />
            <View style={{ flexDirection: "row", alignItems: "center", gap: isMobile ? 6 : 3 }}>
              <IssueViewControls inbox goals={allGoals} liveSessions={liveSessions} hosts={trackerHosts}
                filters={inboxFilters} onFiltersChange={setInboxFilters} options={inboxOptions} onOptionsChange={setInboxOptions}
                kind={inboxKindFilter} onKindChange={setInboxKindFilter} colors={colors} palette={palette} />
              <Pressable
                onPress={() => {
                  setInboxOverflowOpen((v) => !v);
                  setInboxDetailMenuOpen(false);
                }}
                accessibilityLabel="更多 Inbox 操作"
                style={({ pressed }) => ({
                  width: isMobile ? 32 : 28,
                  height: isMobile ? 32 : 28,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: inboxOverflowOpen ? palette.active : pressed ? palette.hover : "transparent",
                })}
              >
                <Icon name="MoreHorizontal" size={14} color={inboxOverflowOpen ? colors.foreground : colors.foregroundMuted} />
              </Pressable>
              {!isDesktopTwoPane ? (
                <Pressable
                  onPress={() => openNewIssueQuickAdd("todo")}
                  accessibilityLabel="新建 Issue"
                  style={({ pressed }) => ({
                    width: isNarrowPhone ? 32 : undefined,
                    height: isNarrowPhone ? 32 : 30,
                    paddingHorizontal: isNarrowPhone ? 0 : 10,
                    borderRadius: 6,
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                    backgroundColor: pressed ? palette.hover : palette.surface,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                  })}
                >
                  <Icon name="Plus" size={13} color={colors.foreground} />
                  {!isNarrowPhone ? (
                    <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foreground }}>New issue</Text>
                  ) : null}
                </Pressable>
              ) : null}
            </View>
          </View>

          <ResourceStrip onOpenResources={() => handleSwitchView("resources")} colors={colors} palette={palette} />
          <ResourceProposalsBanner colors={colors} palette={palette} />

          {inboxOverflowOpen ? (
            <View style={[popoverContainerStyle(palette), { top: isMobile ? 50 : 44, right: 10, minWidth: 186 }]}>
              <Pressable
                onPress={() => void handleBatchDismissInbox()}
                style={({ pressed }) => ({
                  height: isMobile ? 32 : 28,
                  paddingHorizontal: 8,
                  borderRadius: 5,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  backgroundColor: pressed ? palette.hover : "transparent",
                })}
              >
                <Icon name="Check" size={13} color={colors.foreground} />
                <Text style={{ fontSize: 12.5, color: colors.foreground }}>清空全部已知评论提醒</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setInboxOverflowOpen(false);
                  void refreshSessions();
                }}
                style={({ pressed }) => ({
                  height: isMobile ? 32 : 28,
                  paddingHorizontal: 8,
                  borderRadius: 5,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  backgroundColor: pressed ? palette.hover : "transparent",
                })}
              >
                <Icon name="RefreshCw" size={13} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 12.5, color: colors.foreground }}>刷新会话与状态</Text>
              </Pressable>
            </View>
          ) : null}

          {error ? (
            <View style={{ margin: 12, padding: 10, borderRadius: 8, backgroundColor: palette.dangerSoft, borderWidth: hairline(), borderColor: palette.dangerBorder }}>
              <Text style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>
            </View>
          ) : null}

          {hasIssueFilters(inboxFilters) || inboxKindFilter !== "all" ? (
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0, borderBottomWidth: hairline(), borderBottomColor: palette.border }}
              contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 6, gap: 6, alignItems: "center" }}>
              {renderActiveFilters(inboxFilters, setInboxFilters)}
              {inboxKindFilter !== "all" ? <FilterChip label={inboxKindFilter === "human" ? "评论与待验收" : "审批与运行异常"} onClear={() => setInboxKindFilter("all")} colors={colors} palette={palette} /> : null}
            </ScrollView>
          ) : null}

          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingVertical: 6 }}>
            {visibleInboxItems.length === 0 ? (
              <View style={{ paddingHorizontal: 22, paddingVertical: 48, alignItems: "center", gap: 10 }}>
                <Icon name="Inbox" size={26} color={palette.textMuted} />
                <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>{allInboxItems.length ? "没有符合筛选条件的提醒" : "Inbox 已清空"}</Text>
                <Text style={{ fontSize: 12.5, color: palette.textMuted, textAlign: "center", lineHeight: 18 }}>
                  {allInboxItems.length ? "调整筛选或显示选项，查看其他待处理事项。" : "当前没有需要你回复、审批或验收的事项。"}
                </Text>
                {allInboxItems.length ? <ActionBtn label="重置筛选与显示" colors={colors} palette={palette} onPress={() => {
                  setInboxFilters({ onlyAttention: false, hostId: null, label: null }); setInboxKindFilter("all"); setInboxOptions(DEFAULT_INBOX_VIEW);
                }} /> : null}
                <ActionBtn label="浏览 Issues 列表" variant="outline" colors={colors} palette={palette} onPress={() => handleSwitchView("issues")} />
              </View>
            ) : (
              inboxGroups.map((group) => <View key={group.id}>
                {group.label ? <View style={{ paddingHorizontal: 18, paddingVertical: 9, backgroundColor: palette.groupBg, flexDirection: "row", gap: 8 }}>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>{group.label}</Text>
                  <Text style={{ color: palette.textMuted, fontSize: 12 }}>{group.items.length}</Text>
                </View> : null}
                {group.items.map((item) => {
                const isSelected = activeInboxItem?.goal.id === item.goal.id;
                const badgeTone = attentionBadgeColor(item.kind, colors);
                const itemProvider =
                  item.author.provider ||
                  (item.source === "live" && item.serverId && item.agentId
                    ? liveSessions[`${item.serverId}:${item.agentId}`]?.provider
                    : undefined);

                return (
                  <Pressable
                    key={item.key}
                    onPress={() => {
                      setInboxSelectedId(item.goal.id);
                      setInboxFocusCommentId(item.source === "comment" ? item.commentId : null);
                      setInboxDetailMenuOpen(false);
                      setConfirmDeleteInbox(false);
                      if (!isDesktopTwoPane) setInboxMobileOpen(true);
                    }}
                    style={({ pressed }) => ({
                      minHeight: isMobile ? 60 : undefined,
                      marginHorizontal: 8,
                      marginVertical: 2,
                      paddingHorizontal: 10,
                      paddingVertical: isMobile ? 11 : 9,
                      borderRadius: 7,
                      backgroundColor: isSelected ? palette.active : pressed ? palette.hover : "transparent",
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 9,
                    })}
                  >
                    <View
                      style={{
                        width: 22,
                        height: 22,
                        alignItems: "center",
                        justifyContent: "center",
                        flexShrink: 0,
                        marginTop: 1,
                      }}
                    >
                      {itemProvider ? (
                        <ProviderBadge provider={itemProvider} size={20} showDot={false} dimIdle={false} colors={colors} palette={palette} />
                      ) : (
                        <View
                          style={{
                            width: 22,
                            height: 22,
                            borderRadius: 999,
                            backgroundColor: item.author.kind === "agent" ? palette.accentSoft : palette.active,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <Text
                            style={{
                              fontSize: 10.5,
                              fontWeight: "600",
                              color: item.author.kind === "agent" ? colors.accent : colors.foregroundMuted,
                            }}
                          >
                            {item.author.label.slice(0, 1)}
                          </Text>
                        </View>
                      )}
                    </View>

                    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            fontSize: isMobile ? 14 : 13,
                            fontWeight: "600",
                            color: colors.foreground,
                          }}
                        >
                          {item.goal.title}
                        </Text>
                        <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: palette.textMuted }}>
                          {formatShortRelativeTime(item.createdAt, nowMs)}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <Text numberOfLines={1} style={{ flex: 1, fontSize: isMobile ? 12.5 : 12, color: palette.textMuted }}>
                          <Text style={{ color: badgeTone, fontWeight: "500" }}>{attentionPrefixText(item)}</Text>
                          {" · "}
                          {stripMarkdownPreview(item.snippet)}
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          {item.goal.identifier ? (
                            <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: palette.textMuted }}>
                              {item.goal.identifier}
                            </Text>
                          ) : null}
                          <Icon icon={getIssuePriority(item.goal.priority).icon} size={12} color={colors.foregroundMuted} />
                          <StatusRing status={item.goal.status} size={12} colors={colors} />
                        </View>
                      </View>
                    </View>
                  </Pressable>
                );
              })}</View>)
            )}
          </ScrollView>
        </View>

        {/* Right Detail Pane on Desktop */}
        {isDesktopTwoPane ? (
          <View
            style={{
              flex: 1,
              minWidth: 0,
              backgroundColor: palette.surface,
              position: "relative",
              zIndex: inboxDetailMenuOpen ? 100 : 10,
            }}
          >
            {inboxDetailMenuOpen ? (
              <Pressable
                onPress={closeAllPopovers}
                accessibilityLabel="关闭弹窗"
                style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 95 }}
              />
            ) : null}
            <View
              style={{
                height: 44,
                paddingLeft: 18,
                paddingRight: 18,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                borderBottomWidth: hairline(),
                borderBottomColor: palette.border,
                zIndex: 20,
              }}
            >
              {inboxActiveGoal ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                    {inboxActiveGoal.title}
                  </Text>
                  <Pressable
                    onPress={() => {
                      setInboxDetailMenuOpen((v) => !v);
                          setInboxOverflowOpen(false);
                    }}
                    accessibilityLabel="Issue 快捷菜单"
                    style={({ pressed }) => ({
                      width: 28,
                      height: 28,
                      borderRadius: 6,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: inboxDetailMenuOpen ? palette.active : pressed ? palette.hover : "transparent",
                    })}
                  >
                    <Icon name="MoreHorizontal" size={14} color={inboxDetailMenuOpen ? colors.foreground : colors.foregroundMuted} />
                  </Pressable>
                </View>
              ) : (
                <Text style={{ fontSize: 13, color: palette.textMuted }}>Inbox</Text>
              )}

              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {inboxActiveGoal ? (
                  <>
                    <Pressable
                      onPress={() => {
                        const text = `${inboxActiveGoal.identifier ? `${inboxActiveGoal.identifier} ` : ""}${inboxActiveGoal.title}`;
                        void copyText(text).then(
                          () => toast.show("已复制目标路径", { variant: "success" }),
                          (err) => toast.error(err instanceof Error ? err.message : "复制失败"),
                        );
                      }}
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
                    <Pressable
                      onPress={() => {
                        const idText = inboxActiveGoal.identifier || goalOwner(inboxActiveGoal.id).id;
                        void copyText(idText).then(
                          () => toast.show(`已复制 ${idText}`, { variant: "success" }),
                          (err) => toast.error(err instanceof Error ? err.message : "复制失败"),
                        );
                      }}
                      accessibilityLabel="复制 Issue 编号"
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
                    <Pressable
                      onPress={() => setInboxShowProps((v) => !v)}
                      accessibilityLabel="切换右侧属性栏"
                      style={({ pressed }) => ({
                        width: 28,
                        height: 28,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: inboxShowProps ? palette.active : pressed ? palette.hover : "transparent",
                      })}
                    >
                      <Icon name="PanelRight" size={14} color={inboxShowProps ? colors.foreground : colors.foregroundMuted} />
                    </Pressable>
                  </>
                ) : null}

                <Pressable
                  onPress={() => void refreshSessions()}
                  accessibilityLabel="刷新"
                  style={({ pressed }) => ({
                    width: 28,
                    height: 28,
                    borderRadius: 6,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: pressed ? palette.hover : "transparent",
                  })}
                >
                  <Icon name="RefreshCw" size={13.5} color={colors.foregroundMuted} />
                </Pressable>
                <Pressable
                  onPress={() => openNewIssueQuickAdd("todo")}
                  style={({ pressed }) => ({
                    height: 28,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                    backgroundColor: pressed ? palette.hover : palette.surface,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                  })}
                >
                  <Icon name="Plus" size={13} color={colors.foreground} />
                  <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground }}>New issue</Text>
                </Pressable>
              </View>
            </View>

            {inboxDetailMenuOpen && inboxActiveGoal ? (
              <View style={[popoverContainerStyle(palette), { top: 44, left: 18, minWidth: 196 }]}>
                <Pressable
                  onPress={() => {
                    setInboxDetailMenuOpen(false);
                    setView("issues");
                    setSelectedId(inboxActiveGoal.id);
                  }}
                  style={({ pressed }) => ({
                    height: 28,
                    paddingHorizontal: 8,
                    borderRadius: 5,
                    justifyContent: "center",
                    backgroundColor: pressed ? palette.hover : "transparent",
                  })}
                >
                  <Text style={{ fontSize: 12.5, color: colors.foreground }}>在 Issues 中打开</Text>
                </Pressable>
                {inboxActiveGoal.identifier ? (
                  <Pressable
                    onPress={() => {
                      setInboxDetailMenuOpen(false);
                      void copyText(inboxActiveGoal.identifier!).then(
                        () => toast.show(`已复制 ${inboxActiveGoal.identifier}`, { variant: "success" }),
                        (err) => toast.error(err instanceof Error ? err.message : "复制失败"),
                      );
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
                    setInboxDetailMenuOpen(false);
                    void archiveGoal(inboxActiveGoal.id, !inboxActiveGoal.archivedAt);
                  }}
                  style={({ pressed }) => ({
                    height: 28,
                    paddingHorizontal: 8,
                    borderRadius: 5,
                    justifyContent: "center",
                    backgroundColor: pressed ? palette.hover : "transparent",
                  })}
                >
                  <Text style={{ fontSize: 12.5, color: colors.foreground }}>{inboxActiveGoal.archivedAt ? "恢复目标" : "归档目标"}</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    setInboxDetailMenuOpen(false);
                    setConfirmDeleteInbox(true);
                  }}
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

            {confirmDeleteInbox && inboxActiveGoal ? (
              <View
                style={{
                  marginHorizontal: 18,
                  marginTop: 8,
                  paddingHorizontal: 12,
                  paddingVertical: 9,
                  borderRadius: 8,
                  backgroundColor: palette.dangerSoft,
                  borderWidth: hairline(),
                  borderColor: palette.dangerBorder,
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 10,
                }}
              >
                <Text style={{ fontSize: 12, color: colors.statusDanger, flex: 1 }}>
                  确认永久删除 {inboxActiveGoal.identifier ? `${inboxActiveGoal.identifier} ` : ""}「{inboxActiveGoal.title}」？
                </Text>
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <ActionBtn label="取消" variant="ghost" size="xs" colors={colors} palette={palette} onPress={() => setConfirmDeleteInbox(false)} />
                  <ActionBtn
                    label="确认删除"
                    variant="danger"
                    size="xs"
                    colors={colors}
                    palette={palette}
                    onPress={() => {
                      const targetId = inboxActiveGoal.id;
                      setConfirmDeleteInbox(false);
                      void removeGoal(targetId);
                    }}
                  />
                </View>
              </View>
            ) : null}

            {inboxActiveGoal ? (
              <View style={{ flex: 1, minHeight: 0 }}>
                {renderGoalDetail(inboxActiveGoal, {
                  embeddedInInbox: true,
                  showProps: inboxShowProps,
                  focusCommentId:
                    inboxFocusCommentId ?? (activeInboxItem?.source === "comment" ? activeInboxItem.commentId : null),
                  backLabel: "Inbox",
                })}
              </View>
            ) : (
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 12 }}>
                <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>所有 @我 消息已处理完成</Text>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <ActionBtn label="查看全部 Issues" variant="outline" colors={colors} palette={palette} onPress={() => handleSwitchView("issues")} />
                </View>
              </View>
            )}
          </View>
        ) : null}
      </View>
    );
  }

  // ---------------------------------------------------------------------------
  // 2) Issues Detail View (full canvas)
  // ---------------------------------------------------------------------------
  if (selectedGoal) {
    return (
      <View style={{ flex: 1, backgroundColor: palette.surface }}>
        {renderGoalDetail(selectedGoal, {
          embeddedInInbox: false,
          showProps: issueDetailShowProps,
          focusCommentId: null,
          backLabel: "Issues",
          prevNext: issuePrevNext,
          onBack: () => setSelectedId(null),
          onToggleProps: () => setIssueDetailShowProps((v) => !v),
        })}
      </View>
    );
  }

  // ---------------------------------------------------------------------------
  // 3) Issues List View
  // ---------------------------------------------------------------------------
  const hasNonDefaultFilter =
    scope === "archived" || hasIssueFilters(filters);

  return (
    <View style={{ flex: 1, backgroundColor: palette.surface, position: "relative" }}>


      <View
        style={{
          height: isMobile ? 48 : 44,
          paddingLeft: 12,
          paddingRight: isMobile ? 12 : 18,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: isMobile ? 6 : 10,
          borderBottomWidth: hairline(),
          borderBottomColor: palette.border,
          zIndex: 20,
        }}
      >
        {isSelecting && isMobile ? (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Pressable
                onPress={() => {
                  setSelectedIds(new Set());
                  setSelectionAnchorId(null);
                  setConfirmBatchDelete(false);
                  setManualSelectMode(false);
                }}
                style={{ minHeight: 34, paddingHorizontal: 6, justifyContent: "center" }}
              >
                <Text style={{ fontSize: 13, fontWeight: "500", color: colors.foregroundMuted }}>取消</Text>
              </Pressable>
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>
                已选 <Text style={{ fontFamily: MONO_FONT }}>{activeSelectedIds.length}</Text> 项
              </Text>
            </View>
            <Pressable
              disabled={displayedIds.length === 0}
              onPress={() => {
                if (activeSelectedIds.length === displayedIds.length && displayedIds.length > 0) {
                  setSelectedIds(new Set());
                  setSelectionAnchorId(null);
                } else {
                  setSelectedIds(new Set(displayedIds));
                  setSelectionAnchorId(displayedIds[0] ?? null);
                }
              }}
              style={{ minHeight: 34, paddingHorizontal: 8, justifyContent: "center" }}
            >
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accent }}>
                {activeSelectedIds.length === displayedIds.length && displayedIds.length > 0 ? "取消全选" : "全选"}
              </Text>
            </Pressable>
          </>
        ) : (
          <>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
              <ModeSwitch
                view={view}
                unreadCount={allInboxItems.length}
                compact={isNarrowPhone}
                onChange={handleSwitchView}
                colors={colors}
                palette={palette}
              />

            </View>

            {isSelecting ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foregroundMuted }}>
                  已选 <Text style={{ fontFamily: MONO_FONT }}>{activeSelectedIds.length}</Text> 项
                </Text>
                {activeSelectedIds.length < displayedIds.length ? (
                  <Pressable
                    onPress={() => {
                      setSelectedIds(new Set(displayedIds));
                      setSelectionAnchorId(displayedIds[0] ?? null);
                    }}
                    style={{ height: 24, paddingHorizontal: 7, justifyContent: "center" }}
                  >
                    <Text style={{ fontSize: 12, color: colors.foregroundMuted, fontWeight: "500" }}>全选</Text>
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={() => {
                    setSelectedIds(new Set());
                    setSelectionAnchorId(null);
                    setConfirmBatchDelete(false);
                    setManualSelectMode(false);
                  }}
                  style={{ height: 24, paddingHorizontal: 7, justifyContent: "center" }}
                >
                  <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>取消</Text>
                </Pressable>

                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    borderRadius: 7,
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                    backgroundColor: palette.surface,
                    overflow: "hidden",
                  }}
                >
                  <Pressable
                    disabled={batchBusy || busy}
                    onPress={() => void handleBatchComplete()}
                    style={({ pressed }) => ({
                      height: 28,
                      paddingHorizontal: 11,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      backgroundColor: pressed ? palette.hover : "transparent",
                    })}
                  >
                    <Icon name="Check" size={12} color={colors.foreground} />
                    <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground }}>完成</Text>
                  </Pressable>
                  <View style={{ width: hairline(), height: 28, backgroundColor: palette.border }} />
                  <Pressable
                    disabled={batchBusy || busy}
                    onPress={() => void handleBatchArchiveToggle()}
                    style={({ pressed }) => ({
                      height: 28,
                      paddingHorizontal: 11,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      backgroundColor: pressed ? palette.hover : "transparent",
                    })}
                  >
                    <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground }}>
                      {batchAllArchived ? "恢复" : "归档"}
                    </Text>
                  </Pressable>
                  <View style={{ width: hairline(), height: 28, backgroundColor: palette.border }} />
                  <Pressable
                    disabled={batchBusy || busy}
                    onPress={() => setConfirmBatchDelete((v) => !v)}
                    style={({ pressed }) => ({
                      height: 28,
                      paddingHorizontal: 11,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      backgroundColor: confirmBatchDelete || pressed ? palette.dangerSoft : "transparent",
                    })}
                  >
                    <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.statusDanger }}>删除</Text>
                  </Pressable>
                </View>
              </View>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: isMobile ? 4 : 6 }}>
                {isMobile ? (
                  <Pressable
                    onPress={() => setManualSelectMode(true)}
                    accessibilityLabel="批量选择"
                    style={({ pressed }) => ({
                      width: 30,
                      height: 30,
                      borderRadius: 6,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: pressed ? palette.hover : "transparent",
                    })}
                  >
                    <Icon name="ListChecks" size={14} color={colors.foregroundMuted} />
                  </Pressable>
                ) : null}
                <IssueViewControls goals={allGoals} liveSessions={liveSessions} hosts={trackerHosts}
                  filters={filters} onFiltersChange={setFilters} options={issueOptions} onOptionsChange={setIssueOptions}
                  scope={scope === "archived" ? "archived" : "all"} onScopeChange={setScope} colors={colors} palette={palette} />
                <Pressable
                  onPress={() => void refreshSessions()}
                  accessibilityLabel="刷新会话"
                  style={({ pressed }) => ({
                    width: isMobile ? 30 : 28,
                    height: isMobile ? 30 : 28,
                    borderRadius: 6,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: pressed ? palette.hover : "transparent",
                  })}
                >
                  <Icon name="RefreshCw" size={13.5} color={colors.foregroundMuted} />
                </Pressable>
                <Pressable
                  onPress={() => openNewIssueQuickAdd("todo")}
                  accessibilityLabel="新建 Issue"
                  style={({ pressed }) => ({
                    width: isMobile && isNarrowPhone ? 30 : undefined,
                    height: isMobile ? 30 : 28,
                    paddingHorizontal: isMobile && isNarrowPhone ? 0 : 10,
                    borderRadius: 6,
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                    backgroundColor: pressed ? palette.hover : palette.surface,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 5,
                  })}
                >
                  <Icon name="Plus" size={13} color={colors.foreground} />
                  {!(isMobile && isNarrowPhone) ? (
                    <Text style={{ fontSize: 12.5, fontWeight: "500", color: colors.foreground }}>
                      {isMobile ? "新建" : "New issue"}
                    </Text>
                  ) : null}
                </Pressable>
              </View>
            )}
          </>
        )}
      </View>

      <ResourceStrip onOpenResources={() => handleSwitchView("resources")} colors={colors} palette={palette} />

      {hasNonDefaultFilter && !isSelecting ? (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}
          style={{ flexGrow: 0, borderBottomWidth: hairline(), borderBottomColor: palette.border }}
          contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 6, gap: 6, alignItems: "center" }}>
          {scope === "archived" ? <FilterChip label="已归档" onClear={() => setScope("all")} colors={colors} palette={palette} /> : null}
          {renderActiveFilters(filters, setFilters)}
        </ScrollView>
      ) : null}

      {confirmBatchDelete && activeSelectedIds.length > 0 && !isMobile ? (
        <View
          style={{
            marginHorizontal: 18,
            marginTop: 8,
            paddingHorizontal: 12,
            paddingVertical: 9,
            borderRadius: 8,
            backgroundColor: palette.dangerSoft,
            borderWidth: hairline(),
            borderColor: palette.dangerBorder,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
          }}
        >
          <Text style={{ fontSize: 12, color: colors.statusDanger, flex: 1 }}>
            确认永久删除已选的 {activeSelectedIds.length} 项 Issue？该操作不可撤销。
          </Text>
          <View style={{ flexDirection: "row", gap: 6 }}>
            <ActionBtn label="取消" variant="ghost" size="xs" colors={colors} palette={palette} onPress={() => setConfirmBatchDelete(false)} />
            <ActionBtn
              label="确认删除"
              variant="danger"
              size="xs"
              disabled={batchBusy}
              colors={colors}
              palette={palette}
              onPress={() => void handleBatchDeleteConfirm()}
            />
          </View>
        </View>
      ) : null}

      {error ? (
        <View style={{ marginHorizontal: isMobile ? 12 : 18, marginTop: 8, padding: 10, borderRadius: 8, backgroundColor: palette.dangerSoft, borderWidth: hairline(), borderColor: palette.dangerBorder }}>
          <Text style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>
        </View>
      ) : null}

      <ScrollView style={{ flex: 1 }}>
        {issueGroups.length === 0 ? (
          <View style={{ paddingHorizontal: 24, paddingVertical: 56, alignItems: "center", gap: 10 }}>
            <Text style={{ fontSize: 13, color: palette.textMuted, textAlign: "center" }}>
              {hasNonDefaultFilter ? "当前筛选条件下没有目标。重置筛选或点击右上角 + New issue 新建。" : "暂无目标。点击右上角 + New issue 新建。"}
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {hasNonDefaultFilter ? (
                <ActionBtn
                  label="重置筛选"
                  variant="outline"
                  colors={colors}
                  palette={palette}
                  onPress={() => {
                    setScope("all");
                    setFilters({ onlyAttention: false, hostId: null, label: null });
                  }}
                />
              ) : null}
              <ActionBtn label="+ New issue" variant="outline" colors={colors} palette={palette} onPress={() => openNewIssueQuickAdd("todo")} />
            </View>
          </View>
        ) : (
          issueGroups.map((group) => {
            const isCollapsed = Boolean(collapsedGroups[group.id]);
            const statusGroup = group.status ?? null;

            return (
              <View key={group.id}>
                <View
                  style={{
                    height: isMobile ? 38 : 36,
                    paddingLeft: isMobile ? 14 : 18,
                    paddingRight: isMobile ? 14 : 18,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    backgroundColor: palette.groupBg,
                    borderBottomWidth: hairline(),
                    borderBottomColor: palette.border,
                  }}
                >
                  <Pressable
                    onPress={() => setCollapsedGroups((prev) => ({ ...prev, [group.id]: !isCollapsed }))}
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}
                  >
                    <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={12.5} color={palette.textMuted} />
                    {statusGroup ? (
                      <StatusRing status={statusGroup} size={14} colors={colors} />
                    ) : (
                      <Icon name="Archive" size={13} color={palette.textMuted} />
                    )}
                    <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>{group.label}</Text>
                    <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: palette.textMuted }}>
                      {group.items.length}
                    </Text>
                  </Pressable>
                  {statusGroup ? (
                    <Pressable
                      onPress={() => {
                        setCollapsedGroups((prev) => ({ ...prev, [statusGroup]: false }));
                        setQuickAddGroup((prev) => (prev === statusGroup ? null : statusGroup));
                        setQuickTitle("");
                      }}
                      accessibilityLabel={`在 ${group.label} 中快速新建`}
                      style={({ pressed }) => ({
                        width: isMobile ? 30 : 28,
                        height: isMobile ? 30 : 28,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: quickAddGroup === statusGroup ? palette.active : pressed ? palette.hover : "transparent",
                      })}
                    >
                      <Icon name="Plus" size={14} color={quickAddGroup === statusGroup ? colors.foreground : colors.foregroundMuted} />
                    </Pressable>
                  ) : null}
                </View>

                {statusGroup && quickAddGroup === statusGroup ? (
                  isMobile ? (
                    <View
                      style={{
                        paddingHorizontal: 14,
                        paddingVertical: 10,
                        borderBottomWidth: hairline(),
                        borderBottomColor: palette.border,
                        backgroundColor: palette.subtle,
                        gap: 8,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <StatusRing status={statusGroup} size={14} colors={colors} />
                        <TextInput
                          autoFocus
                          value={quickTitle}
                          onChangeText={setQuickTitle}
                          onSubmitEditing={() => void handleSubmitQuickAdd(statusGroup)}
                          placeholder="输入目标标题（可用 #标签，如：修复缓存 #bug），回车创建…"
                          placeholderTextColor={palette.textMuted}
                          style={[
                            {
                              flex: 1,
                              minHeight: 34,
                              fontSize: 13.5,
                              color: colors.foreground,
                              paddingVertical: 4,
                              backgroundColor: "transparent",
                            },
                            borderlessInputStyle(),
                          ]}
                        />
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          {renderQuickAddHostChip()}
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <ActionBtn
                            label="取消"
                            variant="ghost"
                            size="xs"
                            colors={colors}
                            palette={palette}
                            onPress={() => {
                              setQuickAddGroup(null);
                              setQuickTitle("");
                            }}
                          />
                          <ActionBtn
                            label="创建"
                            variant="primary"
                            size="xs"
                            disabled={busy || !parseQuickGoalInput(quickTitle).title}
                            colors={colors}
                            palette={palette}
                            onPress={() => void handleSubmitQuickAdd(statusGroup)}
                          />
                        </View>
                      </View>
                    </View>
                  ) : (
                    <View
                      style={{
                        height: 40,
                        paddingLeft: 42,
                        paddingRight: 18,
                        borderBottomWidth: hairline(),
                        borderBottomColor: palette.border,
                        backgroundColor: palette.subtle,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <StatusRing status={statusGroup} size={14} colors={colors} />
                      <TextInput
                        autoFocus
                        value={quickTitle}
                        onChangeText={setQuickTitle}
                        onSubmitEditing={() => void handleSubmitQuickAdd(statusGroup)}
                        placeholder="输入目标标题（可用 #标签，如：修复缓存 #bug），回车创建…"
                        placeholderTextColor={palette.textMuted}
                        style={[
                          {
                            flex: 1,
                            fontSize: 13,
                            color: colors.foreground,
                            paddingVertical: 4,
                            backgroundColor: "transparent",
                          },
                          borderlessInputStyle(),
                        ]}
                      />
                      {renderQuickAddHostChip()}
                      <ActionBtn
                        label="创建"
                        variant="primary"
                        size="xs"
                        disabled={busy || !parseQuickGoalInput(quickTitle).title}
                        colors={colors}
                        palette={palette}
                        onPress={() => void handleSubmitQuickAdd(statusGroup)}
                      />
                      <ActionBtn
                        label="取消"
                        variant="ghost"
                        size="xs"
                        colors={colors}
                        palette={palette}
                        onPress={() => {
                          setQuickAddGroup(null);
                          setQuickTitle("");
                        }}
                      />
                    </View>
                  )
                ) : null}

                {!isCollapsed
                  ? group.items.map((goal) => renderIssueRow(goal))
                  : null}
              </View>
            );
          })
        )}


      </ScrollView>

      {isMobile && isSelecting ? (
        <View
          style={{
            borderTopWidth: hairline(),
            borderTopColor: palette.borderStrong,
            backgroundColor: palette.surface,
          }}
        >
          {confirmBatchDelete && activeSelectedIds.length > 0 ? (
            <View
              style={{
                paddingHorizontal: 12,
                paddingVertical: 9,
                backgroundColor: palette.dangerSoft,
                borderBottomWidth: hairline(),
                borderBottomColor: palette.dangerBorder,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 12, color: colors.statusDanger, flex: 1 }}>
                确认永久删除 {activeSelectedIds.length} 项 Issue？
              </Text>
              <View style={{ flexDirection: "row", gap: 6 }}>
                <ActionBtn label="取消" variant="ghost" size="xs" colors={colors} palette={palette} onPress={() => setConfirmBatchDelete(false)} />
                <ActionBtn
                  label="确认删除"
                  variant="danger"
                  size="xs"
                  disabled={batchBusy}
                  colors={colors}
                  palette={palette}
                  onPress={() => void handleBatchDeleteConfirm()}
                />
              </View>
            </View>
          ) : null}
          <View
            style={{
              paddingHorizontal: 12,
              paddingVertical: 8,
              flexDirection: "row",
              gap: 8,
            }}
          >
            <Pressable
              disabled={activeSelectedIds.length === 0 || batchBusy || busy}
              onPress={() => void handleBatchComplete()}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 40,
                borderRadius: 8,
                borderWidth: hairline(),
                borderColor: palette.borderStrong,
                backgroundColor: pressed ? palette.elevated : palette.canvas,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                opacity: activeSelectedIds.length === 0 || batchBusy || busy ? 0.45 : 1,
              })}
            >
              <Icon name="Check" size={14} color={colors.statusSuccess} />
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>完成</Text>
            </Pressable>
            <Pressable
              disabled={activeSelectedIds.length === 0 || batchBusy || busy}
              onPress={() => void handleBatchArchiveToggle()}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 40,
                borderRadius: 8,
                borderWidth: hairline(),
                borderColor: palette.borderStrong,
                backgroundColor: pressed ? palette.elevated : palette.canvas,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                opacity: activeSelectedIds.length === 0 || batchBusy || busy ? 0.45 : 1,
              })}
            >
              <Icon name={batchAllArchived ? "ArchiveRestore" : "Archive"} size={14} color={colors.foregroundMuted} />
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>
                {batchAllArchived ? "恢复" : "归档"}
              </Text>
            </Pressable>
            <Pressable
              disabled={activeSelectedIds.length === 0 || batchBusy || busy}
              onPress={() => setConfirmBatchDelete((v) => !v)}
              style={({ pressed }) => ({
                flex: 1,
                minHeight: 40,
                borderRadius: 8,
                borderWidth: hairline(),
                borderColor: confirmBatchDelete ? palette.dangerBorder : palette.borderStrong,
                backgroundColor: confirmBatchDelete || pressed ? palette.dangerSoft : palette.canvas,
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "center",
                gap: 5,
                opacity: activeSelectedIds.length === 0 || batchBusy || busy ? 0.45 : 1,
              })}
            >
              <Icon name="Trash2" size={14} color={colors.statusDanger} />
              <Text style={{ fontSize: 13, fontWeight: "600", color: colors.statusDanger }}>删除</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}
