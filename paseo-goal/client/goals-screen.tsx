import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Loading, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { Goal } from "../shared/contracts";
import { computationSummary, isSessionActive } from "../shared/computation";
import { parseQuickGoalInput } from "../shared/labels";
import {
  boundSessionKey,
  evaluateGoalRadar,
  formatClock,
  formatDuration,
  getAncestors,
  getChildren,
  getDescendants,
  getDownstream,
  parseDayStartMs,
  parseDueEndMs,
  type GoalDecision,
  type GoalHealth,
} from "../shared/health";
import { addDaysDeadline, formatDeadlineAt } from "../shared/deadline";
import { GoalDetail } from "./goal-detail";
import { DEFAULT_PANE_SIZES, MAX_INBOX_WIDTH, MIN_PANE_WIDTHS, PANE_HANDLE_WIDTH, loadPaneSizes, resizePanes, resolvePaneWidths, savePaneSizes, type PaneBoundary } from "./pane-layout";
import { PaneResizeHandle } from "./pane-resize-handle";
import { resolveGoalDrop, type GoalDropResult } from "./goal-drag";
import { GoalDragTarget } from "./goal-drag-target";
import { useLiveClock } from "./goal-store";
import { useFleetGoalTracker } from "./fleet-tracker";
import { goalKey, goalOwner } from "./fleet-store";
import { openGoalSession } from "./session-navigation";
import { ActionBtn, LiveDot, MONO_FONT, PaceBar, StatusRing, TreeGuides } from "./primitives";
import {
  buildPalette,
  COLUMN_DEFS,
  defaultVisibleColumns,
  hairline,
  healthColor,
  labelStyle,
  loadSavedColumns,
  saveColumns,
  type ColumnId,
  type VisibleColumns,
} from "./theme";

type FilterTab = "all" | "blocker" | "risk" | "on_track" | "todo" | "archived";
type MainView = "tree" | "timeline";

export function GoalsScreen({ theme, layout, navigation, params, host }: PluginScreenProps) {
  const colors = theme.colors;
  const palette = useMemo(() => buildPalette(colors), [colors]);
  const toast = useToast();
  const { width } = useWindowDimensions();
  const [screenWidth, setScreenWidth] = useState(width);
  const isCompact = layout.compact || Math.min(width, screenWidth) < 1100;
  const [hostFilter, setHostFilter] = useState<string | null>(null);

  const {
    snapshot,
    busy,
    loading,
    error,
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
    deleteComment,
    hosts: trackerHosts,
    createHostId,
  } = useFleetGoalTracker(host.id, hostFilter);

  const goals = snapshot?.goals ?? [];
  const liveSessions = snapshot?.liveSessions ?? {};
  const selfHostId = hostFilter ?? host.id;

  const hasAnyRunning = useMemo(
    () => Object.values(liveSessions).some(isSessionActive),
    [liveSessions],
  );
  const nowMs = useLiveClock(hasAnyRunning || goals.some((g) => !g.archivedAt && (
    g.status !== "done" || g.tasks.length > 0 || g.keyResults?.some((result) => !result.completed && result.dueAt)
  )));

  const [filter, setFilter] = useState<FilterTab>("all");
  const [labelFilter, setLabelFilter] = useState<string | null>(null);
  const [view, setView] = useState<MainView>("tree");
  const goalHostId = params?.goalHostId || host.id;
  const [selectedId, setSelectedId] = useState<string | null>(params?.goalId ? goalKey(goalHostId, params.goalId) : null);
  const [focusRootId, setFocusRootId] = useState<string | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [paneSizes, setPaneSizes] = useState(loadPaneSizes);
  const paneContentWidth = Math.max(960, Math.min(width, screenWidth) - PANE_HANDLE_WIDTH * (inspectorOpen ? 2 : 1));
  const paneWidths = resolvePaneWidths(paneContentWidth, paneSizes, inspectorOpen);
  const resizePane = (boundary: PaneBoundary, delta: number) => {
    setPaneSizes((previous) => resizePanes(paneContentWidth, previous, inspectorOpen, boundary, delta));
  };
  useEffect(() => { savePaneSizes(paneSizes); }, [paneSizes]);
  const [compactPane, setCompactPane] = useState<"goals" | "inbox">("goals");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [visibleCols, setVisibleCols] = useState<VisibleColumns>(() => loadSavedColumns());
  const [showColMenu, setShowColMenu] = useState(false);
  const [quickTitle, setQuickTitle] = useState("");
  const dragSource = useRef<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropPreview, setDropPreview] = useState<{ targetId: string | null; dependency: boolean; result: GoalDropResult } | null>(null);

  useEffect(() => {
    if (params?.goalId) {
      setHostFilter(null);
      setFocusRootId(null);
      setSelectedId(goalKey(goalHostId, params.goalId));
      setInspectorOpen(true);
    }
  }, [params?.goalId, goalHostId]);

  const radar = useMemo(() => evaluateGoalRadar(goals, liveSessions, nowMs), [goals, liveSessions, nowMs]);

  // Auto-select first visible goal on desktop when selection becomes invalid
  useEffect(() => {
    if (loading) return;
    if (selectedId) {
      const targetHost = trackerHosts.find((h) => h.hostId === goalOwner(selectedId).hostId);
      if (!targetHost || (!targetHost.snapshot && !targetHost.error)) return;
    }
    if (selectedId && goals.some((g) => g.id === selectedId)) return;
    if (!isCompact) {
      const first = goals.find((g) => !g.archivedAt) ?? goals[0] ?? null;
      setSelectedId(first?.id ?? null);
    } else {
      setSelectedId(null);
    }
  }, [goals, selectedId, isCompact, loading, trackerHosts]);

  const selectedGoal = useMemo(() => goals.find((g) => g.id === selectedId) ?? null, [goals, selectedId]);
  const selectedHostId = selectedGoal ? goalOwner(selectedGoal.id).hostId : selfHostId;
  const selectedHostSnapshot = trackerHosts.find((h) => h.hostId === selectedHostId)?.snapshot;
  const selectedHostGoals = useMemo(() => goals.filter((g) => goalOwner(g.id).hostId === selectedHostId), [goals, selectedHostId]);
  const goalHostLabel = (g: Goal) => trackerHosts.find((h) => h.hostId === goalOwner(g.id).hostId)?.label ?? goalOwner(g.id).hostId;
  const createHostLabel = trackerHosts.find((h) => h.hostId === (focusRootId ? goalOwner(focusRootId).hostId : createHostId))?.label ?? host.label;

  // Highlight selected goal's direct prerequisites (amber) and downstream unlocked goals (accent)
  const selectedUpSet = useMemo(() => new Set(selectedGoal?.dependencies ?? []), [selectedGoal]);
  const selectedDownSet = useMemo(
    () => new Set(selectedGoal ? getDownstream(goals, selectedGoal.id, false).map((d) => d.id) : []),
    [goals, selectedGoal],
  );

  // Health tab counts
  const counts = useMemo(() => {
    let active = 0;
    let blocker = 0;
    let risk = 0;
    let onTrack = 0;
    let todo = 0;
    let archived = 0;
    for (const g of goals) {
      const info = radar.get(g.id);
      if (!info) continue;
      if (g.archivedAt) {
        archived += 1;
        continue;
      }
      active += 1;
      if (info.level === "blocker") blocker += 1;
      else if (info.level === "risk") risk += 1;
      else if (info.level === "on_track") onTrack += 1;
      else todo += 1;
    }
    return { active, blocker, risk, onTrack, todo, archived };
  }, [goals, radar]);

  // Deduplicated top actionable decisions
  const decisions = useMemo(() => {
    const list: Array<{ goal: Goal; decision: GoalDecision }> = [];
    for (const g of goals) {
      if (g.archivedAt) continue;
      const info = radar.get(g.id);
      if (!info?.decision) continue;
      // Avoid duplicating identical overdue card on child when parent already shows overdue
      if (g.parentId && radar.get(g.parentId)?.decision?.kind === info.decision.kind) continue;
      list.push({ goal: g, decision: info.decision });
    }
    const order: Record<GoalDecision["kind"], number> = {
      approval: 0,
      review: 1,
      session_stopped: 2,
      overdue: 3,
      stalled: 4,
    };
    return list.sort((a, b) => order[a.decision.kind] - order[b.decision.kind]);
  }, [goals, radar]);

  const runningSessionCount = useMemo(
    () =>
      goals
        .filter((g) => !g.archivedAt)
        .reduce(
          (acc, g) =>
            acc +
            g.sessions.filter((bs) => {
              const live = liveSessions[boundSessionKey(bs)];
              return isSessionActive(live);
            }).length,
          0,
        ),
    [goals, liveSessions],
  );

  const trackerHostCount = trackerHosts.length;

  // Visible columns
  const activeCols = useMemo(() => COLUMN_DEFS.filter((c) => visibleCols[c.id]), [visibleCols]);
  const treeMinWidth = 360 + activeCols.reduce((total, col) => total + col.width + 12, 0);

  const toggleColumn = (id: ColumnId) => {
    const next = { ...visibleCols, [id]: !visibleCols[id] };
    setVisibleCols(next);
    saveColumns(next);
  };

  const applyColPreset = (mode: "minimal" | "default" | "all") => {
    const next = defaultVisibleColumns();
    for (const c of COLUMN_DEFS) {
      next[c.id] = mode === "all" ? true : mode === "minimal" ? c.id === "progress" || c.id === "due" : c.defaultOn;
    }
    setVisibleCols(next);
    saveColumns(next);
  };

  const openSession = (serverId: string, agentId: string) => {
    openGoalSession(navigation, serverId, agentId);
  };

  const selectGoal = (id: string) => {
    setSelectedId(id);
    setInspectorOpen(true);
    // Ensure ancestors are expanded so the node stays visible
    const ancs = getAncestors(goals, id);
    if (ancs.length > 0) {
      setCollapsed((prev) => {
        const next = { ...prev };
        for (const a of ancs) next[a.id] = false;
        return next;
      });
    }
  };

  const handleAction = async (work: () => Promise<unknown>, okMsg?: string) => {
    try {
      await work();
      if (okMsg) toast.show(okMsg, { variant: "success" });
      return true;
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const endDrag = () => {
    dragSource.current = null;
    setDraggedId(null);
    setDropPreview(null);
  };

  const startDrag = (id: string) => {
    dragSource.current = id;
    setDraggedId(id);
    setDropPreview(null);
  };

  const hoverDrop = (targetId: string | null, dependency: boolean): boolean => {
    const sourceId = dragSource.current;
    if (!sourceId || busy) return false;
    const result = resolveGoalDrop(goals, sourceId, targetId, dependency);
    setDropPreview((previous) => previous?.targetId === targetId && previous.dependency === dependency && previous.result.message === result.message
      ? previous : { targetId, dependency, result });
    return result.kind !== "invalid";
  };

  const leaveDrop = (targetId: string | null) => {
    setDropPreview((previous) => previous?.targetId === targetId ? null : previous);
  };

  const dropGoal = (targetId: string | null, dependency: boolean) => {
    const sourceId = dragSource.current;
    endDrag();
    if (!sourceId || busy) return;
    const result = resolveGoalDrop(goals, sourceId, targetId, dependency);
    if (result.kind === "invalid") {
      toast.error(result.message);
      return;
    }
    if (result.kind === "noop") {
      toast.show(result.message);
      return;
    }
    void handleAction(async () => {
      await patchGoal(result.patch);
      if (!dependency) {
        // A move out of a focused/filtered subtree must leave its result visible.
        setFocusRootId(null);
        setFilter("all");
        setCollapsed((previous) => {
          const next = { ...previous };
          if (targetId) {
            next[targetId] = false;
            for (const ancestor of getAncestors(goals, targetId)) next[ancestor.id] = false;
          }
          return next;
        });
      }
      setSelectedId(sourceId);
    }, result.message);
  };

  const dragHandlers = { onStart: startDrag, onHover: hoverDrop, onLeave: leaveDrop, onDrop: dropGoal, onEnd: endDrag };
  const dropHighlight = (id: string | null) => dropPreview?.targetId === id
    ? dropPreview.result.kind === "invalid" ? colors.statusDanger : dropPreview.dependency ? colors.statusWarning : colors.accent
    : undefined;
  const dragSourceGoal = goals.find((g) => g.id === draggedId);
  const dropTargetGoal = dropPreview?.targetId ? goals.find((g) => g.id === dropPreview.targetId) : null;
  const dropHint = dropPreview
    ? dropPreview.result.kind !== "change"
      ? dropPreview.result.message
      : dropPreview.dependency
        ? `释放：使「${dragSourceGoal?.title}」依赖「${dropTargetGoal?.title}」`
        : dropTargetGoal ? `释放：移入「${dropTargetGoal.title}」成为子目标` : "释放：移到顶层，保留其子目标"
    : draggedId ? "拖到目标上成为子目标；按住 Ctrl 拖动建立依赖" : "拖到目标上成为子目标 · Ctrl 拖动建立依赖";

  // Ordered tree rows (with arbitrary-depth guides)
  const focusGoal = focusRootId ? goals.find((g) => g.id === focusRootId && !g.archivedAt) ?? null : null;

  interface TreeRowItem {
    goal: Goal;
    depth: number;
    guides: boolean[];
    isLast: boolean;
    hasChildren: boolean;
    info: GoalHealth;
    flat: boolean;
  }

  const availableLabels = useMemo(() => {
    const countsByKey = new Map<string, { label: string; count: number }>();
    for (const g of goals) {
      if (g.archivedAt) continue;
      for (const label of g.labels ?? []) {
        const key = label.toLowerCase();
        const prev = countsByKey.get(key);
        if (prev) prev.count += 1;
        else countsByKey.set(key, { label, count: 1 });
      }
    }
    return [...countsByKey.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  }, [goals]);

  const treeRows = useMemo(() => {
    const rows: TreeRowItem[] = [];
    const scopeIds = focusGoal ? new Set([focusGoal.id, ...getDescendants(goals, focusGoal.id, false).map((d) => d.id)]) : null;
    const labelKey = labelFilter?.trim().toLowerCase() ?? null;
    const matchesLabel = (g: Goal) => !labelKey || (g.labels ?? []).some((label) => label.toLowerCase() === labelKey);

    if (filter === "archived") {
      for (const g of goals.filter((x) => Boolean(x.archivedAt) && matchesLabel(x))) {
        const info = radar.get(g.id);
        if (info) rows.push({ goal: g, depth: 0, guides: [], isLast: true, hasChildren: false, info, flat: true });
      }
      return rows;
    }

    if (filter === "all" && !labelKey) {
      const walk = (pid: string | null, depth: number, guides: boolean[]) => {
        const list = getChildren(goals, pid, false);
        list.forEach((g, idx) => {
          const isLast = idx === list.length - 1;
          const info = radar.get(g.id);
          if (!info) return;
          const children = getChildren(goals, g.id, false);
          rows.push({ goal: g, depth, guides, isLast, hasChildren: children.length > 0, info, flat: false });
          if (children.length > 0 && !collapsed[g.id]) {
            const nextGuides = depth === 0 ? [] : [...guides, !isLast];
            walk(g.id, depth + 1, nextGuides);
          }
        });
      };

      if (focusGoal) {
        const info = radar.get(focusGoal.id);
        if (info) {
          const children = getChildren(goals, focusGoal.id, false);
          rows.push({ goal: focusGoal, depth: 0, guides: [], isLast: true, hasChildren: children.length > 0, info, flat: false });
          if (children.length > 0 && !collapsed[focusGoal.id]) walk(focusGoal.id, 1, []);
        }
      } else {
        walk(null, 0, []);
      }
      return rows;
    }

    // Filtered flat view (retains inline ancestor breadcrumb path!)
    for (const g of goals) {
      if (g.archivedAt) continue;
      if (scopeIds && !scopeIds.has(g.id)) continue;
      if (!matchesLabel(g)) continue;
      const info = radar.get(g.id);
      if (!info) continue;
      const match =
        filter === "all" ||
        (filter === "blocker" && info.level === "blocker") ||
        (filter === "risk" && info.level === "risk") ||
        (filter === "on_track" && info.level === "on_track") ||
        (filter === "todo" && (info.level === "idle" || info.level === "done"));
      if (match) rows.push({ goal: g, depth: 0, guides: [], isLast: true, hasChildren: false, info, flat: true });
    }
    return rows;
  }, [goals, radar, filter, labelFilter, focusGoal, collapsed]);

  const anyCollapsed = useMemo(
    () => goals.some((g) => !g.archivedAt && getChildren(goals, g.id, false).length > 0 && collapsed[g.id]),
    [goals, collapsed],
  );

  const expandAll = () => setCollapsed({});
  const collapseToRoots = () => {
    const next: Record<string, boolean> = {};
    for (const g of goals) {
      if (!g.archivedAt && getChildren(goals, g.id, false).length > 0) next[g.id] = true;
    }
    setCollapsed(next);
  };

  const submitQuickGoal = async () => {
    const parsed = parseQuickGoalInput(quickTitle);
    if (!parsed.title) return;
    setQuickTitle("");
    await handleAction(
      () => saveGoal({ title: parsed.title, description: "", labels: parsed.labels, parentId: focusGoal?.id ?? null }),
      focusGoal ? `已拆解子目标「${parsed.title}」` : `已新增目标「${parsed.title}」`,
    );
  };

  // Timeline 14-day window centered around Today - 3d
  const timelineMeta = useMemo(() => {
    const now = new Date(nowMs);
    const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const startMs = todayStart - 3 * 86_400_000;
    const days = Array.from({ length: 14 }, (_, i) => {
      const d = new Date(startMs + i * 86_400_000);
      return {
        label: `${d.getMonth() + 1}/${d.getDate()}`,
        wd: ["日", "一", "二", "三", "四", "五", "六"][d.getDay()],
        isToday: i === 3,
      };
    });
    return { startMs, todayStart, days, dayW: 66 };
  }, [nowMs]);

  if (loading) {
    return (
      <View style={{ flex: 1, backgroundColor: palette.canvas, alignItems: "center", justifyContent: "center" }}>
        <Loading />
      </View>
    );
  }

  // Mobile full-screen detail mode
  if (isCompact && selectedGoal && inspectorOpen) {
    return (
      <View onLayout={(event) => setScreenWidth(event.nativeEvent.layout.width)} style={{ flex: 1, minHeight: 0, backgroundColor: palette.canvas }}>
        <GoalDetail
          goal={selectedGoal}
          allGoals={selectedHostGoals}
          radar={radar}
          liveSessions={selectedHostSnapshot?.liveSessions ?? {}}
          hosts={selectedHostSnapshot?.hosts ?? []}
          selfHostId={selectedHostId}
          nowMs={nowMs}
          busy={busy}
          compact
          colors={colors}
          palette={palette}
          onCloseMobile={() => setInspectorOpen(false)}
          onSelectGoal={selectGoal}
          onFocusSubtree={(id) => {
            setFocusRootId(id);
            setInspectorOpen(false);
          }}
          onPatchGoal={(p) => handleAction(() => patchGoal(p))}
          onArchiveGoal={(id, arch) => handleAction(() => archiveGoal(id, arch), arch ? "已归档目标" : "已恢复目标")}
          onRemoveGoal={(id, cascade) => handleAction(() => removeGoal(id, cascade), "已删除目标")}
          onAddSubGoal={(pid, title) => handleAction(() => saveGoal({ title, description: "", parentId: pid }), "已拆解子目标")}
          onBindSession={(inp) => handleAction(() => bindSession(inp), "已绑定会话")}
          onUnbindSession={(gid, aid, sid) => handleAction(() => unbindSession(gid, aid, sid), "已解绑会话")}
          onApprovePermission={(sid, aid, reqId) => handleAction(() => approvePermission(selectedGoal.id, sid, aid, reqId), "已批准权限")}
          onResumeSession={(gid, sid, aid, prompt) => handleAction(() => resumeSession(gid, sid, aid, prompt), "已发送恢复推进指令")}
          onDispatchSession={(gid, sid) => handleAction(() => dispatchSession({ goalId: gid, serverId: sid }), "已派发新会话")}
          onLoadTimeline={(gid) => listTimeline(gid)}
          onAddComment={(inp) =>
            handleAction(
              () => addComment(inp),
              inp.nextStatus === "done" ? "已评论并验收完成" : inp.nextStatus === "in_progress" ? "已评论并打回继续" : "已发表评论",
            )
          }
          onDeleteComment={(gid, eid) => handleAction(() => deleteComment(gid, eid), "已删除评论")}
          onOpenSession={navigation ? openSession : undefined}
        />
      </View>
    );
  }

  const renderColumnCell = (colId: ColumnId, g: Goal, info: GoalHealth) => {
    const firstSess =
      g.sessions.find((bs) => liveSessions[boundSessionKey(bs)]?.attentionReason === "permission") ??
      g.sessions.find((bs) => {
        return isSessionActive(liveSessions[boundSessionKey(bs)]);
      }) ??
      g.sessions[0];

    if (colId === "labels") {
      const labels = g.labels ?? [];
      return (
        <View key={colId} style={{ width: 124, flexDirection: "row", alignItems: "center", gap: 4, overflow: "hidden" }}>
          {labels.length === 0 ? (
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>—</Text>
          ) : (
            <>
              {labels.slice(0, 2).map((label) => {
                const tone = labelStyle(label, colors, palette);
                return (
                  <Pressable
                    key={label}
                    onPress={(event) => {
                      event.stopPropagation();
                      setLabelFilter((prev) => (prev?.toLowerCase() === label.toLowerCase() ? null : label));
                    }}
                    style={{
                      paddingHorizontal: 5,
                      paddingVertical: 1.5,
                      borderRadius: 999,
                      backgroundColor: tone.bg,
                      borderWidth: hairline(),
                      borderColor: tone.border,
                      maxWidth: labels.length === 1 ? 118 : 56,
                    }}
                  >
                    <Text numberOfLines={1} style={{ fontSize: 10, fontWeight: "600", color: tone.text }}>
                      #{label}
                    </Text>
                  </Pressable>
                );
              })}
              {labels.length > 2 ? (
                <Text style={{ fontSize: 10, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>+{labels.length - 2}</Text>
              ) : null}
            </>
          )}
        </View>
      );
    }

    if (colId === "progress") {
      return (
        <View key={colId} style={{ width: 112, gap: 3 }}>
          <PaceBar progress={info.progress} timePct={info.timePct} level={info.level} done={g.status === "done"} colors={colors} palette={palette} />
          {g.tasks.length > 0 ? (
            <Text numberOfLines={1} style={{ fontSize: 10, color: colors.foregroundMuted }}>{computationSummary(g.tasks)}</Text>
          ) : null}
        </View>
      );
    }

    if (colId === "session") {
      if (firstSess) {
        const live = liveSessions[boundSessionKey(firstSess)];
        if (live?.attentionReason === "permission") {
          return (
            <View key={colId} style={{ width: 108, flexDirection: "row", alignItems: "center", gap: 6 }}>
              <LiveDot color={colors.statusWarning} size={6} />
              <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "600", color: colors.statusWarning }}>
                待审批
              </Text>
            </View>
          );
        }
        if (isSessionActive(live) && live) {
          const turnMs =
            live.turnStartedAt && !Number.isNaN(Date.parse(live.turnStartedAt))
              ? Math.max(0, nowMs - Date.parse(live.turnStartedAt))
              : 0;
          return (
            <View key={colId} style={{ width: 108, flexDirection: "row", alignItems: "center", gap: 6 }}>
              <LiveDot color={colors.statusSuccess} size={6} />
              <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusSuccess, fontFamily: MONO_FONT }}>
                {live.computationActive && live.status === "idle" ? "后台计算中" : formatClock(turnMs)}
              </Text>
              {firstSess.serverId !== selfHostId ? (
                <Text numberOfLines={1} style={{ fontSize: 10, color: colors.accent, flexShrink: 1 }}>
                  @{live.hostLabel}
                </Text>
              ) : null}
            </View>
          );
        }
        return (
          <View key={colId} style={{ width: 108, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <LiveDot color={colors.foregroundMuted} size={6} />
            <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{live && !live.hostOnline ? "主机离线" : "空闲"}</Text>
          </View>
        );
      }
      if (info.subtreeRunning > 0) {
        return (
          <View key={colId} style={{ width: 108, flexDirection: "row", alignItems: "center", gap: 6 }}>
            <LiveDot color={colors.statusSuccess} size={6} />
            <Text style={{ fontSize: 11.5, color: colors.statusSuccess }}>子活跃 ({info.subtreeRunning})</Text>
          </View>
        );
      }
      return (
        <View key={colId} style={{ width: 108 }}>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted, opacity: 0.4 }}>—</Text>
        </View>
      );
    }

    if (colId === "due") {
      const dueCol = info.overdue ? colors.statusDanger : info.dueSoon ? colors.statusWarning : colors.foregroundMuted;
      return (
        <View key={colId} accessibilityLabel={`截止时间 ${formatDeadlineAt(g.dueAt)}`} style={{ width: 112, alignItems: "flex-end" }}>
          <Text
            style={{
              fontSize: 11.5,
              fontFamily: MONO_FONT,
              color: dueCol,
              fontWeight: info.overdue || info.dueSoon ? "700" : "400",
            }}
          >
            {info.dueLabel}
          </Text>
        </View>
      );
    }

    if (colId === "health") {
      const hc = healthColor(info.level, colors);
      return (
        <View key={colId} style={{ width: 130, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <LiveDot color={hc} size={6} />
          <Text numberOfLines={1} style={{ fontSize: 11.5, fontWeight: "600", color: hc, flex: 1 }}>
            {info.verdictText}
          </Text>
        </View>
      );
    }

    if (colId === "deps") {
      if (g.dependencies.length === 0) {
        return (
          <View key={colId} style={{ width: 92 }}>
            <Text style={{ fontSize: 11.5, color: colors.foregroundMuted, opacity: 0.4 }}>—</Text>
          </View>
        );
      }
      const txt =
        info.upstreamRiskIds.length > 0
          ? "上游风险"
          : info.unmetDeps.length > 0
            ? `等 ${info.unmetDeps.length} 前置`
            : "前置已清";
      const col =
        info.upstreamRiskIds.length > 0
          ? colors.statusWarning
          : info.unmetDeps.length > 0
            ? colors.foregroundMuted
            : colors.statusSuccess;
      return (
        <View key={colId} style={{ width: 92 }}>
          <Text numberOfLines={1} style={{ fontSize: 11.5, color: col, fontWeight: info.upstreamRiskIds.length > 0 ? "600" : "400" }}>
            {txt}
          </Text>
        </View>
      );
    }

    if (colId === "activeDur") {
      return (
        <View key={colId} style={{ width: 74, alignItems: "flex-end" }}>
          <Text
            style={{
              fontSize: 11.5,
              fontFamily: MONO_FONT,
              color: info.subtreeRunning > 0 ? colors.statusSuccess : colors.foregroundMuted,
              fontWeight: info.subtreeRunning > 0 ? "600" : "400",
            }}
          >
            {formatDuration(info.subtreeActiveMs)}
          </Text>
        </View>
      );
    }

    if (colId === "elapsedDur") {
      return (
        <View key={colId} style={{ width: 70, alignItems: "flex-end" }}>
          <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
            {formatDuration(info.elapsedMs)}
          </Text>
        </View>
      );
    }

    return null;
  };

  return (
    <View onLayout={(event) => setScreenWidth(event.nativeEvent.layout.width)} style={{ flex: 1, minHeight: 0, backgroundColor: palette.canvas }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, paddingHorizontal: 18, paddingVertical: 8, backgroundColor: palette.surface, borderBottomWidth: hairline(), borderBottomColor: palette.border }}>
        <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>主机</Text>
        {[{ hostId: null, label: "All Host", client: true }, ...trackerHosts].map((h) => (
          <Pressable
            key={h.hostId ?? "all"}
            accessibilityRole="button"
            accessibilityState={{ selected: hostFilter === h.hostId }}
            onPress={() => {
              setHostFilter(h.hostId);
              setFocusRootId(null);
              setSelectedId(null);
              if (isCompact) setInspectorOpen(false);
            }}
            style={{ paddingHorizontal: 9, paddingVertical: 4, borderRadius: 7, backgroundColor: hostFilter === h.hostId ? palette.selected : "transparent" }}
          >
            <Text style={{ fontSize: 12, color: hostFilter === h.hostId ? colors.accent : colors.foregroundMuted }}>
              {h.label}{!h.client ? " · 离线" : ""}
            </Text>
          </Pressable>
        ))}
        <Text style={{ fontSize: 11, color: colors.foregroundMuted, marginLeft: "auto" }}>新目标保存到 {createHostLabel}</Text>
      </View>
      {/* 1. Top Health Pulse Header */}
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 10,
          paddingHorizontal: 18,
          paddingVertical: 10,
          backgroundColor: palette.surface,
          borderBottomWidth: hairline(),
          borderBottomColor: palette.border,
          zIndex: 20,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
            <Icon name="Target" size={16} color={colors.accent} />
            <Text style={{ fontSize: 14.5, fontWeight: "700", color: colors.foreground }}>目标推进雷达</Text>
            {trackerHostCount > 1 ? (
              <Text style={{ fontSize: 11, color: colors.foregroundMuted, fontFamily: MONO_FONT }}>· {trackerHostCount} 主机</Text>
            ) : null}
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
            {(
              [
                { id: "all", label: "全部", count: counts.active, dot: null },
                { id: "blocker", label: "卡点需决策", count: counts.blocker, dot: colors.statusDanger },
                { id: "risk", label: "有预期风险", count: counts.risk, dot: colors.statusWarning },
                { id: "on_track", label: "按预期推进", count: counts.onTrack, dot: colors.statusSuccess },
                { id: "todo", label: "待启动·完成", count: counts.todo, dot: null },
              ] as const
            ).map((tab) => {
              const active = filter === tab.id;
              return (
                <Pressable
                  key={tab.id}
                  onPress={() => setFilter(tab.id)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingVertical: 4,
                    paddingHorizontal: 9,
                    borderRadius: 7,
                    backgroundColor: active ? palette.elevated : "transparent",
                    borderWidth: hairline(),
                    borderColor: active ? palette.borderStrong : "transparent",
                  }}
                >
                  {tab.dot ? <LiveDot color={tab.dot} size={6} /> : null}
                  <Text style={{ fontSize: 12, fontWeight: active ? "600" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                    {tab.label}
                  </Text>
                  <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: tab.dot && tab.count > 0 ? tab.dot : colors.foregroundMuted }}>
                    {tab.count}
                  </Text>
                </Pressable>
              );
            })}

            <View style={{ width: 1, height: 14, backgroundColor: palette.borderStrong, marginHorizontal: 3 }} />

            <Pressable
              onPress={() => setFilter("archived")}
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                paddingVertical: 4,
                paddingHorizontal: 9,
                borderRadius: 7,
                backgroundColor: filter === "archived" ? palette.elevated : "transparent",
                borderWidth: hairline(),
                borderColor: filter === "archived" ? palette.borderStrong : "transparent",
              }}
            >
              <Text style={{ fontSize: 12, fontWeight: filter === "archived" ? "600" : "500", color: filter === "archived" ? colors.foreground : colors.foregroundMuted }}>
                已归档
              </Text>
              <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>{counts.archived}</Text>
            </Pressable>

            {availableLabels.length > 0 ? (
              <>
                <View style={{ width: 1, height: 14, backgroundColor: palette.borderStrong, marginHorizontal: 3 }} />
                {availableLabels.slice(0, 8).map(({ label, count }) => {
                  const active = labelFilter?.toLowerCase() === label.toLowerCase();
                  const tone = labelStyle(label, colors, palette);
                  return (
                    <Pressable
                      key={label}
                      accessibilityRole="button"
                      accessibilityState={{ selected: active }}
                      onPress={() => setLabelFilter((prev) => (prev?.toLowerCase() === label.toLowerCase() ? null : label))}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 4,
                        paddingVertical: 3,
                        paddingHorizontal: 7,
                        borderRadius: 999,
                        backgroundColor: active ? tone.bg : "transparent",
                        borderWidth: hairline(),
                        borderColor: active ? tone.border : palette.border,
                      }}
                    >
                      <Text style={{ fontSize: 11, fontWeight: active ? "700" : "500", color: active ? tone.text : colors.foregroundMuted }}>
                        #{label}
                      </Text>
                      <Text style={{ fontSize: 10, fontFamily: MONO_FONT, color: active ? tone.text : colors.foregroundMuted }}>
                        {count}
                      </Text>
                    </Pressable>
                  );
                })}
                {labelFilter ? (
                  <Pressable onPress={() => setLabelFilter(null)} style={{ paddingHorizontal: 5, paddingVertical: 3 }}>
                    <Text style={{ fontSize: 11, color: colors.accent }}>清除标签</Text>
                  </Pressable>
                ) : null}
              </>
            ) : null}
          </View>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              flexDirection: "row",
              backgroundColor: palette.canvas,
              borderWidth: hairline(),
              borderColor: palette.border,
              borderRadius: 7,
              padding: 2,
            }}
          >
            <Pressable
              onPress={() => setView("tree")}
              style={{
                paddingVertical: 4,
                paddingHorizontal: 9,
                borderRadius: 5,
                backgroundColor: view === "tree" ? palette.surface : "transparent",
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: view === "tree" ? "600" : "500", color: view === "tree" ? colors.foreground : colors.foregroundMuted }}>
                推进视图
              </Text>
            </Pressable>
            <Pressable
              onPress={() => setView("timeline")}
              style={{
                paddingVertical: 4,
                paddingHorizontal: 9,
                borderRadius: 5,
                backgroundColor: view === "timeline" ? palette.surface : "transparent",
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: view === "timeline" ? "600" : "500", color: view === "timeline" ? colors.foreground : colors.foregroundMuted }}>
                时间轴风险链
              </Text>
            </Pressable>
          </View>

          {view === "tree" ? (
            <ActionBtn
              label={`列显示 ${activeCols.length}/${COLUMN_DEFS.length}`}
              icon="Columns3"
              size="sm"
              variant={showColMenu ? "primary" : "default"}
              colors={colors}
              palette={palette}
              onPress={() => setShowColMenu((v) => !v)}
            />
          ) : null}

          {!isCompact ? (
            <ActionBtn
              label={inspectorOpen ? "收起诊断" : "展开诊断"}
              size="sm"
              colors={colors}
              palette={palette}
              onPress={() => setInspectorOpen((v) => !v)}
            />
          ) : null}

          <ActionBtn icon="RefreshCw" size="sm" disabled={busy} colors={colors} palette={palette} onPress={() => void refreshSessions()} />
        </View>
      </View>

      {/* Customizable Columns Inline Panel (cleanly expandable below topbar, works on Web + Native) */}
      {showColMenu && view === "tree" ? (
        <View
          style={{
            paddingHorizontal: 18,
            paddingVertical: 10,
            backgroundColor: palette.elevated,
            borderBottomWidth: hairline(),
            borderBottomColor: palette.borderStrong,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: 10,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted, marginRight: 4 }}>显示列：</Text>
            {COLUMN_DEFS.map((col) => {
              const on = visibleCols[col.id];
              return (
                <Pressable
                  key={col.id}
                  onPress={() => toggleColumn(col.id)}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 5,
                    paddingVertical: 4,
                    paddingHorizontal: 9,
                    borderRadius: 7,
                    backgroundColor: on ? palette.selected : palette.surface,
                    borderWidth: hairline(),
                    borderColor: on ? colors.accent : palette.borderStrong,
                  }}
                >
                  <Icon name={on ? "CheckSquare" : "Square"} size={12} color={on ? colors.accent : colors.foregroundMuted} />
                  <Text style={{ fontSize: 12, fontWeight: on ? "600" : "400", color: on ? colors.foreground : colors.foregroundMuted }}>{col.label}</Text>
                </Pressable>
              );
            })}
          </View>
          <View style={{ flexDirection: "row", gap: 5 }}>
            <ActionBtn label="极简" size="xs" variant="ghost" colors={colors} palette={palette} onPress={() => applyColPreset("minimal")} />
            <ActionBtn label="推荐默认" size="xs" variant="ghost" colors={colors} palette={palette} onPress={() => applyColPreset("default")} />
            <ActionBtn label="全部显示" size="xs" variant="ghost" colors={colors} palette={palette} onPress={() => applyColPreset("all")} />
            <ActionBtn label="完成" size="xs" colors={colors} palette={palette} onPress={() => setShowColMenu(false)} />
          </View>
        </View>
      ) : null}

      {/* Error Banner */}
      {error ? (
        <View style={{ paddingHorizontal: 18, paddingVertical: 8, backgroundColor: palette.dangerSoft, borderBottomWidth: hairline(), borderBottomColor: palette.dangerBorder }}>
          <Text style={{ fontSize: 12, color: colors.statusDanger }}>{error}</Text>
        </View>
      ) : null}

      {isCompact ? (
        <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 6, paddingHorizontal: 18, paddingVertical: 8, backgroundColor: palette.surface, borderBottomWidth: hairline(), borderBottomColor: palette.border }}>
          {([{ id: "inbox", label: `Inbox · ${decisions.length}` }, { id: "goals", label: "Goal 列表" }] as const).map((pane) => (
            <Pressable key={pane.id} accessibilityRole="tab" accessibilityState={{ selected: compactPane === pane.id }} onPress={() => setCompactPane(pane.id)} style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, backgroundColor: compactPane === pane.id ? palette.selected : "transparent" }}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: compactPane === pane.id ? colors.accent : colors.foregroundMuted }}>{pane.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}

      {/* Inbox → detail → goal list, with independent scrolling and bounded resizing. */}
      <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
        {!isCompact || compactPane === "inbox" ? (
          <View accessibilityLabel="Inbox" style={{ flex: isCompact ? 1 : undefined, width: isCompact ? undefined : paneWidths.inbox, minWidth: 0, flexShrink: 0, minHeight: 0, backgroundColor: palette.surface }}>
            <View style={{ paddingHorizontal: 14, paddingVertical: 12, gap: 5, borderBottomWidth: hairline(), borderBottomColor: palette.border }}>
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <Text accessibilityRole="header" style={{ fontSize: 13, fontWeight: "700", color: colors.foreground }}>Inbox</Text>
                <Text accessibilityLiveRegion="polite" style={{ fontSize: 11, fontFamily: MONO_FONT, color: decisions.length > 0 ? colors.statusDanger : colors.statusSuccess }}>{decisions.length}</Text>
              </View>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                {runningSessionCount > 0 ? `${runningSessionCount} 个活跃会话正在推进` : "需要你介入的目标会集中在这里"}
              </Text>
            </View>
            <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 10, paddingBottom: 24 }}>
              {decisions.length === 0 ? (
                <View style={{ paddingHorizontal: 8, paddingVertical: 24, alignItems: "center", gap: 8 }}>
                  <Icon name="Check" size={20} color={colors.statusSuccess} />
                  <Text style={{ fontSize: 12.5, fontWeight: "600", color: colors.statusSuccess }}>当前无待决策卡点</Text>
                  <Text style={{ fontSize: 11.5, lineHeight: 17, textAlign: "center", color: colors.foregroundMuted }}>所有活跃目标状态清晰</Text>
                </View>
              ) : null}
              {decisions.map(({ goal: g, decision }) => {
                const ancs = getAncestors(goals, g.id);
                const down = getDownstream(goals, g.id, false).filter((d) => d.status !== "done");
                const sevCol = decision.severity === "high" ? colors.statusDanger : colors.statusWarning;
                return (
                  <Pressable
                    key={`${g.id}-${decision.kind}`}
                    accessibilityRole="button"
                    accessibilityLabel={`${decision.tag}：${g.title}`}
                    accessibilityState={{ selected: selectedId === g.id }}
                    onPress={() => {
                      setFilter("all");
                      setFocusRootId(null);
                      selectGoal(g.id);
                    }}
                    style={{
                      padding: 10,
                      borderRadius: 10,
                      backgroundColor: selectedId === g.id ? palette.selected : palette.canvas,
                      borderWidth: hairline(),
                      borderColor: selectedId === g.id ? colors.accent : palette.borderStrong,
                      borderLeftWidth: 3,
                      borderLeftColor: sevCol,
                      gap: 5,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                        <LiveDot color={sevCol} size={6} />
                        <Text style={{ fontSize: 11, fontWeight: "700", color: sevCol }}>{decision.tag}</Text>
                      </View>
                      {down.length > 0 ? (
                        <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted, flexShrink: 1 }}>
                          影响：{down[0].title}
                        </Text>
                      ) : ancs.length > 0 ? (
                        <Text style={{ fontSize: 10.5, color: colors.foregroundMuted, fontFamily: MONO_FONT }}>L{ancs.length + 1}</Text>
                      ) : null}
                    </View>

                    {ancs.length > 0 ? (
                      <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted }}>
                        {ancs.map((a) => a.title).join(" › ")}
                      </Text>
                    ) : null}

                    <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "700", color: colors.foreground }}>
                      {g.identifier ? `${g.identifier} · ` : ""}{g.title}
                    </Text>
                    <Text numberOfLines={2} style={{ fontSize: 11.5, color: colors.foregroundMuted, lineHeight: 16 }}>
                      {decision.why}
                    </Text>

                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5, marginTop: 2 }}>
                      {decision.kind === "approval" && decision.serverId && decision.agentId ? (
                        <>
                          <ActionBtn
                            label="批准并继续"
                            size="xs"
                            variant="amber"
                            colors={colors}
                            palette={palette}
                            onPress={() =>
                              void handleAction(() => approvePermission(g.id, decision.serverId!, decision.agentId!, decision.requestId ?? undefined), "已放行权限")
                            }
                          />
                        </>
                      ) : decision.kind === "review" ? (
                        <>
                          <ActionBtn
                            label="验收完成"
                            size="xs"
                            variant="primary"
                            colors={colors}
                            palette={palette}
                            onPress={() => void handleAction(() => patchGoal({ id: g.id, status: "done" }), "已验收完成")}
                          />
                          {decision.serverId && decision.agentId ? (
                            <ActionBtn
                              label="打回继续"
                              size="xs"
                              colors={colors}
                              palette={palette}
                              onPress={() => void handleAction(() => resumeSession(g.id, decision.serverId!, decision.agentId!), "已打回继续推进")}
                            />
                          ) : null}
                        </>
                      ) : decision.kind === "overdue" ? (
                        <>
                          <ActionBtn
                            label="顺延 2 天"
                            size="xs"
                            variant="primary"
                            colors={colors}
                            palette={palette}
                            onPress={() => void handleAction(() => patchGoal({ id: g.id, dueAt: addDaysDeadline(2, nowMs, g.dueAt) }), "已顺延 2 天")}
                          />
                          <ActionBtn
                            label="标记完成"
                            size="xs"
                            colors={colors}
                            palette={palette}
                            onPress={() => void handleAction(() => patchGoal({ id: g.id, status: "done" }), "已标记完成")}
                          />
                        </>
                      ) : decision.kind === "session_stopped" ? (
                        <>
                          {decision.serverId && decision.agentId ? (
                            <ActionBtn
                              label="继续推进"
                              size="xs"
                              variant="primary"
                              colors={colors}
                              palette={palette}
                              onPress={() => void handleAction(() => resumeSession(g.id, decision.serverId!, decision.agentId!), "已发送恢复推进指令")}
                            />
                          ) : (
                            <ActionBtn
                              label="派新会话"
                              size="xs"
                              variant="primary"
                              colors={colors}
                              palette={palette}
                              onPress={() => void handleAction(() => dispatchSession({ goalId: g.id }), "已派发新会话")}
                            />
                          )}
                          <ActionBtn
                            label="送人审"
                            size="xs"
                            colors={colors}
                            palette={palette}
                            onPress={() => void handleAction(() => patchGoal({ id: g.id, status: "in_review" }), "已转为待人审")}
                          />
                        </>
                      ) : (
                        <>
                          <ActionBtn
                            label="⚡ 派会话推进"
                            size="xs"
                            variant="primary"
                            colors={colors}
                            palette={palette}
                            onPress={() => void handleAction(() => dispatchSession({ goalId: g.id }), "已派发新会话推进")}
                          />
                          <ActionBtn
                            label="暂缓顺延"
                            size="xs"
                            colors={colors}
                            palette={palette}
                            onPress={() => void handleAction(() => patchGoal({ id: g.id, status: "todo", dueAt: addDaysDeadline(7, nowMs, g.dueAt) }), "已暂缓顺延 7 天")}
                          />
                        </>
                      )}
                    </View>
                    {navigation ? g.sessions.map((session) => (
                      <Pressable
                        key={boundSessionKey(session)}
                        accessibilityRole="link"
                        accessibilityLabel={`查看会话：${liveSessions[boundSessionKey(session)]?.title || session.title || session.agentId}（${session.hostLabel || session.serverId}）`}
                        onPress={(event) => {
                          event.stopPropagation();
                          openSession(session.serverId, session.agentId);
                        }}
                        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 6, paddingVertical: 5, opacity: pressed ? 0.65 : 1 })}
                      >
                        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 11.5, color: colors.foregroundMuted }}>
                          {liveSessions[boundSessionKey(session)]?.title || session.title || session.agentId.slice(0, 8)}
                        </Text>
                        <Text style={{ fontSize: 11, color: colors.accent }}>查看会话 →</Text>
                      </Pressable>
                    )) : null}
                  </Pressable>
                );
              })}
            </ScrollView>
          </View>
        ) : null}

        {!isCompact ? (
          <PaneResizeHandle
            label={inspectorOpen ? "调整 Inbox 与 Goal 详情宽度" : "调整 Inbox 与 Goal 列表宽度"}
            value={paneWidths.inbox}
            min={MIN_PANE_WIDTHS.inbox}
            max={Math.min(MAX_INBOX_WIDTH, paneContentWidth - (inspectorOpen ? paneWidths.list + MIN_PANE_WIDTHS.detail : MIN_PANE_WIDTHS.list))}
            color={palette.borderStrong}
            activeColor={palette.accentSoft}
            onResize={(delta) => resizePane("inbox", delta)}
            onReset={() => setPaneSizes({ ...DEFAULT_PANE_SIZES })}
          />
        ) : null}

        {/* Goal diagnosis and decisions occupy the middle column on desktop. */}
        {!isCompact && inspectorOpen && selectedGoal ? (
          <GoalDetail
            goal={selectedGoal}
            allGoals={selectedHostGoals}
            radar={radar}
            liveSessions={selectedHostSnapshot?.liveSessions ?? {}}
            hosts={selectedHostSnapshot?.hosts ?? []}
            selfHostId={selectedHostId}
            nowMs={nowMs}
            busy={busy}
            compact={false}
            width={paneWidths.detail}
            colors={colors}
            palette={palette}
            onSelectGoal={selectGoal}
            onFocusSubtree={(id) => setFocusRootId(id)}
            onPatchGoal={(p) => handleAction(() => patchGoal(p))}
            onArchiveGoal={(id, arch) => handleAction(() => archiveGoal(id, arch), arch ? "已归档目标" : "已恢复目标")}
            onRemoveGoal={(id, cascade) => handleAction(() => removeGoal(id, cascade), "已删除目标")}
            onAddSubGoal={(pid, title) => handleAction(() => saveGoal({ title, description: "", parentId: pid }), "已拆解子目标")}
            onBindSession={(inp) => handleAction(() => bindSession(inp), "已绑定会话")}
            onUnbindSession={(gid, aid, sid) => handleAction(() => unbindSession(gid, aid, sid), "已解绑会话")}
            onApprovePermission={(sid, aid, reqId) => handleAction(() => approvePermission(selectedGoal.id, sid, aid, reqId), "已批准权限")}
            onResumeSession={(gid, sid, aid, prompt) => handleAction(() => resumeSession(gid, sid, aid, prompt), "已发送恢复推进指令")}
            onDispatchSession={(gid, sid) => handleAction(() => dispatchSession({ goalId: gid, serverId: sid }), "已派发新会话")}
            onLoadTimeline={(gid) => listTimeline(gid)}
            onAddComment={(inp) =>
            handleAction(
              () => addComment(inp),
              inp.nextStatus === "done" ? "已评论并验收完成" : inp.nextStatus === "in_progress" ? "已评论并打回继续" : "已发表评论",
            )
          }
            onDeleteComment={(gid, eid) => handleAction(() => deleteComment(gid, eid), "已删除评论")}
            onOpenSession={navigation ? openSession : undefined}
          />
        ) : !isCompact && inspectorOpen ? (
          <View accessibilityLabel="Goal 详情" style={{ width: paneWidths.detail, minWidth: 0, flexShrink: 0, backgroundColor: palette.surface, alignItems: "center", justifyContent: "center", padding: 24, gap: 8 }}>
            <Icon name="Target" size={24} color={colors.foregroundMuted} />
            <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>选择一个 Goal 查看详情</Text>
          </View>
        ) : null}
        {!isCompact && inspectorOpen ? (
          <PaneResizeHandle
            label="调整 Goal 详情与列表宽度"
            value={paneContentWidth - paneWidths.list}
            min={paneWidths.inbox + MIN_PANE_WIDTHS.detail}
            max={paneContentWidth - MIN_PANE_WIDTHS.list}
            color={palette.borderStrong}
            activeColor={palette.accentSoft}
            onResize={(delta) => resizePane("list", delta)}
            onReset={() => setPaneSizes({ ...DEFAULT_PANE_SIZES })}
          />
        ) : null}

        {!isCompact || compactPane === "goals" ? (
        <View accessibilityLabel="Goal 列表" style={{ flex: isCompact ? 1 : undefined, width: isCompact ? undefined : paneWidths.list, flexShrink: 0, minWidth: 0, minHeight: 0 }}>
          {/* Focus Subtree Breadcrumb Bar */}
          {focusGoal ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                paddingHorizontal: 18,
                paddingVertical: 7,
                backgroundColor: palette.accentSoft,
                borderBottomWidth: hairline(),
                borderBottomColor: palette.border,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 5, flex: 1 }}>
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>聚焦子树：</Text>
                <Pressable onPress={() => setFocusRootId(null)}>
                  <Text style={{ fontSize: 12, color: colors.accent, fontWeight: "600" }}>全部目标</Text>
                </Pressable>
                {getAncestors(goals, focusGoal.id).map((a) => (
                  <View key={a.id} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                    <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>/</Text>
                    <Pressable onPress={() => setFocusRootId(a.id)}>
                      <Text style={{ fontSize: 12, color: colors.accent }}>{a.title}</Text>
                    </Pressable>
                  </View>
                ))}
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>/</Text>
                <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foreground }}>{focusGoal.title}</Text>
              </View>
              <ActionBtn label="退出聚焦" size="xs" colors={colors} palette={palette} onPress={() => setFocusRootId(null)} />
            </View>
          ) : null}

          {Platform.OS === "web" && filter !== "archived" ? (
            <GoalDragTarget goalId={null} enabled={!busy} highlight={dropHighlight(null)} {...dragHandlers}>
              <View style={{ paddingHorizontal: 18, paddingVertical: 8, gap: 3, backgroundColor: draggedId ? palette.accentSoft : palette.canvas, borderBottomWidth: hairline(), borderBottomColor: palette.border }}>
                <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.accent }}>顶层目标 · 拖到这里移出父目标</Text>
                <Text accessibilityLiveRegion="polite" numberOfLines={1} style={{ fontSize: 10.5, color: dropPreview?.result.kind === "invalid" ? colors.statusDanger : colors.foregroundMuted }}>{dropHint}</Text>
              </View>
            </GoalDragTarget>
          ) : null}

          {view === "tree" ? (
            <ScrollView horizontal style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1 }}>
            <View style={{ flex: 1, minWidth: treeMinWidth }}>
              {/* Table Header */}
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 12,
                  paddingHorizontal: 18,
                  paddingVertical: 8,
                  borderBottomWidth: hairline(),
                  borderBottomColor: palette.border,
                  backgroundColor: palette.canvas,
                }}
              >
                <View style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>目标层级</Text>
                  {filter === "all" && goals.some((g) => !g.archivedAt && getChildren(goals, g.id, false).length > 0) ? (
                    <ActionBtn
                      label={anyCollapsed ? "展开全部" : "折叠到顶层"}
                      size="xs"
                      variant="ghost"
                      colors={colors}
                      palette={palette}
                      onPress={anyCollapsed ? expandAll : collapseToRoots}
                    />
                  ) : null}
                </View>
                {activeCols.map((c) => (
                  <View key={c.id} style={{ width: c.width, alignItems: c.align === "right" ? "flex-end" : "flex-start" }}>
                    <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>{c.label}</Text>
                  </View>
                ))}
              </View>

              {/* Single-Line Nested Rows */}
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingBottom: 48 }}>
                {treeRows.length === 0 ? (
                  <View style={{ padding: 44, alignItems: "center", gap: 6 }}>
                    <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
                      {filter === "archived" ? "暂无已归档目标" : "当前视角下没有目标，在下方回车即可快速创建"}
                    </Text>
                  </View>
                ) : (
                  treeRows.map(({ goal: g, depth, guides, isLast, hasChildren, info, flat }) => {
                    const isSelected = selectedId === g.id;
                    const isDepUp = Boolean(selectedGoal && selectedUpSet.has(g.id));
                    const isDepDown = Boolean(selectedGoal && selectedDownSet.has(g.id));
                    const ancs = flat ? getAncestors(goals, g.id) : [];

                    const rowBg = isSelected
                      ? palette.selected
                      : isDepUp
                        ? palette.warningSoft
                        : isDepDown
                          ? palette.accentSoft
                          : "transparent";

                    const leftAccent = isSelected
                      ? colors.accent
                      : isDepUp
                        ? colors.statusWarning
                        : isDepDown
                          ? colors.accent
                          : "transparent";

                    return (
                      <GoalDragTarget key={g.id} goalId={g.id} enabled={!busy && !g.archivedAt} highlight={dropHighlight(g.id)} dragging={draggedId === g.id} {...dragHandlers}>
                      <Pressable
                        onPress={() => selectGoal(g.id)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 12,
                          paddingHorizontal: 18,
                          paddingVertical: 9,
                          backgroundColor: pressed ? palette.hover : rowBg,
                          borderBottomWidth: hairline(),
                          borderBottomColor: palette.border,
                          borderLeftWidth: 2.5,
                          borderLeftColor: leftAccent,
                          opacity: g.status === "done" && !isSelected ? 0.58 : 1,
                        })}
                      >
                        {/* Title + Arbitrary-Depth Vertical Tree Guides */}
                        <View style={{ flex: 1, flexDirection: "row", alignItems: "center", minWidth: 0 }}>
                          {!flat && depth > 0 ? <TreeGuides guides={guides} isLast={isLast} borderColor={palette.borderStrong} /> : null}

                          {hasChildren ? (
                            <Pressable
                              hitSlop={6}
                              onPress={(e) => {
                                e.stopPropagation?.();
                                setCollapsed((prev) => ({ ...prev, [g.id]: !prev[g.id] }));
                              }}
                              style={{ width: 18, alignItems: "center", justifyContent: "center" }}
                            >
                              <Icon name={collapsed[g.id] ? "ChevronRight" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
                            </Pressable>
                          ) : (
                            <View style={{ width: depth === 0 ? 18 : 6 }} />
                          )}

                          <StatusRing
                            status={g.status}
                            level={info.level}
                            colors={colors}
                            size={15}
                            onPress={() =>
                              void handleAction(() =>
                                patchGoal({
                                  id: g.id,
                                  status: g.status === "todo" ? "in_progress" : g.status === "in_progress" ? "done" : "todo",
                                }),
                              )
                            }
                          />

                          <View style={{ flex: 1, minWidth: 0, marginLeft: 7 }}>
                            {ancs.length > 0 ? (
                              <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted }}>
                                {ancs.map((a) => a.title).join(" › ")}
                              </Text>
                            ) : null}
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0 }}>
                              {g.identifier ? (
                                <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                                  {g.identifier}
                                </Text>
                              ) : null}
                              <Text
                                numberOfLines={1}
                                style={{
                                  fontSize: 13,
                                  fontWeight: depth === 0 ? "600" : "500",
                                  color: g.status === "done" ? colors.foregroundMuted : colors.foreground,
                                  textDecorationLine: g.status === "done" ? "line-through" : "none",
                                  flexShrink: 1,
                                }}
                              >
                                {g.title}
                              </Text>
                              {!hostFilter && trackerHosts.length > 1 ? (
                                <Text numberOfLines={1} style={{ fontSize: 10, color: colors.foregroundMuted, maxWidth: 110 }}>@{goalHostLabel(g)}</Text>
                              ) : null}
                              {g.commentCount > 0 ? (
                                <Text accessibilityLabel={`${g.commentCount} 条评论`} style={{ fontSize: 10, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                                  评论 {g.commentCount}
                                </Text>
                              ) : null}
                              {g.keyResults?.length ? (
                                <Text accessibilityLabel={`关键结果 ${g.keyResults.filter((result) => result.completed).length}/${g.keyResults.length} 已达成`} style={{ fontSize: 10, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                                  KR {g.keyResults.filter((result) => result.completed).length}/{g.keyResults.length}
                                </Text>
                              ) : null}
                              {info.childTotal > 0 ? (
                                <View
                                  style={{
                                    paddingHorizontal: 5,
                                    paddingVertical: 1,
                                    borderRadius: 4,
                                    backgroundColor: palette.elevated,
                                    borderWidth: hairline(),
                                    borderColor: palette.border,
                                  }}
                                >
                                  <Text style={{ fontSize: 10, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                                    {info.childDone}/{info.childTotal}
                                  </Text>
                                </View>
                              ) : null}
                              {g.origin.kind === "handoff" ? (
                                <Text style={{ fontSize: 10, color: colors.accent }}>Handoff</Text>
                              ) : null}
                              {g.archivedAt ? (
                                <View style={{ flexDirection: "row", gap: 4 }}>
                                  <ActionBtn label="恢复" size="xs" colors={colors} palette={palette} onPress={() => void handleAction(() => archiveGoal(g.id, false), "已恢复目标")} />
                                  <ActionBtn
                                    label="删除"
                                    size="xs"
                                    variant="dangerGhost"
                                    colors={colors}
                                    palette={palette}
                                    onPress={() => void handleAction(() => removeGoal(g.id, false), "已彻底删除")}
                                  />
                                </View>
                              ) : null}
                            </View>
                          </View>
                        </View>

                        {/* Dynamic Customizable Columns */}
                        {activeCols.map((c) => renderColumnCell(c.id, g, info))}
                      </Pressable>
                      </GoalDragTarget>
                    );
                  })
                )}

                {/* Inline Rapid Goal Creation (no heavy modal!) */}
                {filter !== "archived" ? (
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 10,
                      paddingHorizontal: 20,
                      paddingVertical: 10,
                      borderBottomWidth: hairline(),
                      borderBottomColor: palette.border,
                    }}
                  >
                    <Icon name="Plus" size={14} color={colors.foregroundMuted} />
                    <TextInput
                      value={quickTitle}
                      onChangeText={setQuickTitle}
                      onSubmitEditing={() => void submitQuickGoal()}
                      placeholder={focusGoal ? `在「${focusGoal.title}」下快速拆解子目标（可用 #标签），回车添加…` : "输入新目标标题（可用 #标签 分类），回车直接加入追踪…"}
                      placeholderTextColor={colors.foregroundMuted}
                      style={{ flex: 1, fontSize: 13, color: colors.foreground, paddingVertical: 2 }}
                    />
                    {quickTitle.trim().length > 0 ? (
                      <ActionBtn label="回车创建" size="xs" variant="primary" colors={colors} palette={palette} onPress={() => void submitQuickGoal()} />
                    ) : null}
                  </View>
                ) : null}
              </ScrollView>
            </View>
            </ScrollView>
          ) : (
            /* View B: 14-Day Horizontal Timeline & Dependency Risk View */
            <View style={{ flex: 1, flexDirection: "row" }}>
              {/* Left Goal Tree Labels */}
              <View style={{ width: 220, borderRightWidth: hairline(), borderRightColor: palette.border, backgroundColor: palette.surface }}>
                <View
                  style={{
                    height: 40,
                    paddingHorizontal: 12,
                    justifyContent: "center",
                    borderBottomWidth: hairline(),
                    borderBottomColor: palette.border,
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>目标嵌套与健康度</Text>
                </View>
                <ScrollView style={{ flex: 1 }}>
                  {treeRows.map(({ goal: g, depth, info }) => (
                    <GoalDragTarget key={g.id} goalId={g.id} enabled={!busy && !g.archivedAt} highlight={dropHighlight(g.id)} dragging={draggedId === g.id} {...dragHandlers}>
                    <Pressable
                      onPress={() => selectGoal(g.id)}
                      style={{
                        height: 48,
                        paddingLeft: 10 + depth * 12,
                        paddingRight: 8,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 6,
                        borderBottomWidth: hairline(),
                        borderBottomColor: palette.border,
                        backgroundColor: selectedId === g.id ? palette.selected : "transparent",
                      }}
                    >
                      <StatusRing status={g.status} level={info.level} colors={colors} size={13} />
                      {g.identifier ? (
                        <Text style={{ fontSize: 10, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>{g.identifier}</Text>
                      ) : null}
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foreground }}>
                          {g.title}
                        </Text>
                        <Text numberOfLines={1} style={{ fontSize: 10, color: healthColor(info.level, colors) }}>
                          {!hostFilter && trackerHosts.length > 1 ? `@${goalHostLabel(g)} · ` : ""}{info.verdictText}
                        </Text>
                      </View>
                    </Pressable>
                    </GoalDragTarget>
                  ))}
                </ScrollView>
              </View>

              {/* Right 14-Day Calendar Tracks */}
              <ScrollView horizontal style={{ flex: 1 }}>
                <View style={{ width: timelineMeta.days.length * timelineMeta.dayW }}>
                  <View
                    style={{
                      height: 40,
                      flexDirection: "row",
                      borderBottomWidth: hairline(),
                      borderBottomColor: palette.border,
                      backgroundColor: palette.surface,
                    }}
                  >
                    {timelineMeta.days.map((d, i) => (
                      <View
                        key={i}
                        style={{
                          width: timelineMeta.dayW,
                          alignItems: "center",
                          justifyContent: "center",
                          borderRightWidth: hairline(),
                          borderRightColor: palette.border,
                          backgroundColor: d.isToday ? palette.accentSoft : "transparent",
                        }}
                      >
                        <Text style={{ fontSize: 11, fontFamily: MONO_FONT, fontWeight: d.isToday ? "700" : "400", color: d.isToday ? colors.accent : colors.foregroundMuted }}>
                          {d.label}
                        </Text>
                        <Text style={{ fontSize: 9.5, color: d.isToday ? colors.accent : colors.foregroundMuted, opacity: 0.75 }}>周{d.wd}</Text>
                      </View>
                    ))}
                  </View>

                  <ScrollView style={{ flex: 1 }}>
                    <View style={{ position: "relative" }}>
                      {/* Today vertical line */}
                      <View
                        pointerEvents="none"
                        style={{
                          position: "absolute",
                          top: 0,
                          bottom: 0,
                          left: 3 * timelineMeta.dayW + timelineMeta.dayW / 2,
                          width: 2,
                          backgroundColor: colors.accent,
                          opacity: 0.6,
                          zIndex: 3,
                        }}
                      />
                      {treeRows.map(({ goal: g, info }) => {
                        const sMs = parseDayStartMs(g.startAt) ?? Date.parse(g.startedAt ?? g.createdAt);
                        const eMs = parseDueEndMs(g.dueAt) ?? sMs + 3 * 86_400_000;
                        const x1 = Math.max(0, ((sMs - timelineMeta.startMs) / 86_400_000) * timelineMeta.dayW);
                        const x2 = Math.max(x1 + 96, ((eMs - timelineMeta.startMs) / 86_400_000) * timelineMeta.dayW);
                        const barBg =
                          info.level === "blocker"
                            ? palette.dangerSoft
                            : info.level === "risk"
                              ? palette.warningSoft
                              : info.level === "on_track"
                                ? palette.successSoft
                                : palette.surface;
                        const barBd =
                          info.level === "blocker"
                            ? palette.dangerBorder
                            : info.level === "risk"
                              ? palette.warningBorder
                              : info.level === "on_track"
                                ? palette.successBorder
                                : palette.borderStrong;
                        const barFg =
                          info.level === "blocker"
                            ? colors.statusDanger
                            : info.level === "risk"
                              ? colors.statusWarning
                              : info.level === "on_track"
                                ? colors.statusSuccess
                                : colors.foreground;

                        return (
                          <GoalDragTarget key={g.id} goalId={g.id} enabled={!busy && !g.archivedAt} highlight={dropHighlight(g.id)} dragging={draggedId === g.id} {...dragHandlers}>
                          <View
                            style={{
                              height: 48,
                              borderBottomWidth: hairline(),
                              borderBottomColor: palette.border,
                              position: "relative",
                              justifyContent: "center",
                            }}
                          >
                            <Pressable
                              onPress={() => selectGoal(g.id)}
                              style={{
                                position: "absolute",
                                left: x1,
                                width: Math.min(x2 - x1, timelineMeta.days.length * timelineMeta.dayW - x1 - 4),
                                height: 30,
                                borderRadius: 7,
                                paddingHorizontal: 8,
                                backgroundColor: barBg,
                                borderWidth: selectedId === g.id ? 1.5 : hairline(),
                                borderColor: selectedId === g.id ? colors.accent : barBd,
                                flexDirection: "row",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 6,
                                opacity: g.status === "done" ? 0.55 : 1,
                              }}
                            >
                              <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flex: 1, minWidth: 0 }}>
                                {info.subtreeRunning > 0 ? <LiveDot color={colors.statusSuccess} size={6} /> : null}
                                {info.upstreamRiskIds.length > 0 ? <Icon name="Link2" size={11} color={colors.statusWarning} /> : null}
                                <Text numberOfLines={1} style={{ fontSize: 11.5, fontWeight: "600", color: barFg, flex: 1 }}>
                                  {g.title}
                                </Text>
                              </View>
                              <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: barFg }}>{info.progress}%</Text>
                            </Pressable>
                          </View>
                          </GoalDragTarget>
                        );
                      })}
                    </View>
                  </ScrollView>
                </View>
              </ScrollView>
            </View>
          )}
        </View>
        ) : null}


      </View>
    </View>
  );
}
