import { useEffect, useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { Goal } from "../shared/contracts";
import {
  buildResourceHistoryBuckets,
  computeResourceCapacityView,
  type ResourceDefinition,
  type ResourceKind,
  type ResourceProbeType,
} from "../shared/resources";
import { ActionBtn, MONO_FONT } from "./primitives";
import { goalOwner } from "./fleet-store";
import { useResourceActions, useResourceHostId, useResourceStore } from "./resource-store";
import { hairline, type Colors, type GoalPalette } from "./theme";

const KIND_LABELS: Record<ResourceKind, string> = {
  capacity: "独占算力",
  stock: "存量空间",
  quota: "可再生配额",
  human: "人类注意力",
};

const PROBE_LABELS: Record<ResourceProbeType, string> = {
  "builtin:disk": "内置磁盘 (df)",
  "builtin:local-gpu": "本机 GPU (nvidia-smi)",
  "builtin:manual": "手动固定容量",
  "builtin:paseo-inbox": "Paseo Inbox",
  command: "自定义命令 (JSON)",
};

const YIELD_LABELS = {
  none: "不可中断",
  pause: "可休眠",
  spill: "可转存",
} as const;

function resolvePillTone(
  res: ResourceDefinition,
  available: number,
  total: number,
  queuedCount: number,
  colors: Colors,
): { color: string; warn: boolean } {
  if (res.kind === "stock") {
    if (available < res.safetyMargin) return { color: colors.statusDanger, warn: true };
    if (available < res.safetyMargin * 2) return { color: colors.statusWarning, warn: true };
    return { color: colors.statusSuccess, warn: false };
  }
  if (res.kind === "human") {
    return queuedCount > 0 ? { color: colors.statusWarning, warn: true } : { color: colors.statusSuccess, warn: false };
  }
  if (total > 0 && available <= res.safetyMargin) {
    return { color: queuedCount > 0 ? colors.statusDanger : colors.statusWarning, warn: true };
  }
  return { color: colors.statusSuccess, warn: false };
}

/**
 * Compact top Resource Strip shown on Inbox/Issues views when resources are registered.
 */
export function ResourceStrip({
  onOpenResources,
  colors,
  palette,
}: {
  onOpenResources: () => void;
  colors: Colors;
  palette: GoalPalette;
}) {
  const { snapshot } = useResourceStore();
  const { refreshResourcesAction } = useResourceActions();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const retryProbe = async () => {
    if (busy) return;
    setBusy(true);
    try { await refreshResourcesAction(); }
    catch (err) { toast.show(err instanceof Error ? err.message : "刷新失败"); }
    finally { setBusy(false); }
  };
  if (!snapshot || snapshot.resources.length === 0) return null;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{
        flexGrow: 0,
        flexShrink: 0,
        borderBottomWidth: hairline(),
        borderBottomColor: palette.border,
        backgroundColor: palette.subtle,
      }}
      contentContainerStyle={{
        flexDirection: "row",
        alignItems: "center",
        gap: 6,
        paddingHorizontal: 14,
        paddingVertical: 6,
      }}
    >
      <Text style={{ fontSize: 10.5, fontWeight: "700", color: palette.textMuted, marginRight: 2 }}>
        资源
      </Text>
      {snapshot.resources.map((res) => {
        const probe = snapshot.probes[res.id];
        const cap = computeResourceCapacityView(res, probe, snapshot.leases);
        const qCount = (snapshot.queueOrder[res.id] ?? []).length;
        const tone = cap.probeHealthy
          ? resolvePillTone(res, cap.available, cap.total, qCount, colors)
          : { color: colors.statusDanger, warn: true };
        const valText = !cap.probeHealthy ? "探针异常 · 容量未知" :
          res.kind === "human"
            ? `待处理 ${probe?.meta?.openInboxCount ?? "0"}`
            : res.kind === "stock"
              ? `剩 ${cap.available}${res.unit}`
              : `${cap.available}/${cap.total}${res.unit}`;
        return (
          <Pressable
            key={res.id}
            accessibilityRole="button"
            onPress={onOpenResources}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              paddingHorizontal: 9,
              paddingVertical: 3,
              borderRadius: 999,
              backgroundColor: palette.surface,
              borderWidth: hairline(),
              borderColor: tone.warn ? tone.color : palette.border,
              opacity: pressed ? 0.78 : 1,
            })}
          >
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: tone.color }} />
            <Text style={{ fontSize: 11.5, fontWeight: "500", color: colors.foreground }}>{res.name}</Text>
            <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
              {valText}
              {qCount > 0 ? ` · 排队${qCount}` : ""}
            </Text>
          </Pressable>
        );
      })}
      {snapshot.resources.some((res) => !computeResourceCapacityView(res, snapshot.probes[res.id], snapshot.leases).probeHealthy) ? (
        <ActionBtn label="重试探针" variant="outline" disabled={busy} onPress={() => void retryProbe()} colors={colors} palette={palette} />
      ) : null}
    </ScrollView>
  );
}

/**
 * M3 Inbox Exception Proposals & Ready Speculative Branch Banner.
 * Renders compact 1-click proposal cards directly inside the Inbox when exceptions occur.
 */
export function ResourceProposalsBanner({
  colors,
  palette,
}: {
  colors: Colors;
  palette: GoalPalette;
}) {
  const { snapshot } = useResourceStore();
  const toast = useToast();
  const { resolveProposalAction } = useResourceActions();
  const [expanded, setExpanded] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const severityOrder = { critical: 0, warning: 1, info: 2 };
  const openProposals = (snapshot?.proposals ?? [])
    .filter((p) => p.status === "open")
    .sort((a, b) => severityOrder[a.severity] - severityOrder[b.severity]);
  const visibleProposals = expanded ? openProposals : openProposals.slice(0, 1);
  if (openProposals.length === 0) return null;

  const handleOption = async (proposalId: string, optionId: string, label: string) => {
    if (busyId) return;
    setBusyId(proposalId);
    try {
      await resolveProposalAction({ proposalId, optionId });
      toast.show(`已执行：${label}`);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "执行失败");
    } finally {
      setBusyId(null);
    }
  };

  const proposalCards = visibleProposals.map((prop) => {
    const borderColor =
      prop.severity === "critical"
        ? colors.statusDanger
        : prop.severity === "warning"
          ? colors.statusWarning
          : colors.accent;
    return (
      <View
        key={prop.id}
        style={{
          padding: 10,
          borderRadius: 8,
          backgroundColor: palette.surface,
          borderWidth: hairline(),
          borderColor,
          gap: 6,
        }}
      >
        <Text numberOfLines={expanded ? 2 : 1} style={{ fontSize: 12.5, fontWeight: "700", color: colors.foreground }}>{prop.title}</Text>
        <Text numberOfLines={expanded ? 3 : 1} style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{prop.summary}</Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
          {prop.options.map((opt, idx) => (
            <ActionBtn
              key={opt.id}
              label={opt.action === "adopt_branch" ? "采纳分支" : opt.label}
              variant={idx === 0 && opt.action !== "dismiss" ? "primary" : "outline"}
              disabled={busyId !== null}
              onPress={() => void handleOption(prop.id, opt.id, opt.label)}
              style={{ flexShrink: 1, minWidth: 0 }}
              colors={colors}
              palette={palette}
            />
          ))}
        </View>
      </View>
    );
  });

  return (
    <View
      style={{
        flexShrink: 0,
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 8,
        borderBottomWidth: hairline(),
        borderBottomColor: palette.border,
        backgroundColor: palette.subtle,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>
          资源提醒与分支探索提案 ({openProposals.length})
        </Text>
        {openProposals.length > 1 ? (
          <ActionBtn label={expanded ? "收起" : `展开全部 (${openProposals.length})`} size="xs" variant="outline"
            style={{ flexShrink: 0 }} onPress={() => setExpanded((v) => !v)} colors={colors} palette={palette} />
        ) : null}
      </View>
      {expanded ? (
        <ScrollView style={{ flexGrow: 0, maxHeight: 220 }} contentContainerStyle={{ gap: 8 }}>
          {proposalCards}
        </ScrollView>
      ) : proposalCards}
    </View>
  );
}

/**
 * Resources & Historical Utilization View (M2 + M3 Speculative Exploration).
 */
export function ResourcesScreen({
  goals,
  colors,
  palette,
}: {
  goals: readonly Goal[];
  colors: Colors;
  palette: GoalPalette;
}) {
  const { snapshot, error } = useResourceStore();
  const hostId = useResourceHostId();
  const { refreshResourcesAction, removeResourceAction, saveResourceAction, startSpeculativeAction, transitionLeaseAction, updateSpeculativeAction } = useResourceActions();
  const toast = useToast();

  const [historyRange, setHistoryRange] = useState<"24h" | "7d">("7d");
  const [showCreateForm, setShowCreateForm] = useState(false);
  const [showSpecForm, setShowSpecForm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  // Speculative branch form fields
  const [specIssueId, setSpecIssueId] = useState("");
  const [specTitle, setSpecTitle] = useState("");
  const [specHypothesis, setSpecHypothesis] = useState("");
  const [specResourceId, setSpecResourceId] = useState("");
  const [specMaxMin, setSpecMaxMin] = useState("30");

  // Registration form fields
  const [name, setName] = useState("");
  const [kind, setKind] = useState<ResourceKind>("capacity");
  const [scope, setScope] = useState("host:local");
  const [capacityStr, setCapacityStr] = useState("2");
  const [unit, setUnit] = useState("卡");
  const [safetyStr, setSafetyStr] = useState("0");
  const [probeType, setProbeType] = useState<ResourceProbeType>("builtin:manual");
  const [probePath, setProbePath] = useState("/");
  const [probeCommand, setProbeCommand] = useState("");
  const [spillTarget, setSpillTarget] = useState("");

  const localGoals = useMemo(() => goals.flatMap((goal) => {
    if (!hostId) return [];
    if (!goal.id.startsWith("[")) return [{ goal, localId: goal.id }];
    try {
      const owner = goalOwner(goal.id);
      return owner.hostId === hostId ? [{ goal, localId: owner.id }] : [];
    } catch { return []; }
  }), [goals, hostId]);
  const goalsById = useMemo(() => new Map(localGoals.map(({ goal, localId }) => [localId, goal])), [localGoals]);

  useEffect(() => {
    setDeleteId(null);
    setSpecIssueId("");
    setSpecResourceId("");
    setShowCreateForm(false);
    setShowSpecForm(false);
    setFieldErrors({});
  }, [hostId]);

  useEffect(() => {
    if (deleteId && !snapshot?.resources.some((res) => res.id === deleteId)) setDeleteId(null);
  }, [deleteId, snapshot]);

  const handleRefresh = async () => {
    setBusy(true);
    try {
      await refreshResourcesAction();
      toast.show("已刷新所有资源探针");
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "刷新失败");
    } finally {
      setBusy(false);
    }
  };

  const handleCreate = async () => {
    if (busy) return;
    const trimmed = name.trim();
    const capacity = Number(capacityStr);
    const safetyMargin = Number(safetyStr);
    const errors: Record<string, string> = {};
    if (!trimmed) errors.name = "请填写资源名称";
    if (!capacityStr.trim()) errors.capacity = "总量必填，必须为非负数字";
    else if (!Number.isFinite(capacity) || capacity < 0) errors.capacity = "总量必须为非负数字";
    if (!safetyStr.trim() || !Number.isFinite(safetyMargin) || safetyMargin < 0) errors.safety = "安全红线必须为非负数字";
    if (probeType === "command" && !probeCommand.trim()) errors.command = "请填写自定义探测命令";
    setFieldErrors(errors);
    if (Object.keys(errors).length) return;
    setBusy(true);
    try {
      await saveResourceAction({
        name: trimmed,
        kind,
        scope: scope.trim() || "global",
        unit: unit.trim() || "单位",
        capacity,
        safetyMargin,
        spillTarget: spillTarget.trim() || null,
        probe: {
          type: probeType,
          path: probeType === "builtin:disk" ? probePath.trim() || "/" : undefined,
          command: probeType === "command" ? probeCommand.trim() : undefined,
        },
      });
      setName("");
      setProbeCommand("");
      setShowCreateForm(false);
      toast.show(`已注册资源「${trimmed}」`);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "注册失败");
    } finally {
      setBusy(false);
    }
  };

  const handleLeaseTransition = async (
    leaseId: string,
    action: "release" | "pause" | "resume" | "spill" | "restore",
  ) => {
    if (busy) return;
    setBusy(true);
    try {
      await transitionLeaseAction({ leaseId, action });
      toast.show(`租约操作成功：${action}`);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteResource = async (res: ResourceDefinition) => {
    if (busy) return;
    setBusy(true);
    try {
      await removeResourceAction(res.id);
      setDeleteId(null);
      toast.show(`已移除资源「${res.name}」`);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "移除失败");
    } finally {
      setBusy(false);
    }
  };

  const handleStartSpeculative = async () => {
    if (busy) return;
    const selectedGoal = specIssueId ? localGoals.find(({ goal }) => goal.id === specIssueId) : localGoals[0];
    const issueId = selectedGoal?.localId ?? "";
    if (!issueId || !specTitle.trim() || !specHypothesis.trim()) {
      toast.show("请填写 Issue、探索标题与假设");
      return;
    }
    const maxDurationMin = Number(specMaxMin);
    if (!specMaxMin.trim() || !Number.isFinite(maxDurationMin) || maxDurationMin < 1 || maxDurationMin > 1440) {
      toast.show("预算上限必须为 1–1440 分钟");
      return;
    }
    setBusy(true);
    try {
      await startSpeculativeAction({
        issueId,
        title: specTitle.trim(),
        hypothesis: specHypothesis.trim(),
        resourceId: specResourceId.trim() || undefined,
        budgetCap: { maxDurationMin },
      });
      setSpecTitle("");
      setSpecHypothesis("");
      setShowSpecForm(false);
      toast.show("已登记只读探索与资源预算；不会自动创建 worktree 或启动执行器");
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "启动失败");
    } finally {
      setBusy(false);
    }
  };

  const handleBranchDecision = async (branchId: string, status: "adopted" | "discarded") => {
    setBusy(true);
    try {
      await updateSpeculativeAction({ branchId, status });
      toast.show(status === "adopted" ? "已采纳探索分支" : "已丢弃探索分支并释放关联租约");
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  // Aggregate active/historical lease summary per Issue
  const issueLedger = useMemo(() => {
    if (!snapshot) return [];
    const map = new Map<string, { issueId: string; active: number; queued: number; total: number }>();
    for (const l of snapshot.leases) {
      const cur = map.get(l.issueId) ?? { issueId: l.issueId, active: 0, queued: 0, total: 0 };
      cur.total += 1;
      if (l.status === "active") cur.active += 1;
      if (l.status === "queued") cur.queued += 1;
      map.set(l.issueId, cur);
    }
    return [...map.values()].sort((a, b) => b.active - a.active || b.queued - a.queued || b.total - a.total);
  }, [snapshot]);

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: palette.canvas }}
      contentContainerStyle={{ padding: 16, gap: 16 }}
    >
      {/* Header Bar */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 10 }}>
        <View>
          <Text style={{ fontSize: 15, fontWeight: "700", color: colors.foreground }}>资源水位、优先级队列与历史利用率</Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted, marginTop: 2 }}>
            按具体动作借还租约，内置探针或自定义命令均可接入
          </Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <ActionBtn
            label={busy ? "刷新中..." : "刷新探针"}
            variant="outline"
            disabled={busy}
            onPress={() => void handleRefresh()}
            colors={colors}
            palette={palette}
          />
          <ActionBtn
            label={showCreateForm ? "收起表单" : "+ 注册资源"}
            variant="primary"
            onPress={() => { setFieldErrors({}); setShowCreateForm((v) => !v); }}
            colors={colors}
            palette={palette}
          />
        </View>
      </View>

      {error ? (
        <View style={{ padding: 10, borderRadius: 8, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: colors.statusDanger }}>
          <Text style={{ fontSize: 12, color: colors.statusDanger }}>资源同步提示：{error}</Text>
        </View>
      ) : null}

      {/* Inline Resource Registration Form */}
      {showCreateForm ? (
        <View
          style={{
            padding: 14,
            borderRadius: 10,
            backgroundColor: palette.surface,
            borderWidth: hairline(),
            borderColor: palette.borderStrong,
            gap: 10,
          }}
        >
          <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>注册新资源</Text>
          {Object.values(fieldErrors).map((message) => <Text key={message} accessibilityRole="alert" style={{ fontSize: 12, color: colors.statusDanger }}>{message}</Text>)}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
            <View style={{ flex: 1, minWidth: 180, gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>资源名称</Text>
              <TextInput
                accessibilityLabel="资源名称"
                value={name}
                onChangeText={setName}
                placeholder="例如：共享云集群 GPU"
                placeholderTextColor={palette.textMuted}
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: colors.foreground,
                  fontSize: 12.5,
                }}
              />
            </View>
            <View style={{ width: 120, gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>总量</Text>
              <TextInput
                accessibilityLabel="资源总量"
                value={capacityStr}
                onChangeText={setCapacityStr}
                keyboardType="numeric"
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: colors.foreground,
                  fontFamily: MONO_FONT,
                  fontSize: 12.5,
                }}
              />
            </View>
            <View style={{ width: 80, gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>单位</Text>
              <TextInput
                accessibilityLabel="资源单位"
                value={unit}
                onChangeText={setUnit}
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: colors.foreground,
                  fontSize: 12.5,
                }}
              />
            </View>
            <View style={{ width: 100, gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>安全红线</Text>
              <TextInput
                accessibilityLabel="安全红线"
                value={safetyStr}
                onChangeText={setSafetyStr}
                keyboardType="numeric"
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: colors.foreground,
                  fontFamily: MONO_FONT,
                  fontSize: 12.5,
                }}
              />
            </View>
          </View>

          {/* Kind Selector */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted, marginRight: 4 }}>类型：</Text>
            {(["capacity", "stock", "quota", "human"] as const).map((k) => (
              <Pressable
                key={k}
                onPress={() => setKind(k)}
                style={{
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: kind === k ? palette.accentSoft : palette.subtle,
                  borderWidth: hairline(),
                  borderColor: kind === k ? colors.accent : palette.border,
                }}
              >
                <Text style={{ fontSize: 11.5, color: kind === k ? colors.accent : colors.foreground }}>{KIND_LABELS[k]}</Text>
              </Pressable>
            ))}
          </View>

          {/* Probe Selector */}
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
            <Text style={{ fontSize: 11, color: colors.foregroundMuted, marginRight: 4 }}>探针：</Text>
            {(["builtin:manual", "builtin:disk", "builtin:local-gpu", "command"] as const).map((p) => (
              <Pressable
                key={p}
                onPress={() => setProbeType(p)}
                style={{
                  paddingHorizontal: 9,
                  paddingVertical: 4,
                  borderRadius: 6,
                  backgroundColor: probeType === p ? palette.accentSoft : palette.subtle,
                  borderWidth: hairline(),
                  borderColor: probeType === p ? colors.accent : palette.border,
                }}
              >
                <Text style={{ fontSize: 11.5, color: probeType === p ? colors.accent : colors.foreground }}>{PROBE_LABELS[p]}</Text>
              </Pressable>
            ))}
          </View>

          {probeType === "builtin:disk" ? (
            <View style={{ gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>磁盘挂载路径</Text>
              <TextInput
                accessibilityLabel="磁盘挂载路径"
                value={probePath}
                onChangeText={setProbePath}
                placeholder="/"
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: colors.foreground,
                  fontFamily: MONO_FONT,
                  fontSize: 12,
                }}
              />
            </View>
          ) : null}

          {probeType === "command" ? (
            <View style={{ gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
                自定义探测命令（stdout 最后一行输出 JSON：{"{\"total\":16,\"available\":3,\"externalUsed\":11}"}）
              </Text>
              <TextInput
                accessibilityLabel="自定义探测命令"
                value={probeCommand}
                onChangeText={setProbeCommand}
                placeholder="python3 ~/probes/cloud_gpu.py"
                placeholderTextColor={palette.textMuted}
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: colors.foreground,
                  fontFamily: MONO_FONT,
                  fontSize: 12,
                }}
              />
            </View>
          ) : null}

          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
            <View style={{ flex: 1, minWidth: 160, gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>作用域 (Scope)</Text>
              <TextInput
                accessibilityLabel="资源作用域"
                value={scope}
                onChangeText={setScope}
                placeholder="host:local / global"
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: colors.foreground,
                  fontFamily: MONO_FONT,
                  fontSize: 12,
                }}
              />
            </View>
            <View style={{ flex: 1, minWidth: 160, gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>慢盘转存目标 (可选)</Text>
              <TextInput
                accessibilityLabel="慢盘转存目标"
                value={spillTarget}
                onChangeText={setSpillTarget}
                placeholder="/mnt/hdd/spill"
                placeholderTextColor={palette.textMuted}
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 10,
                  paddingVertical: 6,
                  color: colors.foreground,
                  fontFamily: MONO_FONT,
                  fontSize: 12,
                }}
              />
            </View>
          </View>

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <ActionBtn label="取消" variant="outline" onPress={() => setShowCreateForm(false)} colors={colors} palette={palette} />
            <ActionBtn label="确认注册" variant="primary" disabled={busy} onPress={() => void handleCreate()} colors={colors} palette={palette} />
          </View>
        </View>
      ) : null}

      {/* Real-time Resource Cards */}
      <View style={{ gap: 12 }}>
        {(snapshot?.resources ?? []).map((res) => {
          const probe = snapshot?.probes[res.id];
          const cap = computeResourceCapacityView(res, probe, snapshot?.leases ?? []);
          const activeLeases = (snapshot?.leases ?? []).filter((l) => l.resourceId === res.id && l.status === "active");
          const pausedLeases = (snapshot?.leases ?? []).filter(
            (l) => l.resourceId === res.id && (l.status === "suspended" || l.status === "spilled"),
          );
          const queuedEntries = snapshot?.queueOrder[res.id] ?? [];
          const totalDenom = cap.total > 0 ? cap.total : 1;
          const managedPct = Math.min(100, Math.round((cap.managedUsed / totalDenom) * 100));
          const externalPct = Math.min(100 - managedPct, Math.round((cap.externalUsed / totalDenom) * 100));
          const tone = cap.probeHealthy
            ? resolvePillTone(res, cap.available, cap.total, queuedEntries.length, colors)
            : { color: colors.statusDanger, warn: true };

          return (
            <View
              key={res.id}
              style={{
                padding: 14,
                borderRadius: 10,
                backgroundColor: palette.surface,
                borderWidth: hairline(),
                borderColor: tone.warn ? tone.color : palette.border,
                gap: 10,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                <View style={{ flex: 1 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                    <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>{res.name}</Text>
                    <Text style={{ fontSize: 11, color: colors.foregroundMuted, fontFamily: MONO_FONT }}>
                      {KIND_LABELS[res.kind]} · {res.scope} · {PROBE_LABELS[res.probe.type]}
                    </Text>
                  </View>
                  {probe?.error ? (
                    <Text style={{ fontSize: 11.5, color: colors.statusDanger, marginTop: 2 }}>
                      探针异常：{probe.error}
                    </Text>
                  ) : null}
                </View>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`移除资源 ${res.name}`}
                  disabled={busy}
                  onPress={() => setDeleteId(res.id)}
                  style={{ padding: 4 }}
                >
                  <Icon name="Trash2" size={14} color={palette.textMuted} />
                </Pressable>
              </View>

              {deleteId === res.id ? (
                <View style={{ gap: 8, padding: 10, borderWidth: hairline(), borderColor: colors.statusDanger, borderRadius: 6 }}>
                  <Text style={{ fontSize: 12, color: colors.foreground }}>确认移除「{res.name}」？活跃 {activeLeases.length} · 排队 {(snapshot?.leases ?? []).filter((lease) => lease.resourceId === res.id && lease.status === "queued").length}。活跃租约将先释放。</Text>
                  <View style={{ flexDirection: "row", gap: 8 }}>
                    <ActionBtn label="取消移除" disabled={busy} onPress={() => setDeleteId(null)} colors={colors} palette={palette} />
                    <ActionBtn label="确认移除" variant="danger" disabled={busy} onPress={() => void handleDeleteResource(res)} colors={colors} palette={palette} />
                  </View>
                </View>
              ) : null}

              {!cap.probeHealthy ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: 12, color: colors.statusDanger }}>探针异常 · 容量未知</Text>
                  <ActionBtn label="重试探针" variant="outline" disabled={busy} onPress={() => void handleRefresh()} colors={colors} palette={palette} />
                </View>
              ) : (
                <View style={{ gap: 5 }}>
                  <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                    <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: colors.foreground }}>
                      可用 {cap.available} / {cap.total} {res.unit}
                      {res.safetyMargin > 0 ? `（红线 ${res.safetyMargin}${res.unit}）` : ""}
                    </Text>
                    <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                      我方 {cap.managedUsed} · 外部 {cap.externalUsed} {res.unit}
                    </Text>
                  </View>
                  <View
                    style={{
                      height: 8,
                      borderRadius: 99,
                      backgroundColor: palette.subtle,
                      overflow: "hidden",
                      flexDirection: "row",
                    }}
                  >
                    <View style={{ width: `${managedPct}%`, backgroundColor: colors.statusSuccess }} />
                    <View style={{ width: `${externalPct}%`, backgroundColor: colors.statusWarning }} />
                  </View>
                </View>

              )}

              {/* Active Leases */}
              {activeLeases.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>正在占用 ({activeLeases.length})</Text>
                  {activeLeases.map((lease) => {
                    const g = goalsById.get(lease.issueId);
                    return (
                      <View
                        key={lease.id}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: 7,
                          backgroundColor: palette.subtle,
                          flexWrap: "wrap",
                        }}
                      >
                        <View style={{ flex: 1, minWidth: 160 }}>
                          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                            {g?.identifier ?? lease.issueId} · {lease.title}
                          </Text>
                          <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                            {lease.amount}{res.unit} · {lease.ownerType} · {YIELD_LABELS[lease.yieldMode]}
                            {lease.yieldHint?.costMin ? ` (~${lease.yieldHint.costMin}m)` : ""}
                          </Text>
                        </View>
                        <View style={{ flexDirection: "row", gap: 6 }}>
                          {lease.yieldMode === "pause" ? (
                            <ActionBtn
                              label="休眠让行"
                              disabled={busy}
                              variant="outline"
                              onPress={() => void handleLeaseTransition(lease.id, "pause")}
                              colors={colors}
                              palette={palette}
                            />
                          ) : null}
                          {lease.yieldMode === "spill" ? (
                            <View style={{ gap: 4 }}>
                              <ActionBtn
                              label="转存慢盘"
                              disabled={busy || !(lease.yieldHint?.target ?? res.spillTarget ?? "").trim()}
                              variant="outline"
                              onPress={() => void handleLeaseTransition(lease.id, "spill")}
                              colors={colors}
                              palette={palette}
                            />
                              {!(lease.yieldHint?.target ?? res.spillTarget ?? "").trim() ? <Text style={{ fontSize: 10, color: colors.statusWarning }}>未配置慢盘转存目标</Text> : null}
                            </View>
                          ) : null}
                          <ActionBtn
                            label="释放"
                            disabled={busy}
                            variant="outline"
                            onPress={() => void handleLeaseTransition(lease.id, "release")}
                            colors={colors}
                            palette={palette}
                          />
                        </View>
                      </View>
                    );
                  })}
                </View>
              ) : null}

              {/* Suspended / Spilled Leases */}
              {pausedLeases.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>已避让 / 转存 ({pausedLeases.length})</Text>
                  {pausedLeases.map((lease) => (
                    <View
                      key={lease.id}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 7,
                        backgroundColor: palette.subtle,
                      }}
                    >
                      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                        {lease.issueId} · {lease.title} ({lease.status === "spilled" ? "已转存慢盘" : "已休眠"})
                      </Text>
                      <ActionBtn
                        label={lease.status === "spilled" ? "迁回" : "恢复"}
                        disabled={busy}
                        variant="outline"
                        onPress={() => void handleLeaseTransition(lease.id, lease.status === "spilled" ? "restore" : "resume")}
                        colors={colors}
                        palette={palette}
                      />
                    </View>
                  ))}
                </View>
              ) : null}

              {/* Queued Leases */}
              {queuedEntries.length > 0 ? (
                <View style={{ gap: 6 }}>
                  <Text style={{ fontSize: 11, fontWeight: "600", color: colors.statusWarning }}>
                    优先级排队中 ({queuedEntries.length})
                  </Text>
                  {queuedEntries.map((entry) => {
                    const lease = snapshot?.leases.find((l) => l.id === entry.leaseId);
                    const g = goalsById.get(entry.issueId);
                    return (
                      <View
                        key={entry.leaseId}
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          paddingHorizontal: 10,
                          paddingVertical: 6,
                          borderRadius: 7,
                          backgroundColor: palette.subtle,
                          gap: 8,
                        }}
                      >
                        <View style={{ flex: 1 }}>
                          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                            #{entry.position} {g?.identifier ?? entry.issueId} · {lease?.title ?? entry.leaseId}
                          </Text>
                          <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>{entry.reason}</Text>
                        </View>
                        {lease ? (
                          <ActionBtn
                            label="取消排队"
                            disabled={busy}
                            variant="outline"
                            onPress={() => void handleLeaseTransition(lease.id, "release")}
                            colors={colors}
                            palette={palette}
                          />
                        ) : null}
                      </View>
                    );
                  })}
                </View>
              ) : null}
            </View>
          );
        })}
      </View>

      {/* Speculative Branch Exploration Section (M3) */}
      <View style={{ gap: 10, marginTop: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>
              分支探索（Speculative Exploration）
            </Text>
            <Text style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
              登记只读探索假设与预算；资源可让路正式任务，不会自动创建 worktree 或执行探索
            </Text>
          </View>
          <ActionBtn
            label={showSpecForm ? "收起" : "+ 发起分支探索"}
            variant="outline"
            onPress={() => setShowSpecForm((v) => !v)}
            colors={colors}
            palette={palette}
          />
        </View>

        {showSpecForm ? (
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              backgroundColor: palette.surface,
              borderWidth: hairline(),
              borderColor: palette.borderStrong,
              gap: 8,
            }}
          >
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <View style={{ width: "100%", minWidth: 0, gap: 6 }}>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>关联 Issue</Text>
                {localGoals.length === 0 ? <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>当前主机暂无可关联的 Issue</Text> : null}
                {localGoals.map(({ goal }, index) => (
                  <Pressable key={goal.id} accessibilityRole="button" accessibilityLabel={`关联 Issue ${goal.identifier ?? ""} · ${goal.title}`}
                    accessibilityState={{ selected: specIssueId ? goal.id === specIssueId : index === 0 }}
                    onPress={() => setSpecIssueId(goal.id)}
                    style={{ padding: 8, borderRadius: 6, borderWidth: hairline(), borderColor: palette.border, backgroundColor: (specIssueId ? goal.id === specIssueId : index === 0) ? palette.accentSoft : palette.surface }}>
                    <Text numberOfLines={2} style={{ fontSize: 12, color: colors.foreground }}>{goal.identifier ?? "Issue"} · {goal.title}</Text>
                  </Pressable>
                ))}
              </View>
              <View style={{ flex: 2, minWidth: 180, gap: 4 }}>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>探索标题</Text>
                <TextInput
                  accessibilityLabel="探索标题"
                value={specTitle}
                  onChangeText={setSpecTitle}
                  placeholder="例如：验证方案 A 离线指标"
                  placeholderTextColor={palette.textMuted}
                  style={{
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                    borderRadius: 6,
                    paddingHorizontal: 9,
                    paddingVertical: 5,
                    color: colors.foreground,
                    fontSize: 12,
                  }}
                />
              </View>
              <View style={{ width: 90, gap: 4 }}>
                <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>预算上限(分)</Text>
                <TextInput
                  accessibilityLabel="探索预算上限（分钟）"
                value={specMaxMin}
                  onChangeText={setSpecMaxMin}
                  keyboardType="numeric"
                  style={{
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                    borderRadius: 6,
                    paddingHorizontal: 9,
                    paddingVertical: 5,
                    color: colors.foreground,
                    fontFamily: MONO_FONT,
                    fontSize: 12,
                  }}
                />
              </View>
            </View>
            <View style={{ gap: 4 }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>假设 / 预测方向</Text>
              <TextInput
                accessibilityLabel="探索假设"
                value={specHypothesis}
                onChangeText={setSpecHypothesis}
                placeholder="例如：假设人类更倾向采用方案 A（低显存开销）"
                placeholderTextColor={palette.textMuted}
                style={{
                  borderWidth: hairline(),
                  borderColor: palette.borderStrong,
                  borderRadius: 6,
                  paddingHorizontal: 9,
                  paddingVertical: 5,
                  color: colors.foreground,
                  fontSize: 12,
                }}
              />
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
              <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>占用闲置资源（可选）：</Text>
              <Pressable
                onPress={() => setSpecResourceId("")}
                style={{
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: 6,
                  backgroundColor: specResourceId === "" ? palette.accentSoft : palette.subtle,
                }}
              >
                <Text style={{ fontSize: 11, color: specResourceId === "" ? colors.accent : colors.foreground }}>无</Text>
              </Pressable>
              {(snapshot?.resources ?? []).map((r) => (
                <Pressable
                  key={r.id}
                  onPress={() => setSpecResourceId(r.id)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 6,
                    backgroundColor: specResourceId === r.id ? palette.accentSoft : palette.subtle,
                  }}
                >
                  <Text style={{ fontSize: 11, color: specResourceId === r.id ? colors.accent : colors.foreground }}>
                    {r.name}
                  </Text>
                </Pressable>
              ))}
            </View>
            <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
              <ActionBtn label="取消" variant="outline" onPress={() => setShowSpecForm(false)} colors={colors} palette={palette} />
              <ActionBtn label="登记只读探索" variant="primary" disabled={busy} onPress={() => void handleStartSpeculative()} colors={colors} palette={palette} />
            </View>
          </View>
        ) : null}

        {(snapshot?.speculativeBranches ?? []).length === 0 ? (
          <View
            style={{
              padding: 12,
              borderRadius: 10,
              backgroundColor: palette.surface,
              borderWidth: hairline(),
              borderColor: palette.border,
            }}
          >
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              暂无分支探索记录。当 Issue 等待人类决策时，Agent 可通过 issue_speculative_start 发起只读探索。
            </Text>
          </View>
        ) : (
          (snapshot?.speculativeBranches ?? []).map((br) => {
            const g = goalsById.get(br.issueId);
            const statusText = {
              running: "已登记 / 预算计时中",
              paused: "已让路暂停",
              ready: "待拍板",
              adopted: "已采纳",
              discarded: "已丢弃",
            }[br.status];
            return (
              <View
                key={br.id}
                style={{
                  padding: 12,
                  borderRadius: 10,
                  backgroundColor: palette.surface,
                  borderWidth: hairline(),
                  borderColor: br.status === "ready" ? colors.accent : palette.border,
                  gap: 6,
                }}
              >
                <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground }}>
                    {g?.identifier ?? br.issueId} · {br.title}
                  </Text>
                  <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.accent }}>
                    [{statusText}] · {br.branchName} · 上限 {br.budgetCap.maxDurationMin}m · 只读探索预算
                  </Text>
                </View>
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>假设：{br.hypothesis}</Text>
                {br.evidenceSummary ? (
                  <Text style={{ fontSize: 12, color: colors.foreground }}>实测结论：{br.evidenceSummary}</Text>
                ) : null}
                {br.status === "running" || br.status === "paused" || br.status === "ready" ? (
                  <View style={{ flexDirection: "row", gap: 8, marginTop: 2 }}>
                    <ActionBtn
                      label="采纳分支"
                      variant="primary"
                      disabled={busy}
                      onPress={() => void handleBranchDecision(br.id, "adopted")}
                      colors={colors}
                      palette={palette}
                    />
                    <ActionBtn
                      label="丢弃并释放"
                      variant="outline"
                      disabled={busy}
                      onPress={() => void handleBranchDecision(br.id, "discarded")}
                      colors={colors}
                      palette={palette}
                    />
                  </View>
                ) : null}
              </View>
            );
          })
        )}
      </View>

      {/* Historical Utilization Section */}
      <View style={{ gap: 10, marginTop: 4 }}>
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 14, fontWeight: "700", color: colors.foreground }}>历史资源利用率回顾</Text>
          <View style={{ flexDirection: "row", gap: 6 }}>
            {(["24h", "7d"] as const).map((r) => (
              <Pressable
                key={r}
                onPress={() => setHistoryRange(r)}
                style={{
                  paddingHorizontal: 10,
                  paddingVertical: 4,
                  borderRadius: 999,
                  backgroundColor: historyRange === r ? palette.accentSoft : palette.surface,
                  borderWidth: hairline(),
                  borderColor: historyRange === r ? colors.accent : palette.border,
                }}
              >
                <Text style={{ fontSize: 11.5, fontWeight: "600", color: historyRange === r ? colors.accent : colors.foregroundMuted }}>
                  {r === "24h" ? "过去 24 小时" : "过去 7 天"}
                </Text>
              </Pressable>
            ))}
          </View>
        </View>

        {(snapshot?.resources ?? []).map((res) => {
          const buckets = buildResourceHistoryBuckets(res.id, snapshot?.samples ?? [], historyRange);
          return (
            <View
              key={`hist-${res.id}`}
              style={{
                padding: 14,
                borderRadius: 10,
                backgroundColor: palette.surface,
                borderWidth: hairline(),
                borderColor: palette.border,
                gap: 10,
              }}
            >
              <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center" }}>
                <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>{res.name}</Text>
                <Text style={{ fontSize: 11, color: palette.textMuted }}>
                  绿：我方占用 · 黄：外部占用 · 灰：空闲
                </Text>
              </View>
              <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8, height: 96 }}>
                {buckets.map((b) => (
                  <View key={b.tsStart} style={{ flex: 1, alignItems: "center", gap: 4, height: "100%", justifyContent: "flex-end" }}>
                    <View
                      style={{
                        width: "100%",
                        maxWidth: 32,
                        height: 72,
                        borderRadius: 5,
                        backgroundColor: palette.subtle,
                        overflow: "hidden",
                        flexDirection: "column-reverse",
                        borderWidth: hairline(),
                        borderColor: palette.border,
                      }}
                    >
                      <View style={{ height: `${b.managedPct}%`, backgroundColor: colors.statusSuccess }} />
                      <View style={{ height: `${b.externalPct}%`, backgroundColor: colors.statusWarning }} />
                    </View>
                    <Text style={{ fontSize: 10, fontFamily: MONO_FONT, color: palette.textMuted }}>{b.label}</Text>
                  </View>
                ))}
              </View>
            </View>
          );
        })}

        {/* Per-Issue Ledger */}
        {issueLedger.length > 0 ? (
          <View
            style={{
              padding: 14,
              borderRadius: 10,
              backgroundColor: palette.surface,
              borderWidth: hairline(),
              borderColor: palette.border,
              gap: 8,
            }}
          >
            <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>按 Issue 汇总的资源租约账本</Text>
            {issueLedger.map((row) => {
              const g = goalsById.get(row.issueId);
              return (
                <View
                  key={row.issueId}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    paddingVertical: 5,
                    borderBottomWidth: hairline(),
                    borderBottomColor: palette.border,
                  }}
                >
                  <Text style={{ fontSize: 12, color: colors.foreground }}>
                    {g?.identifier ?? row.issueId} {g?.title ? `· ${g.title}` : ""}
                  </Text>
                  <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                    活跃 {row.active} · 排队 {row.queued} · 累计 {row.total} 次
                  </Text>
                </View>
              );
            })}
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}
