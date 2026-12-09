import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { copyText, Icon, Markdown, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { Goal, GoalPatch, GoalStatus, GoalTimelineListOutput, HostInfo, LiveSession, RecoveryMode } from "../shared/contracts";
import { isSessionActive } from "../shared/computation";
import { normalizeLabels } from "../shared/labels";
import { ComputationTasks } from "./computation-tasks";
import { GoalTimeline } from "./goal-timeline";
import {
  boundSessionKey,
  formatClock,
  formatDuration,
  getAncestors,
  getChildren,
  getDescendants,
  getDownstream,
  wouldCreateDepCycle,
  type GoalHealth,
} from "../shared/health";
import { addDaysDeadline, deadlineTimezoneLabel, formatDeadlineAt, formatDeadlineInput, parseDeadlineInput } from "../shared/deadline";
import { KeyResults } from "./key-results";
import { ActionBtn, LiveDot, MONO_FONT, SectionHeader, StatusRing } from "./primitives";
import {
  dueDatePresets,
  hairline,
  healthColor,
  labelStyle,
  RECOVERY_MODE_META,
  sessionVisual,
  STATUS_META,
  STATUS_ORDER,
  type Colors,
  type GoalPalette,
} from "./theme";

export interface GoalDetailProps {
  goal: Goal;
  allGoals: readonly Goal[];
  radar: ReadonlyMap<string, GoalHealth>;
  liveSessions: Readonly<Record<string, LiveSession>>;
  hosts: readonly HostInfo[];
  selfHostId: string;
  nowMs: number;
  busy: boolean;
  compact: boolean;
  width?: number;
  colors: Colors;
  palette: GoalPalette;
  onCloseMobile?: () => void;
  onSelectGoal: (id: string) => void;
  onFocusSubtree: (id: string | null) => void;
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
  onDispatchSession: (goalId: string, serverId?: string) => Promise<unknown>;
  onLoadTimeline?: (goalId: string) => Promise<GoalTimelineListOutput>;
  onAddComment?: (input: { goalId: string; body: string; nextStatus?: GoalStatus }) => Promise<unknown>;
  onDeleteComment?: (goalId: string, entryId: string) => Promise<unknown>;
  onOpenSession?: (serverId: string, agentId: string) => void;
}

export function GoalDetail({
  goal,
  allGoals,
  radar,
  liveSessions,
  hosts,
  selfHostId,
  nowMs,
  busy,
  compact,
  width = 416,
  colors,
  palette,
  onCloseMobile,
  onSelectGoal,
  onFocusSubtree,
  onPatchGoal,
  onArchiveGoal,
  onRemoveGoal,
  onAddSubGoal,
  onBindSession,
  onUnbindSession,
  onApprovePermission,
  onResumeSession,
  onDispatchSession,
  onLoadTimeline,
  onAddComment,
  onDeleteComment,
  onOpenSession,
}: GoalDetailProps) {
  const toast = useToast();
  const info = radar.get(goal.id);
  const ancestors = useMemo(() => getAncestors(allGoals, goal.id), [allGoals, goal.id]);
  const children = useMemo(() => getChildren(allGoals, goal.id, Boolean(goal.archivedAt)), [allGoals, goal.id, goal.archivedAt]);
  const allDescCount = useMemo(() => getDescendants(allGoals, goal.id, true).length, [allGoals, goal.id]);
  const downstream = useMemo(() => getDownstream(allGoals, goal.id, false), [allGoals, goal.id]);

  // Inline editable title & description
  const [titleDraft, setTitleDraft] = useState(goal.title);
  const [descDraft, setDescDraft] = useState(goal.description);
  const [titleDirty, setTitleDirty] = useState(false);
  const [descDirty, setDescDirty] = useState(false);
  const [descMode, setDescMode] = useState<"edit" | "preview">(goal.description.trim() ? "preview" : "edit");
  const [diagnosisExpanded, setDiagnosisExpanded] = useState(false);

  // Inline pickers & confirms
  const [activePanel, setActivePanel] = useState<"none" | "parent" | "delete" | "due" | "session" | "dep" | "dispatch" | "recovery" | "labels">("none");
  const [customDue, setCustomDue] = useState(formatDeadlineInput(goal.dueAt));
  const [sessionSearch, setSessionSearch] = useState("");
  const [labelDraft, setLabelDraft] = useState("");
  const [subTitle, setSubTitle] = useState("");

  useEffect(() => {
    setTitleDraft(goal.title);
    setDescDraft(goal.description);
    setTitleDirty(false);
    setDescDirty(false);
    setDescMode(goal.description.trim() ? "preview" : "edit");
    setDiagnosisExpanded(false);
    setCustomDue(formatDeadlineInput(goal.dueAt));
    setActivePanel("none");
    setSessionSearch("");
    setLabelDraft("");
  }, [goal.id]);

  useEffect(() => {
    if (!titleDirty) setTitleDraft(goal.title);
  }, [goal.title, titleDirty]);

  useEffect(() => {
    if (!descDirty) setDescDraft(goal.description);
    else if (descDraft === goal.description) setDescDirty(false);
  }, [goal.description, descDirty, descDraft]);

  const togglePanel = (p: typeof activePanel) => {
    if (p === "due" && activePanel !== "due") setCustomDue(formatDeadlineInput(goal.dueAt));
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
      return;
    }
    setTitleDirty(false);
    if (next !== goal.title) {
      await onPatchGoal({ id: goal.id, title: next });
    }
  };

  const commitDesc = async () => {
    const next = descDraft;
    if (next !== goal.description) {
      await onPatchGoal({ id: goal.id, description: next });
    } else {
      setDescDirty(false);
    }
  };

  // Eligible parents (nested list excluding self & descendants)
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

  // Eligible prerequisites (cycle-safe)
  const eligibleDeps = useMemo(
    () => allGoals.filter((x) => !x.archivedAt && x.id !== goal.id && !goal.dependencies.includes(x.id) && !wouldCreateDepCycle(allGoals, goal.id, x.id)),
    [allGoals, goal.id, goal.dependencies],
  );

  // Available cross-host sessions not yet bound to this goal
  const availableSessions = useMemo(() => {
    const boundKeys = new Set(goal.sessions.map(boundSessionKey));
    const q = sessionSearch.trim().toLowerCase();
    return Object.values(liveSessions)
      .filter((s) => !s.background && !boundKeys.has(s.key))
      .filter((s) => {
        if (!q) return true;
        return (
          s.title.toLowerCase().includes(q) ||
          s.hostLabel.toLowerCase().includes(q) ||
          (s.workspaceName ?? "").toLowerCase().includes(q) ||
          s.provider.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        const rank = (s: LiveSession) => (s.attentionReason === "permission" ? 0 : isSessionActive(s) ? 1 : s.status === "idle" ? 2 : 3);
        return rank(a) - rank(b);
      });
  }, [liveSessions, goal.sessions, sessionSearch]);

  const onlineHosts = useMemo(() => hosts.filter((h) => h.self || h.status === "online"), [hosts]);
  const presets = useMemo(() => dueDatePresets(nowMs, goal.dueAt), [nowMs, goal.dueAt]);

  if (!info) return null;

  const hColor = healthColor(info.level, colors);
  const diagnosisReasons = diagnosisExpanded ? info.reasons : info.reasons.slice(0, 1);
  const diagBg =
    info.level === "blocker"
      ? palette.dangerSoft
      : info.level === "risk"
        ? palette.warningSoft
        : info.level === "on_track"
          ? palette.successSoft
          : palette.canvas;
  const diagBd =
    info.level === "blocker"
      ? palette.dangerBorder
      : info.level === "risk"
        ? palette.warningBorder
        : info.level === "on_track"
          ? palette.successBorder
          : palette.borderStrong;

  const submitSub = async () => {
    const t = subTitle.trim();
    if (!t) return;
    setSubTitle("");
    await onAddSubGoal(goal.id, t);
  };

  return (
    <View
      style={{
        flex: compact ? 1 : undefined,
        width: compact ? undefined : width,
        minWidth: 0,
        minHeight: 0,
        flexShrink: 0,
        backgroundColor: palette.surface,
      }}
    >
      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 14, paddingBottom: 36, gap: 15 }}
      >
        {/* Top Ancestor Breadcrumb + Mobile Back */}
        <View style={{ gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 5, flex: 1 }}>
              {compact && onCloseMobile ? (
                <ActionBtn label="返回" icon="ArrowLeft" size="xs" colors={colors} palette={palette} onPress={onCloseMobile} />
              ) : null}
              <Pressable onPress={() => onFocusSubtree(null)}>
                <Text style={{ fontSize: 11.5, color: colors.accent }}>全部目标</Text>
              </Pressable>
              {ancestors.map((a) => (
                <View key={a.id} style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                  <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>/</Text>
                  <Pressable onPress={() => onSelectGoal(a.id)}>
                    <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.accent, maxWidth: 110 }}>
                      {a.title}
                    </Text>
                  </Pressable>
                </View>
              ))}
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>/</Text>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted, fontFamily: MONO_FONT }}>L{ancestors.length + 1}</Text>
              {goal.identifier ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`复制短编号 ${goal.identifier}`}
                  onPress={() => void copyIdentifier()}
                  style={{
                    paddingHorizontal: 6,
                    paddingVertical: 1.5,
                    borderRadius: 4,
                    backgroundColor: palette.elevated,
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                  }}
                >
                  <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, fontWeight: "700", color: colors.foreground }}>
                    {goal.identifier}
                  </Text>
                </Pressable>
              ) : null}
            </View>
            <ActionBtn
              label="复制路径"
              icon="Copy"
              size="xs"
              style={{ flexShrink: 0 }}
              colors={colors}
              palette={palette}
              onPress={() => void copyGoalPath()}
            />
          </View>

          {/* Status Segmented Control + Lifecycle Actions */}
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
            <View
              style={{
                flexDirection: "row",
                backgroundColor: palette.canvas,
                borderWidth: hairline(),
                borderColor: palette.border,
                borderRadius: 7,
                padding: 2,
                gap: 2,
              }}
            >
              {STATUS_ORDER.map((st) => {
                const active = goal.status === st;
                const activeColor =
                  st === "done"
                    ? colors.statusSuccess
                    : st === "in_review"
                      ? colors.statusWarning
                      : st === "in_progress"
                        ? colors.accent
                        : colors.foreground;
                return (
                  <Pressable
                    key={st}
                    disabled={busy}
                    onPress={() => void onPatchGoal({ id: goal.id, status: st as GoalStatus })}
                    style={{
                      paddingVertical: 4,
                      paddingHorizontal: 8,
                      borderRadius: 5,
                      backgroundColor: active ? palette.elevated : "transparent",
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: active ? "700" : "500", color: active ? activeColor : colors.foregroundMuted }}>
                      {STATUS_META[st].label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>

            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              {!goal.archivedAt && children.length > 0 ? (
                <ActionBtn label="聚焦" size="xs" colors={colors} palette={palette} onPress={() => onFocusSubtree(goal.id)} />
              ) : null}
              {!goal.archivedAt ? (
                <ActionBtn label="层级" size="xs" variant={activePanel === "parent" ? "primary" : "default"} colors={colors} palette={palette} onPress={() => togglePanel("parent")} />
              ) : null}
              {goal.archivedAt ? (
                <ActionBtn label="恢复" size="xs" variant="primary" colors={colors} palette={palette} onPress={() => void onArchiveGoal(goal.id, false)} />
              ) : (
                <ActionBtn label="归档" size="xs" colors={colors} palette={palette} onPress={() => void onArchiveGoal(goal.id, true)} />
              )}
              <ActionBtn label="删除" size="xs" variant="dangerGhost" colors={colors} palette={palette} onPress={() => togglePanel("delete")} />
            </View>
          </View>

          {/* Custom Labels (replaces built-in priorities) */}
          <View style={{ gap: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted, marginRight: 2 }}>标签</Text>
              {(goal.labels ?? []).map((label) => {
                const tone = labelStyle(label, colors, palette);
                return (
                  <Pressable
                    key={label}
                    accessibilityRole="button"
                    accessibilityLabel={`移除标签 ${label}`}
                    disabled={busy || Boolean(goal.archivedAt)}
                    onPress={() => void toggleLabel(label)}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                      borderRadius: 999,
                      backgroundColor: tone.bg,
                      borderWidth: hairline(),
                      borderColor: tone.border,
                    }}
                  >
                    <Text style={{ fontSize: 11, fontWeight: "600", color: tone.text }}>#{label}</Text>
                    {!goal.archivedAt ? <Text style={{ fontSize: 10.5, color: tone.text, opacity: 0.75 }}>×</Text> : null}
                  </Pressable>
                );
              })}
              {!goal.archivedAt ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="管理标签"
                  disabled={busy}
                  onPress={() => togglePanel("labels")}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 999,
                    borderWidth: hairline(),
                    borderStyle: "dashed",
                    borderColor: activePanel === "labels" ? colors.accent : palette.borderStrong,
                    backgroundColor: activePanel === "labels" ? palette.accentSoft : "transparent",
                  }}
                >
                  <Text style={{ fontSize: 11, color: activePanel === "labels" ? colors.accent : colors.foregroundMuted }}>
                    + 标签
                  </Text>
                </Pressable>
              ) : null}
            </View>

            {activePanel === "labels" && !goal.archivedAt ? (
              <View
                style={{
                  padding: 10,
                  borderRadius: 9,
                  backgroundColor: palette.elevated,
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  gap: 8,
                }}
              >
                <View style={{ flexDirection: "row", gap: 6 }}>
                  <TextInput
                    value={labelDraft}
                    onChangeText={setLabelDraft}
                    onSubmitEditing={() => void submitNewLabel()}
                    accessibilityLabel="新标签名称"
                    placeholder="输入自定义标签（如 紧急 / bug / P0），回车添加…"
                    placeholderTextColor={colors.foregroundMuted}
                    style={{
                      flex: 1,
                      fontSize: 12,
                      color: colors.foreground,
                      backgroundColor: palette.surface,
                      borderWidth: hairline(),
                      borderColor: palette.borderStrong,
                      borderRadius: 6,
                      paddingVertical: 5,
                      paddingHorizontal: 8,
                    }}
                  />
                  <ActionBtn label="添加" size="xs" variant="primary" disabled={busy || !labelDraft.trim()} colors={colors} palette={palette} onPress={() => void submitNewLabel()} />
                </View>
                {allKnownLabels.length > 0 ? (
                  <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                    {allKnownLabels.map((label) => {
                      const active = (goal.labels ?? []).some((item) => item.toLowerCase() === label.toLowerCase());
                      const tone = labelStyle(label, colors, palette);
                      return (
                        <Pressable
                          key={label}
                          accessibilityRole="button"
                          accessibilityState={{ selected: active }}
                          disabled={busy}
                          onPress={() => void toggleLabel(label)}
                          style={{
                            paddingHorizontal: 8,
                            paddingVertical: 3,
                            borderRadius: 999,
                            backgroundColor: active ? tone.bg : palette.surface,
                            borderWidth: hairline(),
                            borderColor: active ? tone.border : palette.border,
                          }}
                        >
                          <Text style={{ fontSize: 11, fontWeight: active ? "700" : "500", color: active ? tone.text : colors.foregroundMuted }}>
                            {active ? "✓ " : ""}#{label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : (
                  <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>暂无复用标签，输入后回车即可创建。</Text>
                )}
              </View>
            ) : null}
          </View>

          {/* Archived Notice Banner */}
          {goal.archivedAt ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                padding: 9,
                borderRadius: 8,
                backgroundColor: palette.elevated,
                borderWidth: hairline(),
                borderColor: palette.borderStrong,
              }}
            >
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted, flex: 1 }}>已归档 · 不计入活跃推进雷达</Text>
              <ActionBtn label="恢复活跃" size="xs" colors={colors} palette={palette} onPress={() => void onArchiveGoal(goal.id, false)} />
            </View>
          ) : null}

          {/* Safe Inline Delete Confirmation */}
          {activePanel === "delete" ? (
            <View
              style={{
                padding: 11,
                borderRadius: 9,
                backgroundColor: palette.dangerSoft,
                borderWidth: hairline(),
                borderColor: palette.dangerBorder,
                gap: 8,
              }}
            >
              <Text style={{ fontSize: 12.5, fontWeight: "700", color: colors.statusDanger }}>确认彻底删除「{goal.title}」？</Text>
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted, lineHeight: 17 }}>
                {allDescCount > 0
                  ? `该目标下还有 ${allDescCount} 个子孙目标，请选择保留子目标或一并彻底删除（已绑定的 Paseo 会话不受影响）。`
                  : "删除后不可撤销；若仅想移出活跃视图保留记录，建议使用「归档」。"}
              </Text>
              <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: 6 }}>
                <ActionBtn label="取消" size="xs" colors={colors} palette={palette} onPress={() => setActivePanel("none")} />
                {allDescCount > 0 ? (
                  <>
                    <ActionBtn label="仅删当前（子目标上移）" size="xs" colors={colors} palette={palette} onPress={() => void onRemoveGoal(goal.id, false)} />
                    <ActionBtn label={`连同 ${allDescCount} 个子孙删除`} size="xs" variant="danger" colors={colors} palette={palette} onPress={() => void onRemoveGoal(goal.id, true)} />
                  </>
                ) : (
                  <ActionBtn label="确认彻底删除" size="xs" variant="danger" colors={colors} palette={palette} onPress={() => void onRemoveGoal(goal.id, false)} />
                )}
              </View>
            </View>
          ) : null}

          {/* Inline Reparent Picker */}
          {activePanel === "parent" ? (
            <View
              style={{
                padding: 10,
                borderRadius: 9,
                backgroundColor: palette.elevated,
                borderWidth: hairline(),
                borderColor: palette.borderStrong,
                gap: 5,
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted }}>移动到新的父级下（已过滤子孙防环）</Text>
              <Pressable
                onPress={async () => {
                  await onPatchGoal({ id: goal.id, parentId: null });
                  setActivePanel("none");
                }}
                style={{
                  flexDirection: "row",
                  justifyContent: "space-between",
                  paddingVertical: 6,
                  paddingHorizontal: 8,
                  borderRadius: 6,
                  backgroundColor: palette.surface,
                  borderWidth: hairline(),
                  borderColor: palette.border,
                }}
              >
                <Text style={{ fontSize: 12, color: colors.foreground }}>作为顶层目标 (L1)</Text>
                <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.accent }}>{!goal.parentId ? "当前" : "移至顶层"}</Text>
              </Pressable>
              {eligibleParents.map(({ g: p, d }) => (
                <Pressable
                  key={p.id}
                  onPress={async () => {
                    await onPatchGoal({ id: goal.id, parentId: p.id });
                    setActivePanel("none");
                  }}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: 8,
                    paddingVertical: 6,
                    paddingHorizontal: 8,
                    borderRadius: 6,
                    backgroundColor: palette.surface,
                    borderWidth: hairline(),
                    borderColor: palette.border,
                  }}
                >
                  <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foreground, paddingLeft: d * 12, flex: 1 }}>
                    {d > 0 ? "└ " : ""}
                    {p.title}
                  </Text>
                  <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.accent }}>{goal.parentId === p.id ? "当前" : "设为父级"}</Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {/* Inline Editable Title & Description */}
          <View style={{ gap: 4 }}>
            <TextInput
              value={titleDraft}
              onChangeText={(txt) => {
                setTitleDraft(txt);
                setTitleDirty(txt.trim() !== goal.title);
              }}
              onBlur={() => void commitTitle()}
              onSubmitEditing={() => void commitTitle()}
              placeholder="输入目标名称…"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                fontSize: 16.5,
                fontWeight: "700",
                color: colors.foreground,
                paddingVertical: 5,
                paddingHorizontal: 7,
                marginHorizontal: -7,
                borderRadius: 7,
                borderWidth: hairline(),
                borderColor: titleDirty ? colors.accent : "transparent",
                backgroundColor: titleDirty ? palette.canvas : "transparent",
              }}
            />
            {titleDirty ? (
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 5 }}>
                <ActionBtn
                  label="取消"
                  size="xs"
                  variant="ghost"
                  colors={colors}
                  palette={palette}
                  onPress={() => {
                    setTitleDraft(goal.title);
                    setTitleDirty(false);
                  }}
                />
                <ActionBtn label="保存名称" size="xs" variant="primary" colors={colors} palette={palette} onPress={() => void commitTitle()} />
              </View>
            ) : null}

            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", marginTop: 8, gap: 8 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>目标说明 · Markdown</Text>
              <View accessibilityRole="tablist" style={{ flexDirection: "row", gap: 4 }}>
                {(["edit", "preview"] as const).map((mode) => (
                  <Pressable
                    key={mode}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: descMode === mode }}
                    onPress={() => setDescMode(mode)}
                    style={{ paddingVertical: 4, paddingHorizontal: 8, borderRadius: 6, backgroundColor: descMode === mode ? palette.elevated : "transparent" }}
                  >
                    <Text style={{ fontSize: 11.5, color: descMode === mode ? colors.foreground : colors.foregroundMuted }}>{mode === "edit" ? "编辑" : "预览"}</Text>
                  </Pressable>
                ))}
              </View>
            </View>
            {descMode === "edit" ? (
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
                placeholder={"添加目标背景、验收标准或关键说明…\n\n支持 Markdown：标题、列表、代码块等"}
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  fontSize: 13,
                  lineHeight: 21,
                  color: colors.foreground,
                  minHeight: 200,
                  paddingVertical: 12,
                  paddingHorizontal: 12,
                  borderRadius: 7,
                  borderWidth: hairline(),
                  borderColor: descDirty ? colors.accent : palette.border,
                  backgroundColor: palette.canvas,
                  textAlignVertical: "top",
                }}
              />
            ) : (
              <View style={{ minHeight: 120, padding: 12, borderRadius: 7, borderWidth: hairline(), borderColor: palette.border, backgroundColor: palette.canvas }}>
                {descDraft.trim() ? <Markdown>{descDraft}</Markdown> : <Text style={{ fontSize: 12.5, lineHeight: 20, color: colors.foregroundMuted }}>暂无说明，切换到「编辑」添加内容。</Text>}
              </View>
            )}
            {descDirty ? (
              <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 5 }}>
                <ActionBtn
                  label="取消"
                  size="xs"
                  variant="ghost"
                  colors={colors}
                  palette={palette}
                  onPress={() => {
                    setDescDraft(goal.description);
                    setDescDirty(false);
                  }}
                />
                <ActionBtn label="保存内容" size="xs" variant="primary" colors={colors} palette={palette} onPress={() => void commitDesc()} />
              </View>
            ) : null}
          </View>
        </View>

        {/* Compact health summary with optional diagnostic details */}
        <View
          style={{
            borderRadius: 10,
            padding: 12,
            backgroundColor: diagBg,
            borderWidth: hairline(),
            borderColor: diagBd,
            gap: 8,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1 }}>
              <LiveDot color={hColor} size={7} />
              <Text style={{ fontSize: 12.5, fontWeight: "600", color: hColor, flex: 1 }}>
                健康诊断：{info.verdictText}
              </Text>
            </View>
            <Pressable accessibilityRole="button" accessibilityLabel={diagnosisExpanded ? "收起健康诊断详情" : "展开健康诊断详情"} accessibilityState={{ expanded: diagnosisExpanded }} onPress={() => setDiagnosisExpanded((expanded) => !expanded)} hitSlop={6} style={{ flexDirection: "row", alignItems: "center", gap: 3 }}>
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{diagnosisExpanded ? "收起" : "详情"}</Text>
              <Icon name={diagnosisExpanded ? "ChevronUp" : "ChevronDown"} size={12} color={colors.foregroundMuted} />
            </Pressable>
          </View>

          <Text style={{ fontSize: 12, lineHeight: 18, color: colors.foregroundMuted }}>
            进度 {info.progress}%{info.timePct !== null ? ` / 预期 ${info.timePct}%` : ""} · {info.dueLabel === "—" ? "未设截止日期" : info.dueLabel}
          </Text>

          {diagnosisReasons.length > 0 ? (
            <View style={{ gap: 3 }}>
              {diagnosisReasons.map((r, i) => (
                <Text key={i} style={{ fontSize: 12, color: colors.foregroundMuted, lineHeight: 17 }}>
                  · {r}
                </Text>
              ))}
            </View>
          ) : null}

          <Text style={{ fontSize: 11.5, color: info.overdue ? colors.statusDanger : colors.foregroundMuted }}>
            截止时间：{formatDeadlineAt(goal.dueAt)}{goal.dueAt ? `（${deadlineTimezoneLabel()}）` : ""}
          </Text>

          {diagnosisExpanded ? (
            <>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                <ActionBtn label="排期" size="xs" variant={activePanel === "due" ? "primary" : "default"} colors={colors} palette={palette} onPress={() => togglePanel("due")} />
                <ActionBtn label="恢复策略" size="xs" variant={activePanel === "recovery" ? "primary" : "default"} colors={colors} palette={palette} onPress={() => togglePanel("recovery")} />
              </View>
              <View style={{ gap: 6 }}>
                <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 4 }}>
                  <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>活跃会话</Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      marginTop: 2,
                      color: info.ownPerm > 0 ? colors.statusWarning : info.subtreeRunning > 0 ? colors.statusSuccess : colors.foregroundMuted,
                    }}
                  >
                    {info.ownPerm > 0 ? "等待人工审批" : info.subtreeRunning > 0 ? `${info.subtreeRunning} 个会话推进中` : "当前无活跃会话"}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 4 }}>
                  <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>进度 / 预期</Text>
                  <Text
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      marginTop: 2,
                      fontFamily: MONO_FONT,
                      color: info.severelyBehind ? colors.statusDanger : info.slightlyBehind ? colors.statusWarning : colors.statusSuccess,
                    }}
                  >
                    {info.progress}% {info.timePct !== null ? `/ 预期 ${info.timePct}%` : ""}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 4 }}>
                  <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>截止 / 投入</Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      marginTop: 2,
                      fontFamily: MONO_FONT,
                      color: info.overdue ? colors.statusDanger : info.dueSoon ? colors.statusWarning : colors.foreground,
                    }}
                  >
                    {info.dueLabel} · {formatDuration(info.subtreeActiveMs)}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 4 }}>
                  <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>上游依赖</Text>
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      fontWeight: "600",
                      marginTop: 2,
                      color: info.upstreamRiskIds.length > 0 ? colors.statusWarning : colors.statusSuccess,
                    }}
                  >
                    {info.upstreamRiskIds.length > 0 ? `${info.upstreamRiskIds.length} 个上游有风险` : goal.dependencies.length > 0 ? "上游状态正常" : "无上游传导"}
                  </Text>
                </View>
              </View>
            </>
          ) : null}

          {/* Direct Actionable Decision Buttons */}
          {info.decision ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {info.decision.kind === "approval" && info.decision.serverId && info.decision.agentId ? (
                <ActionBtn
                  label="立即批准继续"
                  variant="amber"
                  size="xs"
                  colors={colors}
                  palette={palette}
                  onPress={() => void onApprovePermission(info.decision!.serverId!, info.decision!.agentId!, info.decision!.requestId ?? undefined)}
                />
              ) : info.decision.kind === "review" ? (
                <>
                  <ActionBtn label="验收通过 · 标完成" variant="primary" size="xs" colors={colors} palette={palette} onPress={() => void onPatchGoal({ id: goal.id, status: "done" })} />
                  {info.decision.serverId && info.decision.agentId ? (
                    <ActionBtn
                      label="打回继续推进"
                      size="xs"
                      colors={colors}
                      palette={palette}
                      onPress={() => void onResumeSession(goal.id, info.decision!.serverId!, info.decision!.agentId!)}
                    />
                  ) : null}
                </>
              ) : info.decision.kind === "overdue" ? (
                <>
                  <ActionBtn label="决策：顺延 2 天" variant="primary" size="xs" colors={colors} palette={palette} onPress={() => void onPatchGoal({ id: goal.id, dueAt: addDaysDeadline(2, nowMs, goal.dueAt) })} />
                  <ActionBtn label="标记完成" size="xs" colors={colors} palette={palette} onPress={() => void onPatchGoal({ id: goal.id, status: "done" })} />
                </>
              ) : info.decision.kind === "session_stopped" ? (
                <>
                  {info.decision.serverId && info.decision.agentId ? (
                    <ActionBtn
                      label="发送续推指令"
                      variant="primary"
                      size="xs"
                      colors={colors}
                      palette={palette}
                      onPress={() => void onResumeSession(goal.id, info.decision!.serverId!, info.decision!.agentId!)}
                    />
                  ) : (
                    <ActionBtn label="派新会话恢复" variant="primary" size="xs" colors={colors} palette={palette} onPress={() => void onDispatchSession(goal.id)} />
                  )}
                  <ActionBtn label="送人审" size="xs" colors={colors} palette={palette} onPress={() => void onPatchGoal({ id: goal.id, status: "in_review" })} />
                  <ActionBtn label="忽略本次提醒" size="xs" variant="ghost" colors={colors} palette={palette} onPress={() => void onPatchGoal({ id: goal.id, ...(info.decision?.taskId ? { dismissTaskId: info.decision.taskId } : { clearPendingCheck: true }) })} />
                </>
              ) : (
                <>
                  <ActionBtn label="⚡ 派会话推进" variant="primary" size="xs" colors={colors} palette={palette} onPress={() => void onDispatchSession(goal.id)} />
                  <ActionBtn label="暂缓顺延 7 天" size="xs" colors={colors} palette={palette} onPress={() => void onPatchGoal({ id: goal.id, status: "todo", dueAt: addDaysDeadline(7, nowMs, goal.dueAt) })} />
                </>
              )}
            </View>
          ) : null}
        </View>

        {/* Inline Schedule Picker */}
        {activePanel === "due" ? (
          <View style={{ padding: 10, borderRadius: 9, backgroundColor: palette.elevated, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 8 }}>
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted }}>截止时间（{deadlineTimezoneLabel()}，YYYY-MM-DD HH:mm）</Text>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>快捷日期保留已设的时分；未设置时默认为 23:00。</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
              {presets.map((p) => (
                <ActionBtn
                  key={p.label}
                  label={p.label}
                  size="xs"
                  disabled={busy || Boolean(goal.archivedAt)}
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
              <ActionBtn
                label="清除"
                size="xs"
                variant="ghost"
                disabled={busy || Boolean(goal.archivedAt)}
                colors={colors}
                palette={palette}
                onPress={async () => {
                  if (await onPatchGoal({ id: goal.id, dueAt: null }) !== false) {
                    setCustomDue("");
                    setActivePanel("none");
                  }
                }}
              />
            </View>
            <View style={{ flexDirection: "row", gap: 6 }}>
              <TextInput
                value={customDue}
                onChangeText={setCustomDue}
                placeholder="YYYY-MM-DD HH:mm"
                accessibilityLabel="目标截止时间"
                editable={!busy && !goal.archivedAt}
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  flex: 1,
                  fontSize: 12,
                  fontFamily: MONO_FONT,
                  color: colors.foreground,
                  backgroundColor: palette.canvas,
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingVertical: 5,
                  paddingHorizontal: 8,
                }}
              />
              <ActionBtn
                label="应用"
                size="xs"
                variant="primary"
                disabled={busy || Boolean(goal.archivedAt)}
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
        ) : null}

        {/* Inline Auto-Recovery Policy Picker */}
        {activePanel === "recovery" ? (
          <View style={{ padding: 10, borderRadius: 9, backgroundColor: palette.elevated, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 6 }}>
            <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted }}>会话结束但目标未完成时的处理策略</Text>
            {(["retry_errors", "auto_continue", "notify_only"] as RecoveryMode[]).map((mode) => {
              const selected = goal.recovery.mode === mode;
              return (
                <Pressable
                  key={mode}
                  onPress={async () => {
                    await onPatchGoal({ id: goal.id, recoveryMode: mode });
                    setActivePanel("none");
                  }}
                  style={{
                    padding: 8,
                    borderRadius: 7,
                    backgroundColor: selected ? palette.selected : palette.surface,
                    borderWidth: hairline(),
                    borderColor: selected ? colors.accent : palette.border,
                    gap: 2,
                  }}
                >
                  <Text style={{ fontSize: 12, fontWeight: "600", color: selected ? colors.accent : colors.foreground }}>
                    {RECOVERY_MODE_META[mode].label}
                    {selected ? "（当前）" : ""}
                  </Text>
                  <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{RECOVERY_MODE_META[mode].desc}</Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <KeyResults goal={goal} busy={busy} nowMs={nowMs} colors={colors} palette={palette} onPatchGoal={onPatchGoal} />

        {/* Leaf Progress Calibrator */}
        {children.length === 0 && !goal.archivedAt ? (
          <View style={{ gap: 7 }}>
            <SectionHeader
              title="进展校准"
              colors={colors}
              trailing={
                <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, fontWeight: "600", color: colors.foreground }}>
                  {info.progress}% {info.timePct !== null ? `(时间标尺 ${info.timePct}%)` : ""}
                </Text>
              }
            />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
              {[0, 25, 50, 75, 90, 100].map((val) => (
                <ActionBtn
                  key={val}
                  label={`${val}%`}
                  size="xs"
                  variant={info.progress === val ? "primary" : "default"}
                  colors={colors}
                  palette={palette}
                  onPress={() => void onPatchGoal({ id: goal.id, progress: val })}
                />
              ))}
            </View>
          </View>
        ) : null}

        <ComputationTasks
          goal={goal} liveSessions={liveSessions} nowMs={nowMs} busy={busy} colors={colors} palette={palette}
          onSetAutoNudge={(enabled) => void onPatchGoal({ id: goal.id, taskAutoNudge: enabled })}
          onRemove={(id) => void onPatchGoal({ id: goal.id, removeTaskId: id })}
          onFollowup={(sid, aid, prompt) => void onResumeSession(goal.id, sid, aid, prompt)}
        />

        {/* Section 1: Cross-Host Bound Sessions */}
        <View style={{ gap: 8 }}>
          <SectionHeader
            title={`关联会话 (${goal.sessions.length})`}
            colors={colors}
            trailing={
              <View style={{ flexDirection: "row", gap: 5 }}>
                <ActionBtn label="+ 绑定已有" size="xs" variant={activePanel === "session" ? "primary" : "default"} colors={colors} palette={palette} onPress={() => togglePanel("session")} />
                <ActionBtn
                  label="⚡ 派新会话"
                  size="xs"
                  variant="primary"
                  colors={colors}
                  palette={palette}
                  onPress={() => (onlineHosts.length > 1 ? togglePanel("dispatch") : void onDispatchSession(goal.id))}
                />
              </View>
            }
          />

          {/* Cross-Host Dispatch Host Chooser */}
          {activePanel === "dispatch" ? (
            <View style={{ padding: 10, borderRadius: 9, backgroundColor: palette.elevated, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 6 }}>
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.foregroundMuted }}>选择执行目标会话的主机（多 Host 协作）</Text>
              {onlineHosts.map((h) => (
                <Pressable
                  key={h.serverId}
                  onPress={async () => {
                    setActivePanel("none");
                    await onDispatchSession(goal.id, h.serverId);
                  }}
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingVertical: 7,
                    paddingHorizontal: 9,
                    borderRadius: 7,
                    backgroundColor: palette.surface,
                    borderWidth: hairline(),
                    borderColor: palette.border,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                    <LiveDot color={colors.statusSuccess} size={6} />
                    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                      {h.label}
                      {h.self ? "（本机）" : ""}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 11.5, color: colors.accent, fontWeight: "600" }}>在此启动 →</Text>
                </Pressable>
              ))}
            </View>
          ) : null}

          {/* Cross-Host Session Picker */}
          {activePanel === "session" ? (
            <View style={{ padding: 10, borderRadius: 9, backgroundColor: palette.elevated, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 6 }}>
              <TextInput
                value={sessionSearch}
                onChangeText={setSessionSearch}
                placeholder="搜索会话标题、主机或工作区…"
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  fontSize: 12,
                  color: colors.foreground,
                  backgroundColor: palette.canvas,
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingVertical: 5,
                  paddingHorizontal: 8,
                }}
              />
              {availableSessions.length === 0 ? (
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted, paddingVertical: 4 }}>暂无可绑定的未关联会话</Text>
              ) : (
                availableSessions.slice(0, 8).map((s) => {
                  const vis = sessionVisual(s, colors);
                  return (
                    <Pressable
                      key={s.key}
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
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: 8,
                        paddingVertical: 6,
                        paddingHorizontal: 8,
                        borderRadius: 7,
                        backgroundColor: palette.surface,
                        borderWidth: hairline(),
                        borderColor: palette.border,
                      }}
                    >
                      <View style={{ flex: 1, minWidth: 0 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <LiveDot color={vis.color} size={6} />
                          <Text numberOfLines={1} style={{ fontSize: 12, fontWeight: "600", color: colors.foreground, flex: 1 }}>
                            {s.title}
                          </Text>
                        </View>
                        <Text numberOfLines={1} style={{ fontSize: 10.5, color: colors.foregroundMuted, marginTop: 2 }}>
                          {s.serverId !== selfHostId ? `@${s.hostLabel} · ` : ""}
                          {s.workspaceName || s.provider} · {vis.label}
                        </Text>
                      </View>
                      <Text style={{ fontSize: 11.5, color: colors.accent, fontWeight: "600" }}>绑定</Text>
                    </Pressable>
                  );
                })
              )}
            </View>
          ) : null}

          {goal.sessions.length === 0 ? (
            <View
              style={{
                padding: 12,
                borderRadius: 9,
                borderWidth: hairline(),
                borderStyle: "dashed",
                borderColor: palette.borderStrong,
                alignItems: "center",
              }}
            >
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>尚未绑定会话 — 绑定或派发后可实时追踪推进状态与耗时</Text>
            </View>
          ) : (
            goal.sessions.map((bs) => {
              const key = boundSessionKey(bs);
              const live = liveSessions[key];
              const vis = sessionVisual(live, colors);
              const isRemote = bs.serverId !== selfHostId;
              const liveTurnMs =
                vis.running && live?.turnStartedAt && !Number.isNaN(Date.parse(live.turnStartedAt))
                  ? Math.max(0, nowMs - Date.parse(live.turnStartedAt))
                  : null;

              return (
                <View
                  key={key}
                  style={{
                    padding: 10,
                    borderRadius: 9,
                    backgroundColor: vis.permission ? palette.warningSoft : palette.canvas,
                    borderWidth: hairline(),
                    borderColor: vis.permission ? palette.warningBorder : vis.running ? palette.successBorder : palette.border,
                    gap: 6,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                      <LiveDot color={vis.color} size={7} />
                      <Text numberOfLines={1} style={{ fontSize: 12.5, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                        {live?.title || bs.title || bs.agentId.slice(0, 8)}
                      </Text>
                      {isRemote ? (
                        <Text style={{ fontSize: 10.5, color: colors.accent, fontFamily: MONO_FONT }}>@{live?.hostLabel || bs.hostLabel}</Text>
                      ) : null}
                      {bs.role === "handoff" ? (
                        <Text style={{ fontSize: 10, color: colors.foregroundMuted }}>· Handoff</Text>
                      ) : null}
                    </View>
                    {liveTurnMs !== null ? (
                      <Text style={{ fontSize: 11.5, fontWeight: "700", color: colors.statusSuccess, fontFamily: MONO_FONT }}>
                        {formatClock(liveTurnMs)}
                      </Text>
                    ) : (
                      <Text style={{ fontSize: 11, fontWeight: "600", color: vis.color }}>{vis.label}</Text>
                    )}
                  </View>

                  {live?.pendingPermissionTitle || live?.lastSummary ? (
                    <Text numberOfLines={2} style={{ fontSize: 11.5, color: colors.foregroundMuted, lineHeight: 16 }}>
                      {live.pendingPermissionTitle || live.lastSummary}
                    </Text>
                  ) : null}

                  <View style={{ flexDirection: "row", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    {vis.permission ? (
                      <ActionBtn
                        label="批准继续"
                        size="xs"
                        variant="amber"
                        colors={colors}
                        palette={palette}
                        onPress={() => void onApprovePermission(bs.serverId, bs.agentId, live?.pendingPermissionId ?? undefined)}
                      />
                    ) : !vis.running && !vis.offline ? (
                      <ActionBtn
                        label="继续推进"
                        size="xs"
                        colors={colors}
                        palette={palette}
                        onPress={() => void onResumeSession(goal.id, bs.serverId, bs.agentId)}
                      />
                    ) : null}
                    {onOpenSession ? (
                      <ActionBtn
                        label="进入会话 →"
                        size="xs"
                        colors={colors}
                        palette={palette}
                        onPress={() => onOpenSession(bs.serverId, bs.agentId)}
                      />
                    ) : null}
                    <ActionBtn
                      label="解绑"
                      size="xs"
                      variant="ghost"
                      style={{ marginLeft: "auto" }}
                      colors={colors}
                      palette={palette}
                      onPress={() => void onUnbindSession(goal.id, bs.agentId, bs.serverId)}
                    />
                  </View>
                </View>
              );
            })
          )}
        </View>

        {/* Section 2: Dependency & Risk Propagation Chain */}
        <View style={{ gap: 8 }}>
          <SectionHeader
            title="依赖与风险传导链"
            colors={colors}
            trailing={
              !goal.archivedAt ? (
                <ActionBtn label="+ 添加前置" size="xs" variant={activePanel === "dep" ? "primary" : "default"} colors={colors} palette={palette} onPress={() => togglePanel("dep")} />
              ) : null
            }
          />

          {activePanel === "dep" ? (
            <View style={{ padding: 10, borderRadius: 9, backgroundColor: palette.elevated, borderWidth: hairline(), borderColor: palette.borderStrong, gap: 5 }}>
              {eligibleDeps.length === 0 ? (
                <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>没有可添加的前置目标</Text>
              ) : (
                eligibleDeps.slice(0, 8).map((d) => (
                  <Pressable
                    key={d.id}
                    onPress={async () => {
                      await onPatchGoal({ id: goal.id, dependencies: [...goal.dependencies, d.id] });
                      setActivePanel("none");
                    }}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      paddingVertical: 6,
                      paddingHorizontal: 8,
                      borderRadius: 6,
                      backgroundColor: palette.surface,
                      borderWidth: hairline(),
                      borderColor: palette.border,
                    }}
                  >
                    <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foreground, flex: 1 }}>
                      {d.title}
                    </Text>
                    <Text style={{ fontSize: 11.5, color: colors.accent, fontWeight: "600" }}>+ 前置</Text>
                  </Pressable>
                ))
              )}
            </View>
          ) : null}

          <View
            style={{
              padding: 10,
              borderRadius: 9,
              backgroundColor: palette.canvas,
              borderWidth: hairline(),
              borderColor: palette.border,
              flexDirection: "row",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 6,
            }}
          >
            {goal.dependencies.length > 0 ? (
              <>
                {goal.dependencies.map((depId) => {
                  const dep = allGoals.find((x) => x.id === depId);
                  if (!dep) return null;
                  const di = radar.get(dep.id);
                  const risky = di && (di.level === "blocker" || di.level === "risk");
                  return (
                    <Pressable
                      key={dep.id}
                      onPress={() => onSelectGoal(dep.id)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingVertical: 4,
                        paddingHorizontal: 8,
                        borderRadius: 7,
                        backgroundColor: palette.surface,
                        borderWidth: hairline(),
                        borderColor: risky ? palette.warningBorder : palette.borderStrong,
                      }}
                    >
                      <StatusRing status={dep.status} level={di?.level ?? "idle"} colors={colors} size={13} />
                      <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foreground, maxWidth: 140 }}>
                        {dep.title}
                      </Text>
                      <Pressable
                        hitSlop={6}
                        onPress={(e) => {
                          e.stopPropagation?.();
                          void onPatchGoal({ id: goal.id, dependencies: goal.dependencies.filter((x) => x !== dep.id) });
                        }}
                      >
                        <Icon name="X" size={11} color={colors.foregroundMuted} />
                      </Pressable>
                    </Pressable>
                  );
                })}
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>──▶</Text>
              </>
            ) : (
              <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>无前置 ──▶</Text>
            )}

            <View
              style={{
                paddingVertical: 4,
                paddingHorizontal: 8,
                borderRadius: 7,
                backgroundColor: palette.accentSoft,
                borderWidth: hairline(),
                borderColor: colors.accent,
              }}
            >
              <Text style={{ fontSize: 11.5, fontWeight: "700", color: colors.accent }}>当前目标</Text>
            </View>

            {downstream.length > 0 ? (
              <>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>──▶</Text>
                {downstream.map((d) => {
                  const di = radar.get(d.id);
                  return (
                    <Pressable
                      key={d.id}
                      onPress={() => onSelectGoal(d.id)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingVertical: 4,
                        paddingHorizontal: 8,
                        borderRadius: 7,
                        backgroundColor: palette.surface,
                        borderWidth: hairline(),
                        borderColor: palette.borderStrong,
                      }}
                    >
                      <StatusRing status={d.status} level={di?.level ?? "idle"} colors={colors} size={13} />
                      <Text numberOfLines={1} style={{ fontSize: 11.5, color: colors.foreground, maxWidth: 140 }}>
                        {d.title}
                      </Text>
                    </Pressable>
                  );
                })}
              </>
            ) : null}
          </View>
        </View>

        {/* Section 3: Recursive Nested Sub-goals */}
        <View style={{ gap: 8 }}>
          <SectionHeader
            title={`直接子目标 (${children.length})${info.childTotal > children.length ? ` · 共 ${info.childTotal} 项子孙` : ""}`}
            colors={colors}
            trailing={
              info.childTotal > 0 ? (
                <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, fontWeight: "700", color: colors.statusSuccess }}>
                  综合 {info.progress}%
                </Text>
              ) : null
            }
          />

          {children.map((c) => {
            const ci = radar.get(c.id);
            const subDescCnt = getDescendants(allGoals, c.id, false).length;
            return (
              <Pressable
                key={c.id}
                onPress={() => onSelectGoal(c.id)}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  paddingVertical: 7,
                  paddingHorizontal: 9,
                  borderRadius: 7,
                  backgroundColor: palette.canvas,
                  borderWidth: hairline(),
                  borderColor: palette.border,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
                  <StatusRing
                    status={c.status}
                    level={ci?.level ?? "idle"}
                    colors={colors}
                    size={14}
                    onPress={() =>
                      void onPatchGoal({
                        id: c.id,
                        status: c.status === "todo" ? "in_progress" : c.status === "in_progress" ? "done" : "todo",
                      })
                    }
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12.5,
                      color: c.status === "done" ? colors.foregroundMuted : colors.foreground,
                      textDecorationLine: c.status === "done" ? "line-through" : "none",
                      flexShrink: 1,
                    }}
                  >
                    {c.title}
                  </Text>
                  {subDescCnt > 0 ? (
                    <Text style={{ fontSize: 10, color: colors.foregroundMuted, fontFamily: MONO_FONT }}>+{subDescCnt}</Text>
                  ) : null}
                </View>
                <Text
                  style={{
                    fontSize: 11,
                    fontFamily: MONO_FONT,
                    color: ci?.level === "blocker" ? colors.statusDanger : ci?.level === "risk" ? colors.statusWarning : colors.foregroundMuted,
                  }}
                >
                  {ci?.progress ?? 0}%
                </Text>
              </Pressable>
            );
          })}

          {!goal.archivedAt ? (
            <View style={{ flexDirection: "row", gap: 6 }}>
              <TextInput
                value={subTitle}
                onChangeText={setSubTitle}
                onSubmitEditing={() => void submitSub()}
                placeholder={`+ 拆解 L${ancestors.length + 2} 子目标，回车添加…`}
                placeholderTextColor={colors.foregroundMuted}
                style={{
                  flex: 1,
                  fontSize: 12,
                  color: colors.foreground,
                  backgroundColor: palette.canvas,
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 7,
                  paddingVertical: 6,
                  paddingHorizontal: 9,
                }}
              />
              <ActionBtn label="添加" size="sm" colors={colors} palette={palette} onPress={() => void submitSub()} />
            </View>
          ) : null}
        </View>

        {/* Section 4: Linear-style Activity & Comments Timeline */}
        <GoalTimeline
          goal={goal}
          nowMs={nowMs}
          busy={busy}
          colors={colors}
          palette={palette}
          onLoadTimeline={onLoadTimeline}
          onAddComment={onAddComment}
          onDeleteComment={onDeleteComment}
          onOpenSession={onOpenSession}
        />
      </ScrollView>
    </View>
  );
}
