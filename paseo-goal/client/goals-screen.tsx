import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, useWindowDimensions, View } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { copyText, Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { Goal, GoalStatus, LiveSession } from "../shared/contracts";
import { evaluateGoalRadar, formatDueShort, getChildren, type GoalHealth } from "../shared/health";
import { parseQuickGoalInput } from "../shared/labels";
import { goalKey, goalOwner } from "./fleet-store";
import { useFleetGoalTracker } from "./fleet-tracker";
import { GoalDetail } from "./goal-detail";
import { resolveGoalDrop, type GoalDropResult } from "./goal-drag";
import { GoalDragTarget } from "./goal-drag-target";
import { useLiveClock } from "./goal-store";
import {
  buildInboxItems,
  computeIssueGroups,
  computeRangeSelection,
  getDisplayedIssueIds,
  getGoalOpenAttentions,
  pickPrimarySessions,
  resolveViewportMode,
  type InboxItem,
  type IssueFilters,
  type IssueScope,
} from "./linear-view-model";
import { ActionBtn, LiveDot, ModeSwitch, MONO_FONT, ProviderBadge, RowCheckbox, StatusRing, WorkingCapsule } from "./primitives";
import { openGoalSession } from "./session-navigation";
import { buildPalette, formatShortRelativeTime, hairline, labelDotColor, STATUS_META, type Colors, type GoalPalette } from "./theme";
import { extractEventModifiers, useWebEscapeKey } from "./web";

type InboxKindFilter = "all" | "human" | "runtime";

const SCOPE_LABELS: Record<IssueScope, string> = {
  active: "Active",
  all: "All issues",
  archived: "Archived",
};

function attentionPrefixText(item: InboxItem): string {
  switch (item.kind) {
    case "review":
      return "[待验收]";
    case "question":
      return "[@我 待回复]";
    case "permission":
      return "[待审批]";
    case "session_stopped":
      return "[会话已停]";
  }
}

function attentionBadgeColor(kind: InboxItem["kind"], colors: Colors): string {
  switch (kind) {
    case "review":
      return colors.accent;
    case "question":
      return colors.statusDanger;
    case "permission":
      return colors.statusWarning;
    case "session_stopped":
      return colors.statusDanger;
  }
}

function rowAttentionHint(
  goal: Goal,
  liveSessions: Readonly<Record<string, LiveSession>>,
  radar: ReadonlyMap<string, GoalHealth>,
  hasCapsulePermission: boolean,
): { text: string; tone: "danger" | "warning" | "accent" } | null {
  const items = getGoalOpenAttentions(goal, liveSessions, radar);
  if (items.length === 0) return null;
  const top = items[0];
  if (top.kind === "permission" && hasCapsulePermission) return null;
  if (top.kind === "review") return { text: "待验收", tone: "accent" };
  if (top.kind === "question") return { text: "@我 待回复", tone: "danger" };
  if (top.kind === "permission") return { text: "待审批", tone: "warning" };
  return { text: "会话已停", tone: "danger" };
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
      onPress={onClear}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        height: 24,
        paddingHorizontal: 8,
        borderRadius: 6,
        backgroundColor: pressed ? palette.elevated : palette.surface,
        borderWidth: hairline(),
        borderColor: palette.borderStrong,
      })}
    >
      <Text numberOfLines={1} style={{ fontSize: 11.5, fontWeight: "500", color: colors.foreground, maxWidth: 160 }}>
        {label}
      </Text>
      <Icon name="X" size={11} color={colors.foregroundMuted} />
    </Pressable>
  );
}

export function GoalsScreen({ theme, layout, navigation, params, host }: PluginScreenProps) {
  const colors = theme.colors;
  const palette = useMemo(() => buildPalette(colors), [colors]);
  const toast = useToast();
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

  const [view, setView] = useState<"inbox" | "issues">(paramGoalKey ? "issues" : "inbox");
  const [selectedId, setSelectedId] = useState<string | null>(paramGoalKey);

  // Inbox state
  const [inboxSelectedId, setInboxSelectedId] = useState<string | null>(null);
  const [inboxFocusCommentId, setInboxFocusCommentId] = useState<string | null>(null);
  const [inboxMobileOpen, setInboxMobileOpen] = useState(false);
  const [inboxShowProps, setInboxShowProps] = useState(() => !isMobile);
  const [issueDetailShowProps, setIssueDetailShowProps] = useState(() => !isMobile);
  const [inboxKindFilter, setInboxKindFilter] = useState<InboxKindFilter>("all");
  const [inboxFilterMenuOpen, setInboxFilterMenuOpen] = useState(false);
  const [inboxOverflowOpen, setInboxOverflowOpen] = useState(false);
  const [inboxDetailMenuOpen, setInboxDetailMenuOpen] = useState(false);
  const [confirmDeleteInbox, setConfirmDeleteInbox] = useState(false);

  // Issues list state
  const [scope, setScope] = useState<IssueScope>("active");
  const [filters, setFilters] = useState<IssueFilters>({ onlyAttention: false, hostId: null, label: null });
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);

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

  // Quick-add & create composer state
  const [quickAddGroup, setQuickAddGroup] = useState<GoalStatus | null>(null);
  const [quickTitle, setQuickTitle] = useState("");
  const [createComposerOpen, setCreateComposerOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState("");
  const [createDesc, setCreateDesc] = useState("");
  const [createStatus, setCreateStatus] = useState<GoalStatus>("todo");
  const [createHostIdChoice, setCreateHostIdChoice] = useState<string | null>(null);

  // Drag-and-drop state
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ goalId: string | null; dependency: boolean } | null>(null);
  const [dragFeedback, setDragFeedback] = useState<string | null>(null);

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
          view === "inbox" ||
          allGoals.some(
            (g) => !g.archivedAt && (g.status === "in_progress" || g.status === "in_review" || g.tasks.length > 0),
          ) ||
          Object.values(liveSessions).some(
            (s) => s.status === "running" || s.status === "initializing" || s.attentionReason === "permission" || Boolean(s.pendingPermissionId),
          ),
      ),
    [selectedId, view, allGoals, liveSessions],
  );
  const nowMs = useLiveClock(hasLiveClockNeed);

  const radar = useMemo(() => evaluateGoalRadar(allGoals, liveSessions, nowMs), [allGoals, liveSessions, nowMs]);

  const allInboxItems = useMemo(() => buildInboxItems(allGoals, liveSessions, radar), [allGoals, liveSessions, radar]);
  const openGoalIds = useMemo(() => new Set(allInboxItems.map((item) => item.goal.id)), [allInboxItems]);

  const visibleInboxItems = useMemo(() => {
    if (inboxKindFilter === "all") return allInboxItems;
    if (inboxKindFilter === "human") {
      return allInboxItems.filter((item) => item.kind === "question" || item.kind === "review");
    }
    return allInboxItems.filter((item) => item.kind === "permission" || item.kind === "session_stopped");
  }, [allInboxItems, inboxKindFilter]);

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

  const availableLabels = useMemo(() => {
    const counts = new Map<string, number>();
    for (const g of allGoals) {
      for (const lbl of g.labels) {
        counts.set(lbl, (counts.get(lbl) ?? 0) + 1);
      }
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([label]) => label);
  }, [allGoals]);

  const issueGroups = useMemo(
    () => computeIssueGroups(allGoals, scope, filters, openGoalIds, quickAddGroup, (g) => goalOwner(g.id).hostId),
    [allGoals, scope, filters, openGoalIds, quickAddGroup],
  );

  const displayedIds = useMemo(() => getDisplayedIssueIds(issueGroups, collapsedGroups), [issueGroups, collapsedGroups]);
  const activeSelectedIds = useMemo(() => {
    const set = new Set(displayedIds);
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

  const handleClosePopovers = useCallback(() => {
    if (filterMenuOpen) return setFilterMenuOpen(false);
    if (inboxFilterMenuOpen) return setInboxFilterMenuOpen(false);
    if (inboxOverflowOpen) return setInboxOverflowOpen(false);
    if (inboxDetailMenuOpen) return setInboxDetailMenuOpen(false);
    if (confirmDeleteInbox) return setConfirmDeleteInbox(false);
    if (confirmBatchDelete) return setConfirmBatchDelete(false);
    if (createComposerOpen) return setCreateComposerOpen(false);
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
    filterMenuOpen,
    inboxFilterMenuOpen,
    inboxOverflowOpen,
    inboxDetailMenuOpen,
    confirmDeleteInbox,
    confirmBatchDelete,
    createComposerOpen,
    quickAddGroup,
    activeSelectedIds.length,
    manualSelectMode,
  ]);

  useWebEscapeKey(
    Boolean(
      filterMenuOpen ||
        inboxFilterMenuOpen ||
        inboxOverflowOpen ||
        inboxDetailMenuOpen ||
        confirmDeleteInbox ||
        confirmBatchDelete ||
        createComposerOpen ||
        quickAddGroup ||
        activeSelectedIds.length > 0 ||
        manualSelectMode,
    ),
    handleClosePopovers,
  );

  // Actions
  const handleSwitchView = useCallback((nextView: "inbox" | "issues") => {
    setView(nextView);
    setFilterMenuOpen(false);
    setInboxFilterMenuOpen(false);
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
      const targetHost = filters.hostId ?? createHostId;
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
        if (scope === "archived") setScope("active");
        const created = [...nextSnap.goals]
          .filter((g) => g.title === parsed.title)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
        toast.show(`已创建 ${created?.identifier ? `${created.identifier} ` : ""}${parsed.title}`, { variant: "success" });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "创建 Issue 失败");
      }
    },
    [quickTitle, filters.hostId, createHostId, saveGoal, scope, toast],
  );

  const handleSubmitCreateComposer = useCallback(async () => {
    const parsed = parseQuickGoalInput(createTitle);
    if (!parsed.title) return;
    const targetHost = createHostIdChoice ?? filters.hostId ?? createHostId;
    try {
      const nextSnap = await saveGoal(
        {
          title: parsed.title,
          description: createDesc.trim(),
          status: createStatus,
          labels: parsed.labels,
        },
        targetHost,
      );
      const created = [...nextSnap.goals]
        .filter((g) => g.title === parsed.title)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      setCreateComposerOpen(false);
      setCreateTitle("");
      setCreateDesc("");
      if (created) {
        const matched = goalKey(targetHost, created.id);
        setView("issues");
        setSelectedId(matched);
      }
      toast.show(`已创建 ${created?.identifier ? `${created.identifier} ` : ""}${parsed.title}`, { variant: "success" });
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "创建 Issue 失败");
    }
  }, [createTitle, createDesc, createStatus, createHostIdChoice, filters.hostId, createHostId, saveGoal, toast]);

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

  // Drag handlers for Issues rows
  const dragClearRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashDragFeedback = useCallback((msg: string) => {
    if (dragClearRef.current) clearTimeout(dragClearRef.current);
    setDragFeedback(msg);
    dragClearRef.current = setTimeout(() => setDragFeedback(null), 2600);
  }, []);

  const dragHandlers = useMemo(
    () => ({
      onStart: (goalId: string, _dependency: boolean) => {
        setDraggedId(goalId);
        setDropTarget(null);
      },
      onHover: (targetGoalId: string | null, dependency: boolean) => {
        if (!draggedId) return false;
        const res = resolveGoalDrop(allGoals, draggedId, targetGoalId, dependency);
        setDropTarget({ goalId: targetGoalId, dependency });
        return res.kind === "change";
      },
      onLeave: (targetGoalId: string | null) => {
        setDropTarget((prev) => (prev?.goalId === targetGoalId ? null : prev));
      },
      onEnd: () => {
        setDraggedId(null);
        setDropTarget(null);
      },
      onDrop: (targetGoalId: string | null, dependency: boolean) => {
        const src = draggedId;
        setDraggedId(null);
        setDropTarget(null);
        if (!src) return;
        const res: GoalDropResult = resolveGoalDrop(allGoals, src, targetGoalId, dependency);
        if (res.kind === "change") {
          void patchGoal(res.patch).then(
            () => flashDragFeedback(res.message),
            (err) => flashDragFeedback(err instanceof Error ? err.message : "移动失败"),
          );
        } else if (res.message) {
          flashDragFeedback(res.message);
        }
      },
    }),
    [allGoals, draggedId, patchGoal, flashDragFeedback],
  );

  const dropHighlight = (goalId: string | null): string | undefined => {
    if (!draggedId || !dropTarget || dropTarget.goalId !== goalId || draggedId === goalId) return undefined;
    const res = resolveGoalDrop(allGoals, draggedId, goalId, dropTarget.dependency);
    if (res.kind !== "change") return undefined;
    return dropTarget.dependency ? colors.statusWarning : colors.accent;
  };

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
      onOpenSession={(serverId, agentId) => openGoalSession(navigation, serverId, agentId)}
      onLoadTimeline={listTimeline}
      onAddComment={addComment}
      onResolveAttention={async (goalId, entryId, action, resolution) => {
        await resolveAttention(goalId, entryId, action, resolution);
      }}
      onDeleteComment={deleteComment}
    />
  );

  if (loading && !snapshot) {
    return (
      <View style={{ flex: 1, backgroundColor: palette.canvas, alignItems: "center", justifyContent: "center", padding: 24, gap: 10 }}>
        <Loading />
        <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>加载目标队列...</Text>
      </View>
    );
  }

  // Inline Create Composer
  const renderCreateComposer = () =>
    createComposerOpen ? (
      <View
        style={{
          marginHorizontal: isMobile ? 12 : 18,
          marginTop: 10,
          marginBottom: 4,
          padding: 12,
          borderRadius: 10,
          backgroundColor: palette.surface,
          borderWidth: hairline(),
          borderColor: palette.borderStrong,
          gap: 8,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <StatusRing status={createStatus} size={13} colors={colors} />
            <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>新建 Issue</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
            {(["todo", "in_progress"] as GoalStatus[]).map((st) => {
              const active = createStatus === st;
              return (
                <Pressable
                  key={st}
                  onPress={() => setCreateStatus(st)}
                  style={{
                    height: isMobile ? 28 : 22,
                    paddingHorizontal: isMobile ? 10 : 8,
                    borderRadius: 5,
                    justifyContent: "center",
                    backgroundColor: active ? palette.accentSoft : "transparent",
                    borderWidth: hairline(),
                    borderColor: active ? palette.accentBorder : palette.border,
                  }}
                >
                  <Text style={{ fontSize: 11, color: active ? colors.accent : colors.foregroundMuted, fontWeight: active ? "600" : "400" }}>
                    {STATUS_META[st].label}
                  </Text>
                </Pressable>
              );
            })}
            {trackerHosts.length > 1 ? (
              <Pressable
                onPress={() => {
                  const writable = trackerHosts.filter((h) => Boolean(h.client));
                  if (writable.length === 0) return;
                  const current = createHostIdChoice ?? filters.hostId ?? createHostId;
                  const idx = writable.findIndex((h) => h.hostId === current);
                  const next = writable[(idx + 1) % writable.length];
                  if (next) setCreateHostIdChoice(next.hostId);
                }}
                style={{
                  height: isMobile ? 28 : 22,
                  paddingHorizontal: isMobile ? 10 : 8,
                  borderRadius: 5,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  backgroundColor: palette.elevated,
                  borderWidth: hairline(),
                  borderColor: palette.border,
                }}
              >
                <Icon name="Server" size={11} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                  {hostLabelMap.get(createHostIdChoice ?? filters.hostId ?? createHostId) ?? host.label}
                </Text>
              </Pressable>
            ) : null}
          </View>
        </View>
        <TextInput
          autoFocus
          value={createTitle}
          onChangeText={setCreateTitle}
          onSubmitEditing={() => void handleSubmitCreateComposer()}
          placeholder="Issue 标题（支持 #标签，例如 修复 SSE 重连 #bug #高优）"
          placeholderTextColor={colors.foregroundMuted}
          style={{
            fontSize: 13.5,
            fontWeight: "500",
            color: colors.foreground,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 7,
            backgroundColor: palette.canvas,
            borderWidth: hairline(),
            borderColor: palette.borderStrong,
          }}
        />
        <TextInput
          multiline
          value={createDesc}
          onChangeText={setCreateDesc}
          placeholder="补充说明（可选 Markdown）"
          placeholderTextColor={colors.foregroundMuted}
          style={{
            fontSize: 12.5,
            color: colors.foreground,
            minHeight: 54,
            paddingHorizontal: 10,
            paddingVertical: 7,
            borderRadius: 7,
            backgroundColor: palette.canvas,
            borderWidth: hairline(),
            borderColor: palette.border,
            textAlignVertical: "top",
          }}
        />
        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
          <ActionBtn
            label="取消"
            variant="ghost"
            size="xs"
            colors={colors}
            palette={palette}
            onPress={() => {
              setCreateComposerOpen(false);
              setCreateTitle("");
              setCreateDesc("");
            }}
          />
          <ActionBtn
            label="创建"
            variant="primary"
            size="xs"
            disabled={busy || !parseQuickGoalInput(createTitle).title}
            colors={colors}
            palette={palette}
            onPress={() => void handleSubmitCreateComposer()}
          />
        </View>
      </View>
    ) : null;

  // Shared Issue Row Renderer (keeps visual order 1-to-1 with getDisplayedIssueIds)
  const renderIssueRow = (g: Goal, indented: boolean) => {
    const isRowSelected = selectedIds.has(g.id);
    const isRowHovered = hoveredRowId === g.id;
    const showCheckbox = isSelecting || isRowSelected || isRowHovered;
    const hasUnread = openGoalIds.has(g.id);
    const sessions = pickPrimarySessions(g, liveSessions);
    const hasCapsulePermission = sessions.some((s) => s.status === "permission");
    const hint = rowAttentionHint(g, liveSessions, radar, hasCapsulePermission);
    const childGoals = getChildren(allGoals, g.id, false);
    const childDone = childGoals.filter((c) => c.status === "done").length;
    const due = formatDueShort(g.dueAt, g.status, nowMs);
    const dateText = due ? due.label : formatShortRelativeTime(g.updatedAt, nowMs);
    const dateColor = due?.overdue ? colors.statusDanger : due?.dueSoon ? colors.statusWarning : colors.foregroundMuted;
    const parentGoal = !indented && g.parentId ? goalsById.get(g.parentId) ?? null : null;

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
            paddingLeft: indented ? 26 : 14,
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
          {indented ? (
            <View
              pointerEvents="none"
              style={{
                position: "absolute",
                left: 14,
                top: 10,
                bottom: 10,
                width: 2,
                borderRadius: 1,
                backgroundColor: palette.borderStrong,
              }}
            />
          ) : null}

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
            {/* Line 1: [red dot + StatusRing] + 2-line title + date */}
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 5, marginTop: 2.5 }}>
                {hasUnread ? <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: colors.statusDanger }} /> : null}
                <StatusRing status={g.status} size={15} colors={colors} />
              </View>
              <Text
                numberOfLines={2}
                style={{
                  flex: 1,
                  fontSize: 14,
                  lineHeight: 20,
                  fontWeight: "500",
                  color: g.status === "done" ? colors.foregroundMuted : colors.foreground,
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
                paddingLeft: hasUnread ? 31 : 23,
                flexDirection: "row",
                flexWrap: "wrap",
                alignItems: "center",
                gap: 6,
              }}
            >
              {g.identifier ? (
                <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>{g.identifier}</Text>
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
                <View
                  style={{
                    height: 20,
                    paddingHorizontal: 7,
                    borderRadius: 99,
                    backgroundColor:
                      hint.tone === "danger"
                        ? palette.dangerSoft
                        : hint.tone === "warning"
                          ? palette.warningSoft
                          : palette.accentSoft,
                    borderWidth: hairline(),
                    borderColor:
                      hint.tone === "danger"
                        ? palette.dangerBorder
                        : hint.tone === "warning"
                          ? palette.warningBorder
                          : palette.accentBorder,
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      fontSize: 10.5,
                      fontWeight: "600",
                      color:
                        hint.tone === "danger"
                          ? colors.statusDanger
                          : hint.tone === "warning"
                            ? colors.statusWarning
                            : colors.accent,
                    }}
                  >
                    {hint.text}
                  </Text>
                </View>
              ) : null}

              {childGoals.length > 0 ? (
                <View
                  style={{
                    height: 20,
                    paddingHorizontal: 6,
                    borderRadius: 99,
                    borderWidth: hairline(),
                    borderColor: palette.border,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                  }}
                >
                  <Icon name="GitBranch" size={10.5} color={colors.foregroundMuted} />
                  <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                    {childDone}/{childGoals.length}
                  </Text>
                </View>
              ) : null}

              {g.commentCount > 0 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                  <Icon name="MessageSquare" size={11.5} color={colors.foregroundMuted} />
                  <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>{g.commentCount}</Text>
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
                      borderRadius: 99,
                      borderWidth: hairline(),
                      borderColor: activeLbl ? palette.accentBorder : palette.border,
                      backgroundColor: activeLbl ? palette.accentSoft : palette.surface,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                    }}
                  >
                    <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: labelDotColor(lbl, colors) }} />
                    <Text numberOfLines={1} style={{ fontSize: 11, color: activeLbl ? colors.accent : colors.foregroundMuted, maxWidth: 84 }}>
                      {lbl}
                    </Text>
                  </Pressable>
                );
              })}

              {parentGoal ? (
                <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foregroundMuted, opacity: 0.72, maxWidth: 150 }}>
                  › {parentGoal.title}
                </Text>
              ) : null}
            </View>
          </View>
        </Pressable>
      );
    }

    return (
      <GoalDragTarget
        key={g.id}
        goalId={g.id}
        enabled={!busy && !g.archivedAt && !isSelecting}
        highlight={dropHighlight(g.id)}
        dragging={draggedId === g.id}
        {...dragHandlers}
      >
        <Pressable
          onHoverIn={() => setHoveredRowId(g.id)}
          onHoverOut={() => setHoveredRowId((prev) => (prev === g.id ? null : prev))}
          onPress={(e) => handleRowPress(g.id, e)}
          style={({ pressed }) => ({
            height: 42,
            paddingLeft: 8,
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
            gap: 6,
            opacity: g.archivedAt ? 0.55 : 1,
          })}
        >
          {/* Left rail Checkbox */}
          <View style={{ width: 22, alignItems: "center", justifyContent: "center" }}>
            <RowCheckbox
              checked={isRowSelected}
              visible={showCheckbox}
              accessibilityLabel={`选择 ${g.identifier || g.title}`}
              colors={colors}
              palette={palette}
              onPress={(mods) => handleToggleRowSelection(g.id, mods)}
            />
          </View>

          {/* Unread red dot gutter */}
          <View style={{ width: 10, alignItems: "center", justifyContent: "center" }}>
            {hasUnread ? <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: colors.statusDanger }} /> : null}
          </View>

          {/* Sub-issue indent if grouped under parent */}
          {indented ? (
            <View
              style={{
                width: 12,
                height: 18,
                borderLeftWidth: hairline(),
                borderBottomWidth: hairline(),
                borderColor: palette.borderStrong,
                marginRight: 2,
                marginTop: -6,
                borderBottomLeftRadius: 3,
              }}
            />
          ) : null}

          {/* Code (G-x) */}
          <Text style={{ minWidth: 42, fontSize: 12, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
            {g.identifier || "—"}
          </Text>

          {/* Non-clickable Read-only StatusRing */}
          <View style={{ marginRight: 2 }}>
            <StatusRing status={g.status} size={14} colors={colors} />
          </View>

          {/* Title + optional inline parent breadcrumb when parent is in another group */}
          <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Text
              numberOfLines={1}
              style={{
                fontSize: 13,
                fontWeight: "500",
                color: g.status === "done" ? colors.foregroundMuted : colors.foreground,
                flexShrink: 1,
              }}
            >
              {g.title}
            </Text>
            {parentGoal ? (
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foregroundMuted, opacity: 0.72, flexShrink: 2 }}>
                › {parentGoal.title}
              </Text>
            ) : null}
          </View>

          {/* Trailing metadata cluster */}
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexShrink: 0 }}>
            {g.commentCount > 0 ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
                <Icon name="MessageSquare" size={11.5} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>{g.commentCount}</Text>
              </View>
            ) : null}

            {childGoals.length > 0 && !compact ? (
              <View
                style={{
                  height: 20,
                  paddingHorizontal: 6,
                  borderRadius: 99,
                  borderWidth: hairline(),
                  borderColor: palette.border,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                }}
              >
                <Icon name="GitBranch" size={10.5} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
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
                        borderRadius: 99,
                        borderWidth: hairline(),
                        borderColor: activeLbl ? palette.accentBorder : palette.border,
                        backgroundColor: activeLbl ? palette.accentSoft : palette.surface,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                      }}
                    >
                      <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: labelDotColor(lbl, colors) }} />
                      <Text numberOfLines={1} style={{ fontSize: 11, color: activeLbl ? colors.accent : colors.foregroundMuted, maxWidth: 84 }}>
                        {lbl}
                      </Text>
                    </Pressable>
                  );
                })
              : null}

            {hint && !compact ? (
              <View
                style={{
                  height: 20,
                  paddingHorizontal: 7,
                  borderRadius: 99,
                  backgroundColor:
                    hint.tone === "danger"
                      ? palette.dangerSoft
                      : hint.tone === "warning"
                        ? palette.warningSoft
                        : palette.accentSoft,
                  borderWidth: hairline(),
                  borderColor:
                    hint.tone === "danger"
                      ? palette.dangerBorder
                      : hint.tone === "warning"
                        ? palette.warningBorder
                        : palette.accentBorder,
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    fontSize: 10.5,
                    fontWeight: "600",
                    color:
                      hint.tone === "danger"
                        ? colors.statusDanger
                        : hint.tone === "warning"
                          ? colors.statusWarning
                          : colors.accent,
                  }}
                >
                  {hint.text}
                </Text>
              </View>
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
                minWidth: 46,
                textAlign: "right",
                fontSize: 11.5,
                fontFamily: MONO_FONT,
                color: dateColor,
                opacity: due ? 1 : 0.72,
              }}
            >
              {dateText}
            </Text>
          </View>
        </Pressable>
      </GoalDragTarget>
    );
  };

  // ---------------------------------------------------------------------------
  // 1) Inbox Two-Pane View
  // ---------------------------------------------------------------------------
  if (view === "inbox") {
    if (!isDesktopTwoPane && inboxMobileOpen && activeInboxItem) {
      return (
        <View style={{ flex: 1, backgroundColor: palette.canvas }}>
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

    return (
      <View style={{ flex: 1, backgroundColor: palette.canvas, flexDirection: "row" }}>
        {/* Left Inbox Feed */}
        <View
          style={{
            width: isDesktopTwoPane ? inboxPaneWidth : "100%",
            borderRightWidth: isDesktopTwoPane ? hairline() : 0,
            borderRightColor: palette.border,
            backgroundColor: palette.canvas,
          }}
        >
          {/* Header */}
          <View
            style={{
              height: isMobile ? 48 : 44,
              paddingLeft: 12,
              paddingRight: isMobile ? 12 : 10,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              borderBottomWidth: hairline(),
              borderBottomColor: palette.border,
              zIndex: 20,
            }}
          >
            <ModeSwitch view={view} unreadCount={allInboxItems.length} compact={isNarrowPhone} onChange={handleSwitchView} colors={colors} palette={palette} />
            <View style={{ flexDirection: "row", alignItems: "center", gap: isMobile ? 6 : 4 }}>
              <Pressable
                onPress={() => {
                  setInboxFilterMenuOpen((v) => !v);
                  setInboxOverflowOpen(false);
                }}
                accessibilityLabel="筛选 Inbox"
                style={({ pressed }) => ({
                  width: isMobile ? 32 : 28,
                  height: isMobile ? 32 : 28,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor:
                    inboxKindFilter !== "all" || inboxFilterMenuOpen
                      ? palette.accentSoft
                      : pressed
                        ? palette.surface
                        : "transparent",
                })}
              >
                <Icon name="SlidersHorizontal" size={14} color={inboxKindFilter !== "all" ? colors.accent : colors.foregroundMuted} />
              </Pressable>
              <Pressable
                onPress={() => {
                  setInboxOverflowOpen((v) => !v);
                  setInboxFilterMenuOpen(false);
                }}
                accessibilityLabel="更多 Inbox 操作"
                style={({ pressed }) => ({
                  width: isMobile ? 32 : 28,
                  height: isMobile ? 32 : 28,
                  borderRadius: 6,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: inboxOverflowOpen ? palette.elevated : pressed ? palette.surface : "transparent",
                })}
              >
                <Icon name="MoreHorizontal" size={14} color={colors.foregroundMuted} />
              </Pressable>
              {!isDesktopTwoPane ? (
                <Pressable
                  onPress={() => setCreateComposerOpen((v) => !v)}
                  accessibilityLabel="新建 Issue"
                  style={({ pressed }) => ({
                    width: isNarrowPhone ? 32 : undefined,
                    height: isNarrowPhone ? 32 : 30,
                    paddingHorizontal: isNarrowPhone ? 0 : 10,
                    borderRadius: 6,
                    borderWidth: hairline(),
                    borderColor: createComposerOpen ? palette.accentBorder : palette.borderStrong,
                    backgroundColor: createComposerOpen ? palette.accentSoft : pressed ? palette.surface : "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 4,
                  })}
                >
                  <Icon name="Plus" size={13} color={createComposerOpen ? colors.accent : colors.foreground} />
                  {!isNarrowPhone ? (
                    <Text style={{ fontSize: 12, fontWeight: "500", color: createComposerOpen ? colors.accent : colors.foreground }}>新建</Text>
                  ) : null}
                </Pressable>
              ) : null}
            </View>
          </View>

          {inboxFilterMenuOpen ? (
            <View
              style={{
                marginHorizontal: 10,
                marginTop: 6,
                padding: 8,
                borderRadius: 8,
                backgroundColor: palette.surface,
                borderWidth: hairline(),
                borderColor: palette.borderStrong,
                gap: 4,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted, paddingHorizontal: 6, paddingBottom: 2 }}>
                Inbox 过滤
              </Text>
              {(
                [
                  { id: "all", label: `全部待处理 (${allInboxItems.length})` },
                  {
                    id: "human",
                    label: `@我 评论与待验收 (${allInboxItems.filter((x) => x.kind === "question" || x.kind === "review").length})`,
                  },
                  {
                    id: "runtime",
                    label: `运行时审批与中断 (${allInboxItems.filter((x) => x.kind === "permission" || x.kind === "session_stopped").length})`,
                  },
                ] as { id: InboxKindFilter; label: string }[]
              ).map((opt) => {
                const active = inboxKindFilter === opt.id;
                return (
                  <Pressable
                    key={opt.id}
                    onPress={() => {
                      setInboxKindFilter(opt.id);
                      setInboxFilterMenuOpen(false);
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      paddingHorizontal: 8,
                      paddingVertical: 6,
                      borderRadius: 6,
                      backgroundColor: active ? palette.accentSoft : "transparent",
                    }}
                  >
                    <Text style={{ fontSize: 12, color: active ? colors.accent : colors.foreground, fontWeight: active ? "600" : "400" }}>
                      {opt.label}
                    </Text>
                    {active ? <Icon name="Check" size={12} color={colors.accent} /> : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {inboxOverflowOpen ? (
            <View
              style={{
                marginHorizontal: 10,
                marginTop: 6,
                padding: 8,
                borderRadius: 8,
                backgroundColor: palette.surface,
                borderWidth: hairline(),
                borderColor: palette.borderStrong,
                gap: 4,
              }}
            >
              <Pressable
                onPress={() => void handleBatchDismissInbox()}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  borderRadius: 6,
                  backgroundColor: pressed ? palette.elevated : "transparent",
                })}
              >
                <Icon name="Check" size={13} color={colors.foreground} />
                <Text style={{ fontSize: 12, color: colors.foreground }}>清空全部已知评论提醒</Text>
              </Pressable>
              <Pressable
                onPress={() => {
                  setInboxOverflowOpen(false);
                  void refreshSessions();
                }}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 8,
                  paddingHorizontal: 8,
                  paddingVertical: 6,
                  borderRadius: 6,
                  backgroundColor: pressed ? palette.elevated : "transparent",
                })}
              >
                <Icon name="RefreshCw" size={13} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 12, color: colors.foreground }}>刷新会话与状态</Text>
              </Pressable>
            </View>
          ) : null}

          {!isDesktopTwoPane ? renderCreateComposer() : null}

          {error ? (
            <View style={{ margin: 12, padding: 10, borderRadius: 8, backgroundColor: palette.dangerSoft, borderWidth: hairline(), borderColor: palette.dangerBorder }}>
              <Text style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>
            </View>
          ) : null}

          <ScrollView style={{ flex: 1 }}>
            {visibleInboxItems.length === 0 ? (
              <View style={{ paddingHorizontal: 22, paddingVertical: 44, alignItems: "center", gap: 10 }}>
                <Icon name="Inbox" size={26} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>Inbox 已清空</Text>
                <Text style={{ fontSize: 12.5, color: colors.foregroundMuted, textAlign: "center", lineHeight: 18 }}>
                  当前没有需要你回复、审批或验收的事项。
                </Text>
                <ActionBtn label="浏览 Issues 列表" colors={colors} palette={palette} onPress={() => handleSwitchView("issues")} />
              </View>
            ) : (
              visibleInboxItems.map((item) => {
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
                      minHeight: isMobile ? 64 : undefined,
                      paddingHorizontal: 14,
                      paddingVertical: isMobile ? 12 : 11,
                      borderBottomWidth: hairline(),
                      borderBottomColor: palette.border,
                      backgroundColor: isSelected ? palette.selected : pressed ? palette.hover : "transparent",
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 9,
                    })}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
                      <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: colors.statusDanger }} />
                      {itemProvider ? (
                        <ProviderBadge provider={itemProvider} size={18} colors={colors} palette={palette} />
                      ) : (
                        <View
                          style={{
                            width: 18,
                            height: 18,
                            borderRadius: 99,
                            backgroundColor: palette.accentSoft,
                            borderWidth: hairline(),
                            borderColor: palette.accentBorder,
                            alignItems: "center",
                            justifyContent: "center",
                          }}
                        >
                          <LiveDot color={badgeTone} size={6} />
                        </View>
                      )}
                    </View>

                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            fontSize: isMobile ? 14 : 13,
                            fontWeight: isSelected ? "600" : "500",
                            color: colors.foreground,
                          }}
                        >
                          {item.goal.title}
                        </Text>
                        <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted, opacity: 0.72 }}>
                          {formatShortRelativeTime(item.createdAt, nowMs)}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <Text numberOfLines={1} style={{ flex: 1, fontSize: isMobile ? 12.5 : 12, color: colors.foregroundMuted }}>
                          <Text style={{ color: badgeTone, fontWeight: "600" }}>{attentionPrefixText(item)} </Text>
                          {item.snippet}
                        </Text>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          {item.goal.identifier ? (
                            <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted, opacity: 0.72 }}>
                              {item.goal.identifier}
                            </Text>
                          ) : null}
                          <StatusRing status={item.goal.status} size={12} colors={colors} />
                        </View>
                      </View>
                    </View>
                  </Pressable>
                );
              })
            )}
          </ScrollView>
        </View>

        {/* Right Detail Pane on Desktop */}
        {isDesktopTwoPane ? (
          <View style={{ flex: 1, minWidth: 0, backgroundColor: palette.canvas }}>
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
                  {inboxActiveGoal.identifier ? (
                    <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                      {inboxActiveGoal.identifier}
                    </Text>
                  ) : null}
                  <Text style={{ fontSize: 12, color: colors.foregroundMuted, opacity: 0.6 }}>/</Text>
                  <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "500", color: colors.foreground, flexShrink: 1 }}>
                    {inboxActiveGoal.title}
                  </Text>
                  <Pressable
                    onPress={() => setInboxDetailMenuOpen((v) => !v)}
                    accessibilityLabel="Issue 快捷菜单"
                    style={({ pressed }) => ({
                      width: 24,
                      height: 24,
                      borderRadius: 5,
                      alignItems: "center",
                      justifyContent: "center",
                      backgroundColor: inboxDetailMenuOpen || pressed ? palette.elevated : "transparent",
                    })}
                  >
                    <Icon name="MoreHorizontal" size={14} color={colors.foregroundMuted} />
                  </Pressable>
                </View>
              ) : (
                <Text style={{ fontSize: 12.5, color: colors.foregroundMuted }}>选择左侧提醒查看详情</Text>
              )}

              <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {inboxActiveGoal ? (
                  <>
                    <Pressable
                      onPress={() => {
                        const text = `${inboxActiveGoal.identifier ? `${inboxActiveGoal.identifier} ` : ""}${inboxActiveGoal.title}`;
                        void copyText(text).then(
                          () => toast.show("已复制 Issue 引用", { variant: "success" }),
                          (err) => toast.error(err instanceof Error ? err.message : "复制失败"),
                        );
                      }}
                      accessibilityLabel="复制 Issue 标题与编号"
                      style={({ pressed }) => ({
                        width: 28,
                        height: 28,
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? palette.surface : "transparent",
                      })}
                    >
                      <Icon name="Link2" size={14} color={colors.foregroundMuted} />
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
                        borderRadius: 6,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: pressed ? palette.surface : "transparent",
                      })}
                    >
                      <Icon name="Copy" size={14} color={colors.foregroundMuted} />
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
                        backgroundColor: inboxShowProps ? palette.accentSoft : pressed ? palette.surface : "transparent",
                      })}
                    >
                      <Icon name="PanelRight" size={14} color={inboxShowProps ? colors.accent : colors.foregroundMuted} />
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
                    backgroundColor: pressed ? palette.surface : "transparent",
                  })}
                >
                  <Icon name="RefreshCw" size={13.5} color={colors.foregroundMuted} />
                </Pressable>
                <Pressable
                  onPress={() => setCreateComposerOpen((v) => !v)}
                  style={({ pressed }) => ({
                    height: 28,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    borderWidth: hairline(),
                    borderColor: createComposerOpen ? palette.accentBorder : palette.borderStrong,
                    backgroundColor: createComposerOpen ? palette.accentSoft : pressed ? palette.surface : "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                  })}
                >
                  <Icon name="Plus" size={12.5} color={createComposerOpen ? colors.accent : colors.foreground} />
                  <Text style={{ fontSize: 12, fontWeight: "500", color: createComposerOpen ? colors.accent : colors.foreground }}>
                    New issue
                  </Text>
                </Pressable>
              </View>
            </View>

            {inboxDetailMenuOpen && inboxActiveGoal ? (
              <View
                style={{
                  marginHorizontal: 18,
                  marginTop: 6,
                  padding: 8,
                  borderRadius: 8,
                  backgroundColor: palette.surface,
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  flexDirection: "row",
                  flexWrap: "wrap",
                  gap: 6,
                }}
              >
                <ActionBtn
                  label="在 Issues 中打开"
                  size="xs"
                  colors={colors}
                  palette={palette}
                  onPress={() => {
                    setInboxDetailMenuOpen(false);
                    setView("issues");
                    setSelectedId(inboxActiveGoal.id);
                  }}
                />
                <ActionBtn
                  label={inboxActiveGoal.archivedAt ? "取消归档" : "归档 Issue"}
                  size="xs"
                  colors={colors}
                  palette={palette}
                  onPress={() => {
                    setInboxDetailMenuOpen(false);
                    void archiveGoal(inboxActiveGoal.id, !inboxActiveGoal.archivedAt);
                  }}
                />
                <ActionBtn
                  label="删除 Issue"
                  variant="dangerGhost"
                  size="xs"
                  colors={colors}
                  palette={palette}
                  onPress={() => {
                    setInboxDetailMenuOpen(false);
                    setConfirmDeleteInbox(true);
                  }}
                />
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

            {renderCreateComposer()}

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
              <View style={{ flex: 1, alignItems: "center", justifyContent: "center", padding: 32, gap: 10 }}>
                <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>一切已处理完毕</Text>
                <Text style={{ fontSize: 12.5, color: colors.foregroundMuted, textAlign: "center" }}>
                  你可以新建 Issue 或切换到 Issues 视图查看全部推进中的目标。
                </Text>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <ActionBtn label="+ New issue" colors={colors} palette={palette} onPress={() => setCreateComposerOpen(true)} />
                  <ActionBtn label="查看 Issues" variant="primary" colors={colors} palette={palette} onPress={() => handleSwitchView("issues")} />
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
      <View style={{ flex: 1, backgroundColor: palette.canvas }}>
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
    scope !== "active" || filters.onlyAttention || filters.hostId !== null || filters.label !== null;

  return (
    <View style={{ flex: 1, backgroundColor: palette.canvas }}>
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
              {!isMobile ? (
                <>
                  {scope !== "active" ? (
                    <FilterChip label={SCOPE_LABELS[scope]} onClear={() => setScope("active")} colors={colors} palette={palette} />
                  ) : null}
                  {filters.onlyAttention ? (
                    <FilterChip
                      label="仅看待我处理"
                      onClear={() => setFilters((f) => ({ ...f, onlyAttention: false }))}
                      colors={colors}
                      palette={palette}
                    />
                  ) : null}
                  {filters.hostId ? (
                    <FilterChip
                      label={`@${hostLabelMap.get(filters.hostId) ?? filters.hostId}`}
                      onClear={() => setFilters((f) => ({ ...f, hostId: null }))}
                      colors={colors}
                      palette={palette}
                    />
                  ) : null}
                  {filters.label ? (
                    <FilterChip
                      label={`#${filters.label}`}
                      onClear={() => setFilters((f) => ({ ...f, label: null }))}
                      colors={colors}
                      palette={palette}
                    />
                  ) : null}
                </>
              ) : null}
            </View>

            {isSelecting ? (
              <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foregroundMuted }}>
                  已选 <Text style={{ color: colors.foreground, fontFamily: MONO_FONT }}>{activeSelectedIds.length}</Text> 项
                </Text>
                <Pressable
                  onPress={() => {
                    setSelectedIds(new Set(displayedIds));
                    setSelectionAnchorId(displayedIds[0] ?? null);
                  }}
                  style={{ paddingHorizontal: 4, paddingVertical: 3 }}
                >
                  <Text style={{ fontSize: 12, color: colors.accent, fontWeight: "500" }}>全选</Text>
                </Pressable>
                <Pressable
                  onPress={() => {
                    setSelectedIds(new Set());
                    setSelectionAnchorId(null);
                    setConfirmBatchDelete(false);
                    setManualSelectMode(false);
                  }}
                  style={{ paddingHorizontal: 4, paddingVertical: 3 }}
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
                      height: 27,
                      paddingHorizontal: 10,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      backgroundColor: pressed ? palette.elevated : "transparent",
                    })}
                  >
                    <Icon name="Check" size={12.5} color={colors.statusSuccess} />
                    <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foreground }}>完成</Text>
                  </Pressable>
                  <View style={{ width: hairline(), height: 16, backgroundColor: palette.borderStrong }} />
                  <Pressable
                    disabled={batchBusy || busy}
                    onPress={() => void handleBatchArchiveToggle()}
                    style={({ pressed }) => ({
                      height: 27,
                      paddingHorizontal: 10,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      backgroundColor: pressed ? palette.elevated : "transparent",
                    })}
                  >
                    <Icon name={batchAllArchived ? "ArchiveRestore" : "Archive"} size={12.5} color={colors.foregroundMuted} />
                    <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foreground }}>
                      {batchAllArchived ? "恢复" : "归档"}
                    </Text>
                  </Pressable>
                  <View style={{ width: hairline(), height: 16, backgroundColor: palette.borderStrong }} />
                  <Pressable
                    disabled={batchBusy || busy}
                    onPress={() => setConfirmBatchDelete((v) => !v)}
                    style={({ pressed }) => ({
                      height: 27,
                      paddingHorizontal: 10,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 5,
                      backgroundColor: confirmBatchDelete || pressed ? palette.dangerSoft : "transparent",
                    })}
                  >
                    <Icon name="Trash2" size={12.5} color={colors.statusDanger} />
                    <Text style={{ fontSize: 12, fontWeight: "500", color: colors.statusDanger }}>删除</Text>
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
                      backgroundColor: pressed ? palette.surface : "transparent",
                    })}
                  >
                    <Icon name="ListChecks" size={14} color={colors.foregroundMuted} />
                  </Pressable>
                ) : null}
                <Pressable
                  onPress={() => setFilterMenuOpen((v) => !v)}
                  accessibilityLabel="筛选与范围"
                  style={({ pressed }) => ({
                    width: isMobile ? 30 : 28,
                    height: isMobile ? 30 : 28,
                    borderRadius: 6,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor:
                      hasNonDefaultFilter || filterMenuOpen ? palette.accentSoft : pressed ? palette.surface : "transparent",
                  })}
                >
                  <Icon name="SlidersHorizontal" size={14} color={hasNonDefaultFilter || filterMenuOpen ? colors.accent : colors.foregroundMuted} />
                </Pressable>
                <Pressable
                  onPress={() => void refreshSessions()}
                  accessibilityLabel="刷新会话"
                  style={({ pressed }) => ({
                    width: isMobile ? 30 : 28,
                    height: isMobile ? 30 : 28,
                    borderRadius: 6,
                    alignItems: "center",
                    justifyContent: "center",
                    backgroundColor: pressed ? palette.surface : "transparent",
                  })}
                >
                  <Icon name="RefreshCw" size={13.5} color={colors.foregroundMuted} />
                </Pressable>
                <Pressable
                  onPress={() => setCreateComposerOpen((v) => !v)}
                  accessibilityLabel="新建 Issue"
                  style={({ pressed }) => ({
                    width: isMobile && isNarrowPhone ? 30 : undefined,
                    height: isMobile ? 30 : 28,
                    paddingHorizontal: isMobile && isNarrowPhone ? 0 : 10,
                    borderRadius: 6,
                    borderWidth: hairline(),
                    borderColor: createComposerOpen ? palette.accentBorder : palette.borderStrong,
                    backgroundColor: createComposerOpen ? palette.accentSoft : pressed ? palette.surface : "transparent",
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: 5,
                  })}
                >
                  <Icon name="Plus" size={12.5} color={createComposerOpen ? colors.accent : colors.foreground} />
                  {!(isMobile && isNarrowPhone) ? (
                    <Text style={{ fontSize: 12, fontWeight: "500", color: createComposerOpen ? colors.accent : colors.foreground }}>
                      {isMobile ? "新建" : "New issue"}
                    </Text>
                  ) : null}
                </Pressable>
              </View>
            )}
          </>
        )}
      </View>

      {/* Mobile Horizontally Scrollable Active Filter Strip */}
      {isMobile && hasNonDefaultFilter && !isSelecting ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          style={{
            flexGrow: 0,
            borderBottomWidth: hairline(),
            borderBottomColor: palette.border,
            backgroundColor: palette.canvas,
          }}
          contentContainerStyle={{ paddingHorizontal: 12, paddingVertical: 6, gap: 6, alignItems: "center" }}
        >
          {scope !== "active" ? (
            <FilterChip label={SCOPE_LABELS[scope]} onClear={() => setScope("active")} colors={colors} palette={palette} />
          ) : null}
          {filters.onlyAttention ? (
            <FilterChip
              label="仅看待我处理"
              onClear={() => setFilters((f) => ({ ...f, onlyAttention: false }))}
              colors={colors}
              palette={palette}
            />
          ) : null}
          {filters.hostId ? (
            <FilterChip
              label={`@${hostLabelMap.get(filters.hostId) ?? filters.hostId}`}
              onClear={() => setFilters((f) => ({ ...f, hostId: null }))}
              colors={colors}
              palette={palette}
            />
          ) : null}
          {filters.label ? (
            <FilterChip
              label={`#${filters.label}`}
              onClear={() => setFilters((f) => ({ ...f, label: null }))}
              colors={colors}
              palette={palette}
            />
          ) : null}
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

      {filterMenuOpen ? (
        <View
          style={{
            marginHorizontal: isMobile ? 12 : 18,
            marginTop: 8,
            padding: 12,
            borderRadius: 10,
            backgroundColor: palette.surface,
            borderWidth: hairline(),
            borderColor: palette.borderStrong,
            gap: 10,
          }}
        >
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>显示范围</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {(["active", "all", "archived"] as IssueScope[]).map((sc) => {
                const active = scope === sc;
                return (
                  <Pressable
                    key={sc}
                    onPress={() => setScope(sc)}
                    style={{
                      height: isMobile ? 30 : 26,
                      paddingHorizontal: 10,
                      borderRadius: 6,
                      justifyContent: "center",
                      backgroundColor: active ? palette.accentSoft : palette.canvas,
                      borderWidth: hairline(),
                      borderColor: active ? palette.accentBorder : palette.border,
                    }}
                  >
                    <Text style={{ fontSize: 12, color: active ? colors.accent : colors.foreground, fontWeight: active ? "600" : "400" }}>
                      {SCOPE_LABELS[sc]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>待处理筛选</Text>
            <View style={{ flexDirection: "row", gap: 6 }}>
              <Pressable
                onPress={() => setFilters((f) => ({ ...f, onlyAttention: !f.onlyAttention }))}
                style={{
                  height: isMobile ? 30 : 26,
                  paddingHorizontal: 10,
                  borderRadius: 6,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  backgroundColor: filters.onlyAttention ? palette.dangerSoft : palette.canvas,
                  borderWidth: hairline(),
                  borderColor: filters.onlyAttention ? palette.dangerBorder : palette.border,
                }}
              >
                <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: colors.statusDanger }} />
                <Text
                  style={{
                    fontSize: 12,
                    color: filters.onlyAttention ? colors.statusDanger : colors.foreground,
                    fontWeight: filters.onlyAttention ? "600" : "400",
                  }}
                >
                  仅看待我处理
                </Text>
              </Pressable>
            </View>
          </View>

          {trackerHosts.length > 1 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>主机</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <Pressable
                  onPress={() => setFilters((f) => ({ ...f, hostId: null }))}
                  style={{
                    height: isMobile ? 30 : 26,
                    paddingHorizontal: 10,
                    borderRadius: 6,
                    justifyContent: "center",
                    backgroundColor: filters.hostId === null ? palette.accentSoft : palette.canvas,
                    borderWidth: hairline(),
                    borderColor: filters.hostId === null ? palette.accentBorder : palette.border,
                  }}
                >
                  <Text style={{ fontSize: 12, color: filters.hostId === null ? colors.accent : colors.foreground }}>全部主机</Text>
                </Pressable>
                {trackerHosts.map((h) => {
                  const active = filters.hostId === h.hostId;
                  return (
                    <Pressable
                      key={h.hostId}
                      onPress={() => setFilters((f) => ({ ...f, hostId: active ? null : h.hostId }))}
                      style={{
                        height: isMobile ? 30 : 26,
                        paddingHorizontal: 10,
                        borderRadius: 6,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        backgroundColor: active ? palette.accentSoft : palette.canvas,
                        borderWidth: hairline(),
                        borderColor: active ? palette.accentBorder : palette.border,
                      }}
                    >
                      <LiveDot color={h.client ? colors.statusSuccess : colors.foregroundMuted} size={5} />
                      <Text style={{ fontSize: 12, color: active ? colors.accent : colors.foreground }}>{h.label}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          {availableLabels.length > 0 ? (
            <View style={{ gap: 6 }}>
              <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>标签</Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                {availableLabels.map((lbl) => {
                  const active = filters.label === lbl;
                  return (
                    <Pressable
                      key={lbl}
                      onPress={() => setFilters((f) => ({ ...f, label: active ? null : lbl }))}
                      style={{
                        height: isMobile ? 29 : 25,
                        paddingHorizontal: 9,
                        borderRadius: 99,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        backgroundColor: active ? palette.accentSoft : palette.canvas,
                        borderWidth: hairline(),
                        borderColor: active ? palette.accentBorder : palette.border,
                      }}
                    >
                      <View style={{ width: 6, height: 6, borderRadius: 99, backgroundColor: labelDotColor(lbl, colors) }} />
                      <Text style={{ fontSize: 11.5, color: active ? colors.accent : colors.foreground }}>{lbl}</Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingTop: 2 }}>
            {hasNonDefaultFilter ? (
              <Pressable
                onPress={() => {
                  setScope("active");
                  setFilters({ onlyAttention: false, hostId: null, label: null });
                }}
              >
                <Text style={{ fontSize: 12, color: colors.accent }}>重置全部筛选</Text>
              </Pressable>
            ) : (
              <View />
            )}
            <ActionBtn label="完成" size="xs" colors={colors} palette={palette} onPress={() => setFilterMenuOpen(false)} />
          </View>
        </View>
      ) : null}

      {renderCreateComposer()}

      {error ? (
        <View style={{ marginHorizontal: isMobile ? 12 : 18, marginTop: 8, padding: 10, borderRadius: 8, backgroundColor: palette.dangerSoft, borderWidth: hairline(), borderColor: palette.dangerBorder }}>
          <Text style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>
        </View>
      ) : null}

      {dragFeedback ? (
        <View
          style={{
            marginHorizontal: isMobile ? 12 : 18,
            marginTop: 8,
            paddingHorizontal: 12,
            paddingVertical: 6,
            borderRadius: 7,
            backgroundColor: palette.surface,
            borderWidth: hairline(),
            borderColor: palette.borderStrong,
          }}
        >
          <Text style={{ fontSize: 12, color: colors.foreground }}>{dragFeedback}</Text>
        </View>
      ) : null}

      <ScrollView style={{ flex: 1 }}>
        {issueGroups.length === 0 ? (
          <View style={{ paddingHorizontal: 24, paddingVertical: 56, alignItems: "center", gap: 10 }}>
            <Icon name="ListTodo" size={28} color={colors.foregroundMuted} />
            <Text style={{ fontSize: 14.5, fontWeight: "600", color: colors.foreground }}>暂无匹配的 Issue</Text>
            <Text style={{ fontSize: 12.5, color: colors.foregroundMuted, textAlign: "center" }}>
              {hasNonDefaultFilter ? "调整筛选条件或重置筛选后重试。" : "点击右上角 + New issue 创建第一个目标 Issue。"}
            </Text>
            <View style={{ flexDirection: "row", gap: 8 }}>
              {hasNonDefaultFilter ? (
                <ActionBtn
                  label="重置筛选"
                  variant="primary"
                  colors={colors}
                  palette={palette}
                  onPress={() => {
                    setScope("active");
                    setFilters({ onlyAttention: false, hostId: null, label: null });
                  }}
                />
              ) : null}
              <ActionBtn label="+ New issue" colors={colors} palette={palette} onPress={() => setCreateComposerOpen(true)} />
            </View>
          </View>
        ) : (
          issueGroups.map((group) => {
            const isCollapsed = Boolean(collapsedGroups[group.id]);
            const isArchivedGroup = group.id === "archived";
            const statusGroup = isArchivedGroup ? null : (group.id as GoalStatus);

            return (
              <View key={group.id} style={{ marginTop: 6 }}>
                <View
                  style={{
                    height: isMobile ? 38 : 34,
                    paddingLeft: isMobile ? 14 : 18,
                    paddingRight: isMobile ? 14 : 18,
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    backgroundColor: palette.surface,
                    borderTopWidth: hairline(),
                    borderBottomWidth: hairline(),
                    borderColor: palette.border,
                  }}
                >
                  <Pressable
                    onPress={() => setCollapsedGroups((prev) => ({ ...prev, [group.id]: !isCollapsed }))}
                    style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}
                  >
                    <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={12.5} color={colors.foregroundMuted} />
                    {statusGroup ? (
                      <StatusRing status={statusGroup} size={13} colors={colors} />
                    ) : (
                      <Icon name="Archive" size={13} color={colors.foregroundMuted} />
                    )}
                    <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground }}>{group.label}</Text>
                    <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: colors.foregroundMuted, opacity: 0.72 }}>
                      {group.allInGroup.length}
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
                        width: isMobile ? 30 : 24,
                        height: isMobile ? 30 : 24,
                        borderRadius: 5,
                        alignItems: "center",
                        justifyContent: "center",
                        backgroundColor: quickAddGroup === statusGroup || pressed ? palette.elevated : "transparent",
                      })}
                    >
                      <Icon name="Plus" size={13} color={quickAddGroup === statusGroup ? colors.accent : colors.foregroundMuted} />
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
                        backgroundColor: palette.accentSoft,
                        gap: 8,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        <StatusRing status={statusGroup} size={13} colors={colors} />
                        <TextInput
                          autoFocus
                          value={quickTitle}
                          onChangeText={setQuickTitle}
                          onSubmitEditing={() => void handleSubmitQuickAdd(statusGroup)}
                          placeholder={`在 ${group.label} 中新建 Issue（支持 #标签）`}
                          placeholderTextColor={colors.foregroundMuted}
                          style={{
                            flex: 1,
                            minHeight: 36,
                            fontSize: 13.5,
                            color: colors.foreground,
                            paddingVertical: 6,
                            paddingHorizontal: 10,
                            borderRadius: 6,
                            backgroundColor: palette.canvas,
                            borderWidth: hairline(),
                            borderColor: palette.borderStrong,
                          }}
                        />
                      </View>
                      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6 }}>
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
                          label="添加"
                          variant="primary"
                          size="xs"
                          disabled={busy || !parseQuickGoalInput(quickTitle).title}
                          colors={colors}
                          palette={palette}
                          onPress={() => void handleSubmitQuickAdd(statusGroup)}
                        />
                      </View>
                    </View>
                  ) : (
                    <View
                      style={{
                        paddingLeft: 42,
                        paddingRight: 18,
                        paddingVertical: 7,
                        borderBottomWidth: hairline(),
                        borderBottomColor: palette.border,
                        backgroundColor: palette.accentSoft,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 8,
                      }}
                    >
                      <StatusRing status={statusGroup} size={13} colors={colors} />
                      <TextInput
                        autoFocus
                        value={quickTitle}
                        onChangeText={setQuickTitle}
                        onSubmitEditing={() => void handleSubmitQuickAdd(statusGroup)}
                        placeholder={`在 ${group.label} 中新建 Issue（Enter 提交，支持 #标签）`}
                        placeholderTextColor={colors.foregroundMuted}
                        style={{
                          flex: 1,
                          fontSize: 13,
                          color: colors.foreground,
                          paddingVertical: 4,
                          paddingHorizontal: 8,
                          borderRadius: 5,
                          backgroundColor: palette.canvas,
                          borderWidth: hairline(),
                          borderColor: palette.borderStrong,
                        }}
                      />
                      <ActionBtn
                        label="添加"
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
                  ? group.items.map((root) => (
                      <View key={root.id}>
                        {renderIssueRow(root, false)}
                        {statusGroup
                          ? group.allInGroup
                              .filter((child) => child.parentId === root.id)
                              .map((child) => renderIssueRow(child, true))
                          : null}
                      </View>
                    ))
                  : null}
              </View>
            );
          })
        )}

        {draggedId ? (
          <GoalDragTarget
            goalId={null}
            enabled={!busy}
            highlight={dropHighlight(null)}
            dragging={false}
            {...dragHandlers}
          >
            <View
              style={{
                margin: 18,
                padding: 12,
                borderRadius: 8,
                borderWidth: 1,
                borderStyle: "dashed",
                borderColor: palette.accentBorder,
                backgroundColor: palette.accentSoft,
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 12, color: colors.accent }}>
                拖到此处解除父 Issue（转为顶层 Issue），或拖到其他行（按住 Ctrl 设依赖）
              </Text>
            </View>
          </GoalDragTarget>
        ) : null}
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
