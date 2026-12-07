import { useCallback, useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import {
  previewWriteOperation,
  type AccessMode,
  type Goal,
  type Resource,
  type ResourceOperation,
  type WritePreview,
} from "../shared/contracts";
import { ActionButton, Pill, SectionHeading } from "./primitives";
import {
  driverIcon,
  formatRelativeTime,
  hairline,
  PRIORITY_META,
  STATUS_META,
  statusColor,
  type Colors,
  type MissionPalette,
} from "./theme";

export function GoalDetail({
  goal,
  goals,
  resources,
  operations,
  colors,
  palette,
  busy,
  navigation,
  embedded = false,
  onClose,
  onSelectGoal,
  onEdit,
  onAct,
  onRemove,
  onSubmitOp,
  onDecideOp,
  onReleaseOp,
  onDriverAction,
}: {
  goal: Goal;
  goals: readonly Goal[];
  resources: readonly Resource[];
  operations: readonly ResourceOperation[];
  colors: Colors;
  palette: MissionPalette;
  busy: boolean;
  navigation: PluginScreenProps["navigation"];
  embedded?: boolean;
  onClose(): void;
  onSelectGoal(goal: Goal): void;
  onEdit(goal: Goal): void;
  onAct(id: string, action: "resume" | "relay" | "complete" | "cancel" | "archive" | "unarchive", feedback?: string): void;
  onRemove(id: string): void;
  onSubmitOp(input: {
    kind: "acquire" | "write";
    resourceId: string;
    itemId: string | null;
    ownerId: string;
    ownerLabel: string;
    ownerAgentId: string | null;
    mode?: AccessMode;
    reason: string;
    sourceHandleId?: string | null;
    writePayload?: Record<string, unknown>;
  }): void;
  onDecideOp(opId: string, decision: "approve" | "reject", itemId?: string, payloadPatch?: Record<string, unknown>, note?: string): void;
  onReleaseOp(opId: string): void;
  onDriverAction(opId: string, action: string): void;
}) {
  const toast = useToast();
  const fetchWritePreview = useRpc(previewWriteOperation);

  const [feedback, setFeedback] = useState("");
  const [reworkOpen, setReworkOpen] = useState(false);
  const [commitMsg, setCommitMsg] = useState("");
  const [previews, setPreviews] = useState<Record<string, WritePreview>>({});
  const [reqOpen, setReqOpen] = useState(false);
  const [reqResId, setReqResId] = useState(resources[0]?.id ?? "");
  const [reqItemId, setReqItemId] = useState<string | null>(null);
  const [reqMode, setReqMode] = useState<AccessMode>("shared");
  const [reqReason, setReqReason] = useState("");

  const resMap = new Map(resources.map((r) => [r.id, r]));
  const goalOps = operations.filter((o) => o.ownerId === goal.id);
  const activeHandles = goalOps.filter((o) => o.kind === "acquire" && o.status === "active");
  const pendingAcq = goalOps.filter((o) => o.kind === "acquire" && o.status === "pending");
  const pendingWrites = goalOps.filter((o) => o.kind === "write" && o.status === "pending");
  const appliedWrites = goalOps.filter((o) => o.kind === "write" && o.status === "applied");

  const sessionHandle = activeHandles.find((o) => typeof o.grantState?.agentId === "string");
  const liveAgentId = typeof sessionHandle?.grantState?.agentId === "string"
    ? sessionHandle.grantState.agentId
    : (goalOps.find((o) => typeof o.grantState?.agentId === "string")?.grantState?.agentId as string | undefined) ?? null;
  const workspaceId =
    activeHandles.find((o) => o.grantContext?.workspaceId || o.grantState?.workspaceId)?.grantContext?.workspaceId ??
    (activeHandles.find((o) => typeof o.grantState?.workspaceId === "string")?.grantState?.workspaceId as string | undefined) ??
    null;

  const isArchived = Boolean(goal.archivedAt);
  const canEdit = !isArchived;
  const canRelay = !isArchived && goal.status === "blocked" && Boolean(workspaceId);
  const canCancel = !isArchived && goal.status !== "done" && goal.status !== "canceled";
  const priority = PRIORITY_META.find((p) => p.value === goal.priority) ?? PRIORITY_META[2];
  const upstream = goal.dependencies.map((id) => ({ id, g: goals.find((x) => x.id === id) ?? null }));
  const pickedRes = resMap.get(reqResId) ?? resources[0] ?? null;
  const showResourcesSection = activeHandles.length > 0 || pendingAcq.length > 0 || (canCancel && resources.length > 0);

  const loadWritePreviews = useCallback(async () => {
    const next: Record<string, WritePreview> = {};
    for (const op of pendingWrites) {
      try {
        next[op.id] = await fetchWritePreview({ opId: op.id });
      } catch {
        // Best-effort preview
      }
    }
    setPreviews(next);
  }, [fetchWritePreview, pendingWrites.map((w) => w.id).join(",")]);

  useEffect(() => {
    setFeedback("");
    setReworkOpen(false);
    setReqOpen(false);
    setReqReason("");
    setCommitMsg(`mission: ${goal.title}`);
    void loadWritePreviews();
  }, [goal.id, goal.status, goal.title, loadWritePreviews]);

  const body = (
    <View style={{ gap: 14, padding: embedded ? 16 : 0, paddingBottom: embedded ? 32 : 6 }}>
      {/* Header */}
      <View style={{ gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Pill colors={colors} palette={palette} dotColor={statusColor(goal.status, colors)} label={STATUS_META[goal.status].label} />
            {goal.priority <= 1 ? (
              <Pill colors={colors} palette={palette} label={priority.short} tone={goal.priority === 0 ? "danger" : "warning"} />
            ) : null}
            {isArchived ? <Pill colors={colors} palette={palette} icon="Archive" label="已归档" /> : null}
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>{formatRelativeTime(goal.updatedAt)}</Text>
        </View>
        <Text selectable style={{ color: colors.foreground, fontSize: 16, lineHeight: 22, fontWeight: "700" }}>{goal.title}</Text>
      </View>

      {/* Actions */}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {liveAgentId && navigation ? (
          <ActionButton colors={colors} palette={palette} size="xs" variant="primary" icon="Bot" onPress={() => navigation.openAgent({ agentId: liveAgentId })}>
            会话
          </ActionButton>
        ) : null}
        {workspaceId && navigation ? (
          <ActionButton colors={colors} palette={palette} size="xs" icon="FolderOpen" onPress={() => navigation.openWorkspace({ workspaceId })}>
            工作区
          </ActionButton>
        ) : null}
        {!isArchived && sessionHandle ? (
          <ActionButton colors={colors} palette={palette} size="xs" icon="Bell" disabled={busy} onPress={() => onDriverAction(sessionHandle.id, "nudge")}>
            提醒
          </ActionButton>
        ) : null}
        {canRelay ? (
          <ActionButton colors={colors} palette={palette} size="xs" icon="RefreshCw" disabled={busy} onPress={() => onAct(goal.id, "relay", feedback.trim() || undefined)}>
            接力
          </ActionButton>
        ) : null}
        {!isArchived && goal.status === "review" && pendingWrites.length === 0 ? (
          <ActionButton colors={colors} palette={palette} size="xs" variant="success" icon="Check" disabled={busy} onPress={() => onAct(goal.id, "complete")}>
            完成
          </ActionButton>
        ) : null}
        {!isArchived && goal.status === "review" ? (
          <ActionButton colors={colors} palette={palette} size="xs" icon="RotateCcw" disabled={busy} onPress={() => setReworkOpen((v) => !v)}>
            返工
          </ActionButton>
        ) : null}
        {canEdit ? <ActionButton colors={colors} palette={palette} size="xs" icon="Pencil" disabled={busy} onPress={() => onEdit(goal)}>编辑</ActionButton> : null}
        {isArchived ? (
          <ActionButton colors={colors} palette={palette} size="xs" variant="primary" icon="ArchiveRestore" disabled={busy} onPress={() => onAct(goal.id, "unarchive")}>
            取消归档
          </ActionButton>
        ) : (
          <ActionButton colors={colors} palette={palette} size="xs" icon="Archive" disabled={busy} onPress={() => onAct(goal.id, "archive")}>
            归档
          </ActionButton>
        )}
        {canCancel ? <ActionButton colors={colors} palette={palette} size="xs" variant="danger" icon="X" disabled={busy} onPress={() => onAct(goal.id, "cancel")}>取消</ActionButton> : null}
        <ActionButton colors={colors} palette={palette} size="xs" variant="danger" icon="Trash2" disabled={busy} onPress={() => onRemove(goal.id)}>删除</ActionButton>
      </View>

      {/* Pending Write Operations */}
      {pendingWrites.map((op) => {
        const res = resMap.get(op.resourceId);
        const preview = previews[op.id];
        const details = (preview?.details ?? {}) as Record<string, unknown>;
        const commits = Array.isArray(details.commits) ? (details.commits as { sha: string; subject: string }[]) : [];
        const diffStat = typeof details.diffStat === "string" ? details.diffStat : "";
        const isGit = res?.driverType === "git-branch";

        return (
          <View key={op.id} style={{ gap: 8, padding: 11, borderRadius: 9, borderWidth: hairline(), borderColor: palette.successBorder, backgroundColor: palette.successSoft }}>
            <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <Icon name={driverIcon(res?.driverType ?? "generic")} size={13} color={colors.statusSuccess} />
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: "700" }}>
                  {res?.name ?? op.resourceId}
                </Text>
              </View>
              <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="RefreshCw" onPress={() => void loadWritePreviews()} />
            </View>

            <Text selectable style={{ color: colors.foreground, fontSize: 12.5 }}>{op.reason}</Text>
            {goal.checks ? <Text selectable style={{ color: colors.statusSuccess, fontSize: 12 }}>{goal.checks}</Text> : null}

            {preview ? (
              <View style={{ gap: 5 }}>
                <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{preview.summary}</Text>
                {preview.warnings.map((w, i) => (
                  <Pill key={i} colors={colors} palette={palette} icon="AlertTriangle" tone="warning" label={w} />
                ))}
                {commits.slice(0, 5).map((c) => (
                  <Text key={c.sha} numberOfLines={1} style={{ color: colors.foreground, fontSize: 11.5 }}>{c.sha} {c.subject}</Text>
                ))}
                {diffStat ? (
                  <Text selectable style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>{diffStat}</Text>
                ) : null}
              </View>
            ) : null}

            {isGit ? (
              <TextInput
                accessibilityLabel="提交信息"
                value={commitMsg}
                onChangeText={setCommitMsg}
                placeholder={`mission: ${goal.title}`}
                placeholderTextColor={colors.foregroundMuted}
                style={{ color: colors.foreground, backgroundColor: palette.card, borderColor: palette.pillBorder, borderWidth: 1, borderRadius: 7, paddingHorizontal: 9, paddingVertical: 5, fontSize: 12.5 }}
              />
            ) : null}

            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {isGit ? (
                <>
                  <ActionButton colors={colors} palette={palette} size="xs" variant="primary" icon="GitMerge" disabled={busy} onPress={() => onDecideOp(op.id, "approve", undefined, { mode: "squash", commitMessage: commitMsg })}>
                    Squash
                  </ActionButton>
                  <ActionButton colors={colors} palette={palette} size="xs" variant="success" icon="GitPullRequest" disabled={busy} onPress={() => onDecideOp(op.id, "approve", undefined, { mode: "merge", commitMessage: commitMsg })}>
                    Merge
                  </ActionButton>
                  <ActionButton colors={colors} palette={palette} size="xs" disabled={busy} onPress={() => onDecideOp(op.id, "approve", undefined, { mode: "external" })}>
                    外部已合
                  </ActionButton>
                </>
              ) : (
                <ActionButton colors={colors} palette={palette} size="xs" variant="primary" icon="Check" disabled={busy} onPress={() => onDecideOp(op.id, "approve")}>
                  批准
                </ActionButton>
              )}
              <ActionButton colors={colors} palette={palette} size="xs" variant="danger" icon="X" disabled={busy} onPress={() => onDecideOp(op.id, "reject", undefined, undefined, "人工拒绝")}>
                拒绝
              </ActionButton>
            </View>
          </View>
        );
      })}

      {/* Applied Writes */}
      {appliedWrites.map((op) => {
        const res = resMap.get(op.resourceId);
        const commit = typeof op.writeResult?.mergedCommit === "string" ? op.writeResult.mergedCommit.slice(0, 8) : null;
        return (
          <View key={op.id} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <Icon name="CheckCircle2" size={13} color={colors.statusSuccess} />
            <Text style={{ color: colors.statusSuccess, fontSize: 12.5 }}>
              已写入 {res?.name ?? op.resourceId}{commit ? ` (${commit})` : ""}
            </Text>
          </View>
        );
      })}

      {/* Blocked or explicit Rework Panel */}
      {!isArchived && (goal.status === "blocked" || (goal.status === "review" && reworkOpen)) ? (
        <View style={{ gap: 8, padding: 11, borderRadius: 9, borderWidth: hairline(), borderColor: goal.status === "blocked" ? palette.warningBorder : palette.laneBorder, backgroundColor: goal.status === "blocked" ? palette.warningSoft : palette.lane }}>
          {goal.blockReason ? (
            <>
              <Text selectable style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>{goal.blockReason.summary}</Text>
              {goal.blockReason.options.length > 0 ? (
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  {goal.blockReason.options.map((opt) => (
                    <Pill key={opt} colors={colors} palette={palette} active={feedback === opt} label={opt} onPress={() => setFeedback(opt)} />
                  ))}
                </View>
              ) : null}
            </>
          ) : null}
          {goal.blockReason?.kind !== "permission" ? (
            <>
              <TextInput
                accessibilityLabel="反馈"
                value={feedback}
                onChangeText={setFeedback}
                multiline
                placeholder={goal.status === "review" ? "返工意见…" : "补充说明…"}
                placeholderTextColor={colors.foregroundMuted}
                style={{ color: colors.foreground, backgroundColor: palette.card, borderColor: palette.pillBorder, borderWidth: 1, borderRadius: 7, padding: 8, fontSize: 12.5, minHeight: 50, textAlignVertical: "top" }}
              />
              <View style={{ flexDirection: "row", gap: 6 }}>
                <ActionButton colors={colors} palette={palette} size="xs" variant="primary" disabled={busy} onPress={() => { onAct(goal.id, "resume", feedback.trim() || undefined); setFeedback(""); setReworkOpen(false); }}>
                  {goal.status === "review" ? "打回返工" : "继续执行"}
                </ActionButton>
                {goal.status === "review" ? (
                  <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" onPress={() => setReworkOpen(false)}>取消</ActionButton>
                ) : null}
              </View>
            </>
          ) : null}
        </View>
      ) : null}

      {/* Resources */}
      {showResourcesSection ? (
        <View style={{ gap: 7 }}>
          <SectionHeading
            title="资源"
            colors={colors}
            trailing={
              canCancel && resources.length > 0 ? (
                <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Plus" onPress={() => { if (!reqResId && resources[0]) setReqResId(resources[0].id); setReqOpen((v) => !v); }}>
                  申请
                </ActionButton>
              ) : null
            }
          />

          {reqOpen && pickedRes ? (
            <View style={{ gap: 7, padding: 10, borderRadius: 8, borderWidth: hairline(), borderColor: palette.accentBorder, backgroundColor: palette.accentSoft }}>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                {resources.map((r) => (
                  <Pill key={r.id} colors={colors} palette={palette} label={r.name} active={pickedRes.id === r.id} onPress={() => { setReqResId(r.id); setReqItemId(null); setReqMode(r.policy.defaultMode); }} />
                ))}
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                <Pill colors={colors} palette={palette} label="任意" active={reqItemId === null} onPress={() => setReqItemId(null)} />
                {pickedRes.items.map((item) => (
                  <Pill key={item.id} colors={colors} palette={palette} label={item.name} active={reqItemId === item.id} onPress={() => setReqItemId(item.id)} />
                ))}
              </View>
              <View style={{ flexDirection: "row", gap: 6 }}>
                <Pill colors={colors} palette={palette} active={reqMode === "shared"} label="共享" onPress={() => setReqMode("shared")} />
                <Pill colors={colors} palette={palette} active={reqMode === "exclusive"} label="独占" onPress={() => setReqMode("exclusive")} />
              </View>
              <TextInput accessibilityLabel="用途" value={reqReason} onChangeText={setReqReason} placeholder="用途（可选）" placeholderTextColor={colors.foregroundMuted} style={{ color: colors.foreground, backgroundColor: palette.card, borderColor: palette.pillBorder, borderWidth: 1, borderRadius: 7, paddingHorizontal: 9, paddingVertical: 5, fontSize: 12.5 }} />
              <View style={{ flexDirection: "row", gap: 6 }}>
                <ActionButton
                  colors={colors}
                  palette={palette}
                  size="xs"
                  variant="primary"
                  disabled={busy}
                  onPress={() => {
                    onSubmitOp({ kind: "acquire", resourceId: pickedRes.id, itemId: reqItemId, ownerId: goal.id, ownerLabel: goal.title, ownerAgentId: liveAgentId, mode: reqMode, reason: reqReason.trim() || "申请" });
                    setReqOpen(false);
                    setReqReason("");
                  }}
                >
                  提交
                </ActionButton>
                <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" onPress={() => setReqOpen(false)}>取消</ActionButton>
              </View>
            </View>
          ) : null}

          {pendingAcq.map((op) => {
            const res = resMap.get(op.resourceId);
            const target = op.itemId ? res?.items.find((i) => i.id === op.itemId)?.name : "任意";
            return (
              <View key={op.id} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, borderWidth: hairline(), borderColor: palette.warningBorder, backgroundColor: palette.warningSoft }}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12.5, flex: 1 }}>
                  {res?.name ?? op.resourceId} · {target}
                </Text>
                <View style={{ flexDirection: "row", gap: 5 }}>
                  <ActionButton colors={colors} palette={palette} size="xs" variant="primary" disabled={busy} onPress={() => onDecideOp(op.id, "approve", op.itemId ?? res?.items[0]?.id)}>批准</ActionButton>
                  <ActionButton colors={colors} palette={palette} size="xs" variant="danger" disabled={busy} onPress={() => onDecideOp(op.id, "reject", undefined, undefined, "人工拒绝")}>拒绝</ActionButton>
                </View>
              </View>
            );
          })}

          {activeHandles.map((op) => {
            const res = resMap.get(op.resourceId);
            const item = res?.items.find((i) => i.id === op.itemId);
            const branch = typeof op.grantState?.branch === "string" ? op.grantState.branch : null;
            return (
              <View key={op.id} style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, borderWidth: hairline(), borderColor: palette.laneBorder, backgroundColor: palette.lane }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                    {res?.name ?? op.resourceId} · {item?.name ?? op.itemId}
                  </Text>
                  {branch ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>{branch}</Text> : null}
                </View>
                <View style={{ flexDirection: "row", gap: 4 }}>
                  {res && res.policy.approval.write !== "disabled" && !isArchived ? (
                    <ActionButton
                      colors={colors}
                      palette={palette}
                      size="xs"
                      variant="primary"
                      disabled={busy}
                      onPress={() => onSubmitOp({ kind: "write", resourceId: res.id, itemId: op.itemId, ownerId: goal.id, ownerLabel: goal.title, ownerAgentId: liveAgentId, sourceHandleId: op.id, reason: `写入 ${res.name}`, writePayload: { summary: goal.summary || `写入 ${res.name}` } })}
                    >
                      写入
                    </ActionButton>
                  ) : null}
                  <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" disabled={busy} onPress={() => onReleaseOp(op.id)}>
                    归还
                  </ActionButton>
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {/* Intent */}
      {goal.intent ? (
        <View style={{ gap: 6 }}>
          <SectionHeading
            title="说明"
            colors={colors}
            trailing={<ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Copy" onPress={() => void copyText(goal.intent).then(() => toast.show("已复制", { variant: "success" }))} />}
          />
          <Text selectable style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>{goal.intent}</Text>
        </View>
      ) : null}

      {upstream.length > 0 ? (
        <View style={{ gap: 6 }}>
          <SectionHeading title="前置" colors={colors} />
          {upstream.map(({ id, g }) => (
            <Pressable key={id} disabled={!g} onPress={() => g && onSelectGoal(g)} style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, borderWidth: hairline(), borderColor: palette.laneBorder, backgroundColor: palette.lane }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12.5, flex: 1 }}>{g?.title ?? id}</Text>
              <Text style={{ color: g ? statusColor(g.status, colors) : colors.statusDanger, fontSize: 11.5 }}>{g ? STATUS_META[g.status].label : "缺失"}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );

  if (!embedded) return body;

  return (
    <View style={{ width: 390, borderLeftWidth: hairline(), borderLeftColor: palette.laneBorder, backgroundColor: palette.sidebarBg, flexShrink: 0 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 16, height: 38, borderBottomWidth: hairline(), borderBottomColor: palette.laneBorder }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, fontWeight: "600" }}>详情</Text>
        <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="X" accessibilityLabel="关闭" onPress={onClose} />
      </View>
      <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled">{body}</ScrollView>
    </View>
  );
}
