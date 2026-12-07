import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  actOnGoal,
  archiveFinishedGoals,
  decideOperation,
  handleDriverAction,
  openStudioSession,
  releaseOperation,
  removeGoal,
  saveGoal,
  submitOperation,
  type Goal,
  type GoalInput,
  type GoalStatus,
} from "../shared/contracts";
import { GoalDetail } from "./goal-detail";
import { GoalModal } from "./goal-modal";
import { useMissionControl } from "./mission-store";
import { ActionButton, Pill, ViewModeToggle, type ViewMode } from "./primitives";
import {
  buildPalette,
  driverIcon,
  formatRelativeTime,
  hairline,
  LANES,
  laneColor,
  PRIORITY_META,
  priorityColor,
  STATUS_META,
  statusColor,
  type LaneId,
} from "./theme";

let rememberedGoalView: ViewMode = "cards";

const STATUS_ORDER: Record<GoalStatus, number> = {
  blocked: 0,
  review: 1,
  active: 2,
  queued: 3,
  done: 4,
  canceled: 5,
};

export function GoalsScreen({ theme, layout, navigation, params }: PluginScreenProps) {
  const colors = theme.colors;
  const palette = useMemo(() => buildPalette(colors), [colors]);
  const toast = useToast();
  const { snapshot, busy, error, refresh, mutate, clearError } = useMissionControl();

  const openStudioRpc = useRpc(openStudioSession);
  const saveGoalRpc = useRpc(saveGoal);
  const actGoalRpc = useRpc(actOnGoal);
  const archiveFinishedRpc = useRpc(archiveFinishedGoals);
  const removeGoalRpc = useRpc(removeGoal);
  const submitOpRpc = useRpc(submitOperation);
  const decideOpRpc = useRpc(decideOperation);
  const releaseOpRpc = useRpc(releaseOperation);
  const driverActRpc = useRpc(handleDriverAction);

  const [width, setWidth] = useState(0);
  const [viewMode, setViewModeState] = useState<ViewMode>(rememberedGoalView);
  const [query, setQuery] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [phoneLane, setPhoneLane] = useState<LaneId>("active");
  const [selectedGoalId, setSelectedGoalId] = useState<string | null>(params?.goalId ?? null);
  const [editingGoal, setEditingGoal] = useState<Goal | null>(null);
  const [creating, setCreating] = useState(false);

  const setViewMode = (next: ViewMode) => {
    rememberedGoalView = next;
    setViewModeState(next);
  };

  useEffect(() => {
    if (params?.goalId) {
      setSelectedGoalId(params.goalId);
      setShowArchived(false);
    }
  }, [params?.goalId]);

  const goals = snapshot?.goals ?? [];
  const resources = snapshot?.resources ?? [];
  const operations = snapshot?.operations ?? [];

  const resMap = useMemo(() => new Map(resources.map((r) => [r.id, r])), [resources]);
  const selectedGoal = useMemo(() => (selectedGoalId ? goals.find((g) => g.id === selectedGoalId) ?? null : null), [selectedGoalId, goals]);
  const activeGoals = useMemo(() => goals.filter((g) => !g.archivedAt), [goals]);
  const archivedGoals = useMemo(() => goals.filter((g) => Boolean(g.archivedAt)).sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? "")), [goals]);
  const finishedActiveCount = useMemo(() => activeGoals.filter((g) => g.status === "done" || g.status === "canceled").length, [activeGoals]);

  const filteredGoals = useMemo(() => {
    const q = query.trim().toLocaleLowerCase();
    const source = showArchived ? archivedGoals : activeGoals;
    return [...source]
      .sort((a, b) => {
        if (showArchived) return (b.archivedAt ?? "").localeCompare(a.archivedAt ?? "");
        if (viewMode === "cards") {
          return STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || a.priority - b.priority || b.updatedAt.localeCompare(a.updatedAt);
        }
        return a.priority - b.priority || b.updatedAt.localeCompare(a.updatedAt);
      })
      .filter((g) => !q || [g.title, g.intent, g.summary ?? ""].join(" ").toLocaleLowerCase().includes(q));
  }, [activeGoals, archivedGoals, showArchived, query, viewMode]);

  const compact = layout.compact || (width > 0 && width < 760);
  const dockedDetail = !compact && width >= 1020 && selectedGoal !== null;

  const gridPadding = compact ? 12 : 16;
  const gridGap = 10;
  const availWidth = Math.max(0, Math.min(dockedDetail ? width - 390 : width, 1280) - gridPadding * 2);
  const gridCols = availWidth >= 880 ? 3 : availWidth >= 520 ? 2 : 1;
  const cardWidth = gridCols > 1 ? Math.floor((availWidth - gridGap * (gridCols - 1)) / gridCols) : undefined;

  async function handleStartCreateGoal() {
    if (creating) return;
    setCreating(true);
    clearError();
    try {
      const { agentId } = await openStudioRpc({ kind: "goal" });
      if (navigation) {
        navigation.openAgent({ agentId });
      } else {
        toast.show("已开启目标创建会话", { variant: "success" });
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  }

  function handleSaveGoal(input: GoalInput) {
    void mutate(() => saveGoalRpc(input), "已保存", () => {
      setEditingGoal(null);
    });
  }

  function handleGoalAct(id: string, action: "resume" | "relay" | "complete" | "cancel" | "archive" | "unarchive", fb?: string) {
    const labels: Record<typeof action, string> = {
      resume: "已重新排队",
      relay: "已接力",
      complete: "已完成",
      cancel: "已取消",
      archive: "已归档",
      unarchive: "已取消归档",
    };
    void mutate(() => actGoalRpc({ id, action, feedback: fb }), labels[action], () => {
      if (action === "archive" && !showArchived && selectedGoalId === id) setSelectedGoalId(null);
    });
  }

  function handleRemoveGoal(id: string) {
    void mutate(() => removeGoalRpc({ id }), "已删除", () => {
      if (selectedGoalId === id) setSelectedGoalId(null);
    });
  }

  const renderDetail = (goal: Goal, embedded: boolean) => (
    <GoalDetail
      goal={goal}
      goals={goals}
      resources={resources}
      operations={operations}
      colors={colors}
      palette={palette}
      busy={busy}
      navigation={navigation}
      embedded={embedded}
      onClose={() => setSelectedGoalId(null)}
      onSelectGoal={(g) => setSelectedGoalId(g.id)}
      onEdit={(g) => { clearError(); setEditingGoal(g); }}
      onAct={handleGoalAct}
      onRemove={handleRemoveGoal}
      onSubmitOp={(input) => void mutate(() => submitOpRpc(input), "已提交")}
      onDecideOp={(opId, decision, itemId, payloadPatch, note) => void mutate(() => decideOpRpc({ opId, decision, itemId, payloadPatch, note }), decision === "approve" ? "已批准" : "已拒绝")}
      onReleaseOp={(opId) => void mutate(() => releaseOpRpc({ opId }), "已归还")}
      onDriverAction={(opId, action) => void mutate(() => driverActRpc({ opId, action }), "已提醒")}
    />
  );

  const renderGoalCard = (g: Goal, opts: { showStatus: boolean; grid?: boolean; archived?: boolean }) => {
    const selected = selectedGoalId === g.id;
    const priority = PRIORITY_META.find((p) => p.value === g.priority) ?? PRIORITY_META[2];
    const gOps = operations.filter((o) => o.ownerId === g.id);
    const activeHandles = gOps.filter((o) => o.kind === "acquire" && o.status === "active");
    const pendingWrites = gOps.filter((o) => o.kind === "write" && o.status === "pending");
    const pendingAcq = gOps.filter((o) => o.kind === "acquire" && o.status === "pending");
    const unmetDeps = g.dependencies.filter((id) => goals.find((x) => x.id === id)?.status !== "done").length;

    const previewText =
      g.status === "blocked" && g.blockReason
        ? { text: g.blockReason.summary, color: colors.statusWarning }
        : g.status === "review" && g.summary
          ? { text: g.summary, color: colors.statusSuccess }
          : opts.grid && g.intent
            ? { text: g.intent, color: colors.foregroundMuted }
            : null;

    const hasFooterPills = unmetDeps > 0 || pendingWrites.length > 0 || pendingAcq.length > 0 || activeHandles.length > 0;

    return (
      <Pressable
        key={g.id}
        onPress={() => setSelectedGoalId((cur) => (cur === g.id ? null : g.id))}
        style={{
          ...(opts.grid ? (cardWidth ? { width: cardWidth } : { width: "100%" }) : {}),
          minHeight: opts.grid ? 116 : undefined,
          padding: opts.grid ? 13 : 10,
          borderRadius: 10,
          borderWidth: hairline(),
          borderColor: selected ? palette.cardSelectedBorder : g.status === "blocked" ? palette.warningBorder : g.status === "review" ? palette.successBorder : palette.cardBorder,
          backgroundColor: selected ? palette.cardSelected : palette.card,
          justifyContent: opts.grid ? "space-between" : "flex-start",
          gap: 7,
        }}
      >
        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              {opts.showStatus ? <Pill colors={colors} palette={palette} dotColor={statusColor(g.status, colors)} label={STATUS_META[g.status].label} /> : null}
              {g.priority <= 1 ? <Text style={{ color: priorityColor(g.priority, colors), fontSize: 11, fontWeight: "700" }}>{priority.short}</Text> : null}
            </View>
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{formatRelativeTime(opts.archived ? (g.archivedAt ?? g.updatedAt) : g.updatedAt)}</Text>
          </View>

          <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: opts.grid ? 14 : 13.5, fontWeight: "600", lineHeight: 19 }}>{g.title}</Text>

          {previewText ? (
            <Text numberOfLines={2} style={{ color: previewText.color, fontSize: 12, lineHeight: 17 }}>{previewText.text}</Text>
          ) : null}
        </View>

        {opts.archived ? (
          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 5 }}>
            <ActionButton colors={colors} palette={palette} size="xs" icon="ArchiveRestore" disabled={busy} onPress={() => handleGoalAct(g.id, "unarchive")}>取消归档</ActionButton>
            <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Trash2" accessibilityLabel="删除" disabled={busy} onPress={() => handleRemoveGoal(g.id)} />
          </View>
        ) : hasFooterPills ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
            {unmetDeps > 0 ? <Pill colors={colors} palette={palette} icon="Lock" label={`等 ${unmetDeps}`} /> : null}
            {pendingWrites.length > 0 ? <Pill colors={colors} palette={palette} tone="success" label="待写入" /> : null}
            {pendingAcq.length > 0 ? <Pill colors={colors} palette={palette} tone="warning" label="待批" /> : null}
            {activeHandles.slice(0, opts.grid ? 3 : 2).map((op) => {
              const res = resMap.get(op.resourceId);
              const item = res?.items.find((i) => i.id === op.itemId);
              return <Pill key={op.id} colors={colors} palette={palette} icon={driverIcon(res?.driverType ?? "generic")} label={item?.name ?? res?.name ?? op.resourceId} />;
            })}
          </View>
        ) : null}
      </Pressable>
    );
  };

  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ flex: 1, backgroundColor: palette.page }}>
      {/* Top Bar */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: compact ? 12 : 16, paddingVertical: 8, borderBottomWidth: hairline(), borderBottomColor: palette.laneBorder }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
          <Icon name="Target" size={15} color={colors.accent} />
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>{showArchived ? "已归档" : "目标"}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{showArchived ? archivedGoals.length : activeGoals.length}</Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          {!showArchived && viewMode === "cards" && finishedActiveCount > 0 ? (
            <ActionButton colors={colors} palette={palette} size="sm" variant="ghost" icon="Archive" disabled={busy} onPress={() => void mutate(() => archiveFinishedRpc({}), "已全部归档")}>
              {compact ? undefined : `归档已结束`}
            </ActionButton>
          ) : null}

          {archivedGoals.length > 0 || showArchived ? (
            <ActionButton
              colors={colors}
              palette={palette}
              size="sm"
              variant={showArchived ? "primary" : "default"}
              icon="Archive"
              onPress={() => { setShowArchived((v) => !v); setSelectedGoalId(null); }}
            >
              {compact ? String(archivedGoals.length) : showArchived ? "返回" : `归档 ${archivedGoals.length}`}
            </ActionButton>
          ) : null}

          {!compact ? (
            <View style={{ flexDirection: "row", alignItems: "center", width: 155, height: 30, paddingHorizontal: 8, gap: 5, borderRadius: 7, borderWidth: hairline(), borderColor: query ? colors.accent : palette.pillBorder, backgroundColor: palette.lane }}>
              <Icon name="Search" size={13} color={colors.foregroundMuted} />
              <TextInput accessibilityLabel="搜索" value={query} onChangeText={setQuery} placeholder="搜索" placeholderTextColor={colors.foregroundMuted} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 12.5, paddingVertical: 0 }} />
              {query ? <Pressable onPress={() => setQuery("")}><Icon name="X" size={12} color={colors.foregroundMuted} /></Pressable> : null}
            </View>
          ) : null}

          <ViewModeToggle value={viewMode} onChange={setViewMode} colors={colors} palette={palette} />

          <ActionButton colors={colors} palette={palette} size="sm" variant="primary" icon="Sparkles" disabled={busy || creating} onPress={() => void handleStartCreateGoal()}>
            {compact ? undefined : creating ? "开启中…" : "新建"}
          </ActionButton>
        </View>
      </View>

      {error ? (
        <View accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, paddingHorizontal: 16, paddingVertical: 7, backgroundColor: palette.dangerSoft, borderBottomWidth: hairline(), borderBottomColor: palette.dangerBorder }}>
          <Text numberOfLines={2} style={{ color: colors.statusDanger, fontSize: 12.5, flex: 1 }}>{error}</Text>
          <ActionButton colors={colors} palette={palette} size="xs" icon="RefreshCw" onPress={() => void refresh()}>刷新</ActionButton>
        </View>
      ) : null}

      {showArchived ? (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: gridPadding, maxWidth: 1280, width: "100%", alignSelf: "center", paddingBottom: 40 }}>
            {filteredGoals.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 13, textAlign: "center", paddingVertical: 48 }}>暂无已归档目标</Text>
            ) : viewMode === "cards" ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: gridGap }}>
                {filteredGoals.map((g) => renderGoalCard(g, { showStatus: true, grid: true, archived: true }))}
              </View>
            ) : (
              <View style={{ gap: 8, maxWidth: 860, width: "100%", alignSelf: "center" }}>
                {filteredGoals.map((g) => (
                  <Pressable key={g.id} onPress={() => setSelectedGoalId((cur) => (cur === g.id ? null : g.id))} style={{ padding: 12, borderRadius: 9, borderWidth: hairline(), borderColor: selectedGoalId === g.id ? palette.cardSelectedBorder : palette.laneBorder, backgroundColor: selectedGoalId === g.id ? palette.cardSelected : palette.card, flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <Pill colors={colors} palette={palette} dotColor={statusColor(g.status, colors)} label={STATUS_META[g.status].label} />
                        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{formatRelativeTime(g.archivedAt ?? g.updatedAt)}</Text>
                      </View>
                      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13.5, fontWeight: "600" }}>{g.title}</Text>
                    </View>
                    <View style={{ flexDirection: "row", gap: 5 }}>
                      <ActionButton colors={colors} palette={palette} size="xs" icon="ArchiveRestore" disabled={busy} onPress={() => handleGoalAct(g.id, "unarchive")}>取消归档</ActionButton>
                      <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Trash2" accessibilityLabel="删除" disabled={busy} onPress={() => handleRemoveGoal(g.id)} />
                    </View>
                  </Pressable>
                ))}
              </View>
            )}
          </ScrollView>
          {dockedDetail && selectedGoal ? renderDetail(selectedGoal, true) : null}
        </View>
      ) : snapshot && activeGoals.length === 0 ? (
        <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 24 }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 13.5 }}>暂无目标</Text>
          <ActionButton colors={colors} palette={palette} variant="primary" icon="Sparkles" disabled={busy || creating} onPress={() => void handleStartCreateGoal()}>
            {creating ? "开启中…" : "新建目标"}
          </ActionButton>
        </View>
      ) : viewMode === "cards" ? (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: gridPadding, maxWidth: 1280, width: "100%", alignSelf: "center", paddingBottom: 40 }}>
            {filteredGoals.length === 0 ? (
              <Text style={{ color: colors.foregroundMuted, fontSize: 13, textAlign: "center", paddingVertical: 48 }}>无匹配目标</Text>
            ) : (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: gridGap }}>
                {filteredGoals.map((g) => renderGoalCard(g, { showStatus: true, grid: true }))}
              </View>
            )}
          </ScrollView>
          {dockedDetail && selectedGoal ? renderDetail(selectedGoal, true) : null}
        </View>
      ) : compact ? (
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: "row", padding: 6, gap: 4, borderBottomWidth: hairline(), borderBottomColor: palette.laneBorder, backgroundColor: palette.lane }}>
            {LANES.map((lane) => {
              const count = filteredGoals.filter((g) => lane.statuses.includes(g.status)).length;
              const active = phoneLane === lane.id;
              return (
                <Pressable key={lane.id} onPress={() => setPhoneLane(lane.id)} style={{ flex: 1, flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 4, paddingVertical: 6, borderRadius: 6, backgroundColor: active ? palette.card : "transparent" }}>
                  <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontSize: 12, fontWeight: active ? "600" : "500" }}>{lane.title}</Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{count}</Text>
                </Pressable>
              );
            })}
          </View>
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 12, gap: 8, paddingBottom: 40 }}>
            {(() => {
              const lane = LANES.find((l) => l.id === phoneLane) ?? LANES[0];
              const items = filteredGoals.filter((g) => lane.statuses.includes(g.status));
              return items.length === 0 ? (
                <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, textAlign: "center", paddingVertical: 32 }}>空</Text>
              ) : (
                items.map((g) => renderGoalCard(g, { showStatus: lane.statuses.length > 1 }))
              );
            })()}
          </ScrollView>
        </View>
      ) : (
        <View style={{ flex: 1, flexDirection: "row", minHeight: 0 }}>
          <ScrollView horizontal showsHorizontalScrollIndicator style={{ flex: 1 }} contentContainerStyle={{ flexGrow: 1, flexDirection: "row", gap: 10, padding: 12, alignItems: "stretch" }}>
            {LANES.map((lane) => {
              const items = filteredGoals.filter((g) => lane.statuses.includes(g.status));
              return (
                <View key={lane.id} style={{ flex: 1, minWidth: 245, maxWidth: 420, borderRadius: 10, borderWidth: hairline(), borderColor: palette.laneBorder, backgroundColor: palette.lane, overflow: "hidden" }}>
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 11, height: 36, borderBottomWidth: hairline(), borderBottomColor: palette.laneBorder }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Icon name={lane.icon} size={13} color={laneColor(lane.id, colors)} />
                      <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>{lane.title}</Text>
                      <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>{items.length}</Text>
                    </View>
                    {lane.id === "done" && items.length > 0 ? (
                      <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Archive" disabled={busy} onPress={() => void mutate(() => archiveFinishedRpc({}), "已全部归档")}>
                        归档
                      </ActionButton>
                    ) : null}
                  </View>
                  <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 8, gap: 8, paddingBottom: 20 }}>
                    {items.map((g) => renderGoalCard(g, { showStatus: lane.statuses.length > 1 }))}
                  </ScrollView>
                </View>
              );
            })}
          </ScrollView>
          {dockedDetail && selectedGoal ? renderDetail(selectedGoal, true) : null}
        </View>
      )}

      <Modal title={selectedGoal?.title ?? "详情"} open={Boolean(selectedGoal && !dockedDetail && !editingGoal)} onOpenChange={(next) => { if (!next) setSelectedGoalId(null); }}>
        <Modal.Content>
          {selectedGoal ? renderDetail(selectedGoal, false) : null}
        </Modal.Content>
      </Modal>

      <GoalModal
        editing={editingGoal}
        goals={goals}
        resources={resources}
        colors={colors}
        palette={palette}
        busy={busy}
        submitError={editingGoal ? error : null}
        onClose={() => setEditingGoal(null)}
        onSubmit={handleSaveGoal}
      />
    </View>
  );
}
