import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { copyText, Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import type { Goal, LiveSession } from "../shared/contracts";
import {
  buildResourceHistoryBuckets,
  computeResourceCapacityView,
  formatProbeIntervalLabel,
  formatQuotaResetLabel,
  matchesResourceHost,
  type ResourceDefinition,
  type ResourceKind,
  type ResourceProbeSnapshot,
  type ResourceProbeType,
  type ResourceProposal,
} from "../shared/resources";
import { ActionBtn, MONO_FONT } from "./primitives";
import { useResourceActions, useResourceStore } from "./resource-store";
import { formatShortRelativeTime, hairline, type Colors, type GoalPalette } from "./theme";

const KIND_LABELS: Record<ResourceKind, string> = {
  paseo_host: "Paseo Host",
  api_quota: "API 额度",
  capacity: "独占算力",
  stock: "存量空间",
  quota: "可再生配额",
  human: "人类注意力",
};

const PROBE_LABELS: Record<ResourceProbeType, string> = {
  "builtin:paseo-host": "Paseo Host 探针",
  "builtin:disk": "内置磁盘 (df)",
  "builtin:local-gpu": "本机 GPU (nvidia-smi)",
  "builtin:manual": "手动容量",
  "builtin:paseo-inbox": "Paseo Inbox",
  command: "自定义轮询脚本",
};

const YIELD_LABELS = {
  none: "不可中断",
  pause: "可休眠",
  spill: "可转存",
} as const;

const PROPOSAL_SEVERITY_RANK: Record<ResourceProposal["severity"], number> = {
  critical: 0,
  warning: 1,
  info: 2,
};

const REGISTER_HOST_PROMPT =
  "请使用 issue_resource_save 将当前 Paseo Host 注册为资源（kind: paseo_host，自动探测 CPU/内存/磁盘/显卡以及已安装的 agentProviders）。";
const REGISTER_QUOTA_PROMPT =
  "请使用 issue_resource_save 帮我注册一个 API 额度资源（kind: api_quota），配置自定义轮询脚本并返回 {total, available, resetAt} JSON。";

function resolvePillTone(
  res: ResourceDefinition,
  available: number,
  total: number,
  queuedCount: number,
  probeHealthy: boolean,
  colors: Colors,
): { color: string; warn: boolean } {
  if (!probeHealthy) return { color: colors.statusDanger, warn: true };
  if (res.kind === "stock" || res.kind === "paseo_host") {
    if (res.safetyMargin > 0 && available < res.safetyMargin) return { color: colors.statusDanger, warn: true };
    if (res.safetyMargin > 0 && available < res.safetyMargin * 2) return { color: colors.statusWarning, warn: true };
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

function computeUsagePercent(
  res: ResourceDefinition,
  cap: ReturnType<typeof computeResourceCapacityView>,
  probe: ResourceProbeSnapshot | undefined,
): number {
  if (res.kind === "human") {
    const open = Number(probe?.meta?.openInboxCount ?? "0");
    return open > 0 ? 100 : 0;
  }
  if (cap.total <= 0) return 0;
  const used = Math.max(0, cap.total - cap.available);
  return Math.min(100, Math.max(0, Math.round((used / cap.total) * 100)));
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
  if (!snapshot || snapshot.resources.length === 0) return null;

  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{
        flexGrow: 0,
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
        const tone = resolvePillTone(res, cap.available, cap.total, qCount, cap.probeHealthy, colors);
        const valText = !cap.probeHealthy
          ? "探针异常 · 容量未知"
          : res.kind === "human"
            ? `待处理 ${probe?.meta?.openInboxCount ?? "0"}`
            : res.kind === "stock" || res.kind === "paseo_host"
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
            {res.identifier ? (
              <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                {res.identifier}
              </Text>
            ) : null}
            <Text style={{ fontSize: 11.5, fontWeight: "500", color: colors.foreground }}>{res.name}</Text>
            <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
              {valText}
              {qCount > 0 ? ` · 排队${qCount}` : ""}
            </Text>
          </Pressable>
        );
      })}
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
  const { resolveProposalAction } = useResourceActions();
  const toast = useToast();
  const [busyId, setBusyId] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const openProposals = useMemo(
    () =>
      (snapshot?.proposals ?? [])
        .filter((p) => p.status === "open")
        .sort((a, b) => PROPOSAL_SEVERITY_RANK[a.severity] - PROPOSAL_SEVERITY_RANK[b.severity]),
    [snapshot?.proposals],
  );
  if (openProposals.length === 0) return null;

  const visibleProposals = expanded ? openProposals : openProposals.slice(0, 1);

  const handleOption = async (proposalId: string, optionId: string, label: string) => {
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

  const renderProposalCard = (prop: ResourceProposal) => {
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
          padding: 9,
          borderRadius: 8,
          backgroundColor: palette.surface,
          borderWidth: hairline(),
          borderColor,
          gap: 5,
        }}
      >
        <Text numberOfLines={2} style={{ fontSize: 12.5, fontWeight: "700", color: colors.foreground }}>
          {prop.title}
        </Text>
        <Text numberOfLines={expanded ? 4 : 2} style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
          {prop.summary}
        </Text>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
          {prop.options.map((opt, idx) => (
            <ActionBtn
              key={opt.id}
              label={opt.label}
              variant={idx === 0 && opt.action !== "dismiss" ? "primary" : "outline"}
              disabled={busyId === prop.id}
              onPress={() => void handleOption(prop.id, opt.id, opt.label)}
              colors={colors}
              palette={palette}
            />
          ))}
        </View>
      </View>
    );
  };

  return (
    <View
      style={{
        paddingHorizontal: 10,
        paddingVertical: 8,
        gap: 6,
        borderBottomWidth: hairline(),
        borderBottomColor: palette.border,
        backgroundColor: palette.subtle,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>
          资源提醒与分支探索提案 ({openProposals.length})
        </Text>
        {openProposals.length > 1 ? (
          <ActionBtn
            label={expanded ? "收起" : `展开全部 (${openProposals.length})`}
            size="xs"
            variant="outline"
            onPress={() => setExpanded((v) => !v)}
            colors={colors}
            palette={palette}
          />
        ) : null}
      </View>
      {expanded ? (
        <ScrollView style={{ maxHeight: 220 }} contentContainerStyle={{ gap: 8 }}>
          {visibleProposals.map(renderProposalCard)}
        </ScrollView>
      ) : (
        <View style={{ gap: 6 }}>{visibleProposals.map(renderProposalCard)}</View>
      )}
    </View>
  );
}

/**
 * Dedicated Resources Screen:
 * - Two top-level tabs: "预警" (Alerts) & "列表" (Resources List)
 * - Click any resource row or alert to open Resource Detail (3-layer occupancy + history + activity)
 * - Registration is guided through Paseo Agent sessions via `issue_resource_save`
 */
export function ResourcesScreen({
  goals,
  liveSessions = {},
  selfHostId = null,
  colors,
  palette,
}: {
  goals: readonly Goal[];
  liveSessions?: Readonly<Record<string, LiveSession>>;
  selfHostId?: string | null;
  colors: Colors;
  palette: GoalPalette;
}) {
  const { snapshot, error } = useResourceStore();
  const {
    refreshResourcesAction,
    removeResourceAction,
    resolveProposalAction,
    transitionLeaseAction,
    updateSpeculativeAction,
  } = useResourceActions();
  const toast = useToast();

  const [activeTab, setActiveTab] = useState<"alerts" | "list">("list");
  const [selectedResourceId, setSelectedResourceId] = useState<string | null>(null);
  const [occupancyTab, setOccupancyTab] = useState<"goals" | "sessions" | "jobs">("goals");
  const [historyRange, setHistoryRange] = useState<"24h" | "7d">("7d");
  const [showAgentGuide, setShowAgentGuide] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const goalsById = useMemo(() => new Map(goals.map((g) => [g.id, g])), [goals]);

  const openProposals = useMemo(
    () =>
      (snapshot?.proposals ?? [])
        .filter((p) => p.status === "open")
        .sort((a, b) => PROPOSAL_SEVERITY_RANK[a.severity] - PROPOSAL_SEVERITY_RANK[b.severity]),
    [snapshot?.proposals],
  );

  const probeErrorResources = useMemo(
    () =>
      (snapshot?.resources ?? []).filter((r) => {
        const p = snapshot?.probes[r.id];
        return Boolean(p?.error) && r.probe.type !== "builtin:manual";
      }),
    [snapshot?.resources, snapshot?.probes],
  );

  const alertCount = openProposals.length + probeErrorResources.length;

  const selectedResource = useMemo(
    () => (selectedResourceId ? (snapshot?.resources ?? []).find((r) => r.id === selectedResourceId) ?? null : null),
    [selectedResourceId, snapshot?.resources],
  );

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

  const handleLeaseTransition = async (
    leaseId: string,
    action: "release" | "pause" | "resume" | "spill" | "restore",
  ) => {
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

  const handleProposalOption = async (proposalId: string, optionId: string, label: string) => {
    setBusy(true);
    try {
      await resolveProposalAction({ proposalId, optionId });
      toast.show(`已执行：${label}`);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "执行失败");
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteResource = async (res: ResourceDefinition) => {
    setBusy(true);
    try {
      await removeResourceAction(res.id);
      setConfirmDeleteId(null);
      if (selectedResourceId === res.id) setSelectedResourceId(null);
      toast.show(`已移除资源「${res.identifier || res.id} · ${res.name}」`);
    } catch (err) {
      toast.show(err instanceof Error ? err.message : "移除失败");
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

  const handleCopyPrompt = (text: string, label: string) => {
    void copyText(text);
    toast.show(`已复制「${label}」指令，可直接粘贴到任意 Paseo 会话发送`);
  };

  // ===========================================================================
  // Resource Detail View (3-Layer Occupancy + History + Activity)
  // ===========================================================================
  if (selectedResource && snapshot) {
    const res = selectedResource;
    const probe = snapshot.probes[res.id];
    const cap = computeResourceCapacityView(res, probe, snapshot.leases);
    const usagePct = computeUsagePercent(res, cap, probe);
    const resetLabel = formatQuotaResetLabel(probe?.resetAt ?? res.resetAt);

    const resLeases = snapshot.leases.filter((l) => l.resourceId === res.id);
    const activeLeases = resLeases.filter((l) => l.status === "active");
    const pausedLeases = resLeases.filter((l) => l.status === "suspended" || l.status === "spilled");
    const queuedEntries = snapshot.queueOrder[res.id] ?? [];

    // Layer 1: Goal / Issue occupancy
    const goalOccupancy = new Map<string, { issueId: string; activeAmount: number; queuedCount: number; leases: number }>();
    for (const l of resLeases) {
      if (l.status !== "active" && l.status !== "queued") continue;
      const cur = goalOccupancy.get(l.issueId) ?? { issueId: l.issueId, activeAmount: 0, queuedCount: 0, leases: 0 };
      cur.leases += 1;
      if (l.status === "active") cur.activeAmount += l.amount;
      if (l.status === "queued") cur.queuedCount += 1;
      goalOccupancy.set(l.issueId, cur);
    }

    // Layer 2: Session occupancy (explicit session leases + live Paseo sessions strictly on this paseo_host, deduped)
    const sessionLeases = resLeases.filter((l) => l.ownerType === "session" && l.status !== "released");
    const leasedSessionKeys = new Set(sessionLeases.map((l) => l.ownerId));
    const hostLiveSessions =
      res.kind === "paseo_host"
        ? Object.values(liveSessions).filter(
            (s) =>
              matchesResourceHost(res, s.serverId, selfHostId) &&
              (s.status === "running" || s.status === "initializing" || Boolean(s.pendingPermissionId)) &&
              !leasedSessionKeys.has(s.agentId) &&
              !leasedSessionKeys.has(`${s.serverId}:${s.agentId}`),
          )
        : [];

    // Layer 3: Background jobs & artifacts (explicit job/artifact leases + active tasks strictly on this paseo_host, deduped)
    const jobLeases = resLeases.filter(
      (l) => (l.ownerType === "job" || l.ownerType === "artifact") && l.status !== "released",
    );
    const leasedJobIds = new Set(jobLeases.map((l) => l.ownerId));
    const hostComputations =
      res.kind === "paseo_host"
        ? goals.flatMap((g) =>
            (g.tasks ?? [])
              .filter(
                (t) =>
                  matchesResourceHost(res, t.serverId, selfHostId) &&
                  (t.status === "running" || t.status === "stalled") &&
                  !leasedJobIds.has(t.id),
              )
              .map((t) => ({ goal: g, task: t })),
          )
        : [];

    const buckets = buildResourceHistoryBuckets(res.id, snapshot.samples, historyRange);
    const resActivities = (snapshot.activities ?? []).filter((a) => a.resourceId === res.id);
    const hostMetrics = probe?.hostMetrics;

    return (
      <ScrollView
        style={{ flex: 1, backgroundColor: palette.canvas }}
        contentContainerStyle={{ padding: 16, gap: 14 }}
      >
        {/* Detail Top Bar */}
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 0 }}>
            <ActionBtn
              label="← 返回"
              size="xs"
              variant="outline"
              onPress={() => {
                setSelectedResourceId(null);
                setConfirmDeleteId(null);
              }}
              colors={colors}
              palette={palette}
            />
            <Text style={{ fontSize: 13, fontFamily: MONO_FONT, fontWeight: "700", color: colors.accent }}>
              {res.identifier || res.id}
            </Text>
            <Text numberOfLines={1} style={{ fontSize: 15, fontWeight: "700", color: colors.foreground, flexShrink: 1 }}>
              {res.name}
            </Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            <ActionBtn
              label={busy ? "刷新中..." : "刷新探针"}
              size="xs"
              variant="outline"
              disabled={busy}
              onPress={() => void handleRefresh()}
              colors={colors}
              palette={palette}
            />
            {confirmDeleteId === res.id ? (
              <>
                <ActionBtn
                  label="确认移除"
                  size="xs"
                  variant="primary"
                  disabled={busy}
                  onPress={() => void handleDeleteResource(res)}
                  colors={colors}
                  palette={palette}
                />
                <ActionBtn
                  label="取消"
                  size="xs"
                  variant="outline"
                  disabled={busy}
                  onPress={() => setConfirmDeleteId(null)}
                  colors={colors}
                  palette={palette}
                />
              </>
            ) : (
              <ActionBtn
                label="移除资源"
                size="xs"
                variant="outline"
                disabled={busy}
                onPress={() => setConfirmDeleteId(res.id)}
                colors={colors}
                palette={palette}
              />
            )}
          </View>
        </View>

        {/* Overview & Hardware/Quota Metrics */}
        <View
          style={{
            padding: 14,
            borderRadius: 10,
            backgroundColor: palette.surface,
            borderWidth: hairline(),
            borderColor: cap.probeHealthy ? palette.border : colors.statusDanger,
            gap: 10,
          }}
        >
          <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
            <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
              {KIND_LABELS[res.kind]} · {res.scope} · {PROBE_LABELS[res.probe.type]} · {formatProbeIntervalLabel(res.probe.intervalMs)}
              {probe?.meta?.source === "federated" ? " · 联邦子主机上报" : ""}
            </Text>
            {resetLabel ? (
              <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: colors.accent, fontWeight: "600" }}>
                {resetLabel}
              </Text>
            ) : null}
          </View>

          {!cap.probeHealthy ? (
            <Text style={{ fontSize: 12, color: colors.statusDanger }}>
              探针异常（容量未知，已暂停新准入）：{probe?.error ?? "探测失败"}
            </Text>
          ) : (
            <View style={{ gap: 6 }}>
              <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                <Text style={{ fontSize: 13, fontWeight: "600", fontFamily: MONO_FONT, color: colors.foreground }}>
                  已用 {usagePct}% · 可用 {cap.available} / {cap.total} {res.unit}
                </Text>
                <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                  我方 {cap.managedUsed} · 外部 {cap.externalUsed} {res.unit}
                  {res.safetyMargin > 0 ? ` · 红线 ${res.safetyMargin}${res.unit}` : ""}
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
                <View
                  style={{
                    width: `${Math.min(100, Math.round((cap.managedUsed / Math.max(1, cap.total)) * 100))}%`,
                    backgroundColor: colors.statusSuccess,
                  }}
                />
                <View
                  style={{
                    width: `${Math.min(100, Math.round((cap.externalUsed / Math.max(1, cap.total)) * 100))}%`,
                    backgroundColor: colors.statusWarning,
                  }}
                />
              </View>
            </View>
          )}

          {/* Paseo Host Hardware & Installed Agent Providers */}
          {hostMetrics ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginTop: 2 }}>
              <View style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, backgroundColor: palette.subtle }}>
                <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>CPU</Text>
                <Text style={{ fontSize: 12, fontFamily: MONO_FONT, fontWeight: "600", color: colors.foreground }}>
                  {hostMetrics.cpuCores} 核 · 负载 {hostMetrics.cpuLoadPct}%
                </Text>
              </View>
              <View style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, backgroundColor: palette.subtle }}>
                <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>内存</Text>
                <Text style={{ fontSize: 12, fontFamily: MONO_FONT, fontWeight: "600", color: colors.foreground }}>
                  剩 {hostMetrics.memFreeGb} / {hostMetrics.memTotalGb} GB
                </Text>
              </View>
              <View style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, backgroundColor: palette.subtle }}>
                <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>磁盘</Text>
                <Text style={{ fontSize: 12, fontFamily: MONO_FONT, fontWeight: "600", color: colors.foreground }}>
                  剩 {hostMetrics.diskFreeGb} / {hostMetrics.diskTotalGb} GB
                </Text>
              </View>
              {typeof hostMetrics.gpuTotal === "number" ? (
                <View style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, backgroundColor: palette.subtle }}>
                  <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>显卡 (GPU)</Text>
                  <Text style={{ fontSize: 12, fontFamily: MONO_FONT, fontWeight: "600", color: colors.foreground }}>
                    空闲 {hostMetrics.gpuAvailable ?? 0} / {hostMetrics.gpuTotal} 卡
                  </Text>
                </View>
              ) : null}
              {(hostMetrics.agentProviders?.length ?? res.agentProviders?.length ?? 0) > 0 ? (
                <View style={{ paddingHorizontal: 10, paddingVertical: 6, borderRadius: 7, backgroundColor: palette.subtle }}>
                  <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>已安装 Agent Providers</Text>
                  <Text style={{ fontSize: 12, fontFamily: MONO_FONT, fontWeight: "600", color: colors.accent }}>
                    {(hostMetrics.agentProviders ?? res.agentProviders).join(" · ")}
                  </Text>
                </View>
              ) : null}
            </View>
          ) : null}

          {res.probe.type === "command" && res.probe.command ? (
            <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
              轮询脚本：{res.probe.command}
            </Text>
          ) : null}
        </View>

        {/* Three-Layer Occupancy Section (Tabbed) */}
        <View
          style={{
            padding: 14,
            borderRadius: 10,
            backgroundColor: palette.surface,
            borderWidth: hairline(),
            borderColor: palette.border,
            gap: 12,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
            <Text style={{ fontSize: 13.5, fontWeight: "700", color: colors.foreground }}>占用情况</Text>
            <View
              accessibilityRole="tablist"
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 2,
                padding: 2,
                borderRadius: 7,
                backgroundColor: palette.subtle,
                borderWidth: hairline(),
                borderColor: palette.border,
              }}
            >
              {(
                [
                  { id: "goals" as const, label: "目标", count: goalOccupancy.size },
                  { id: "sessions" as const, label: "会话", count: sessionLeases.length + hostLiveSessions.length },
                  { id: "jobs" as const, label: "后台任务", count: jobLeases.length + hostComputations.length },
                ]
              ).map((tab) => {
                const active = occupancyTab === tab.id;
                return (
                  <Pressable
                    key={tab.id}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: active }}
                    onPress={() => setOccupancyTab(tab.id)}
                    style={{
                      height: 24,
                      paddingHorizontal: 9,
                      borderRadius: 5,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      backgroundColor: active ? palette.surface : "transparent",
                      borderWidth: active ? hairline() : 0,
                      borderColor: active ? palette.border : "transparent",
                    }}
                  >
                    <Text
                      style={{
                        fontSize: 12,
                        fontWeight: active ? "600" : "500",
                        color: active ? colors.foreground : colors.foregroundMuted,
                      }}
                    >
                      {tab.label}
                    </Text>
                    <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                      {tab.count}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Layer 1: Goals */}
          {occupancyTab === "goals" ? (
            <View style={{ gap: 6 }}>
              {goalOccupancy.size === 0 ? (
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>当前无目标直接占用或排队此资源</Text>
              ) : (
                [...goalOccupancy.values()].map((row) => {
                  const g = goalsById.get(row.issueId);
                  return (
                    <View
                      key={row.issueId}
                      style={{
                        flexDirection: "row",
                        justifyContent: "space-between",
                        alignItems: "center",
                        paddingHorizontal: 10,
                        paddingVertical: 6,
                        borderRadius: 7,
                        backgroundColor: palette.subtle,
                      }}
                    >
                      <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground, flex: 1 }}>
                        {g?.identifier ?? row.issueId} {g?.title ? `· ${g.title}` : ""}
                      </Text>
                      <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                        活跃 {row.activeAmount}{res.unit}
                        {row.queuedCount > 0 ? ` · 排队 ${row.queuedCount}` : ""}
                      </Text>
                    </View>
                  );
                })
              )}
            </View>
          ) : null}

          {/* Layer 2: Sessions */}
          {occupancyTab === "sessions" ? (
            <View style={{ gap: 8 }}>
              {sessionLeases.length === 0 && hostLiveSessions.length === 0 ? (
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>当前无活跃 Agent 会话占用</Text>
              ) : (
                <>
                  {sessionLeases.length > 0 ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>
                        已申请的资源占用 ({sessionLeases.length})
                      </Text>
                      {sessionLeases.map((lease) => (
                        <View
                          key={lease.id}
                          style={{
                            flexDirection: "row",
                            justifyContent: "space-between",
                            alignItems: "center",
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 7,
                            backgroundColor: palette.subtle,
                            gap: 8,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: colors.foreground, flex: 1 }}>
                            {lease.title} ({lease.ownerId.slice(0, 12)}) · {lease.amount}{res.unit} [{lease.status}]
                          </Text>
                          <ActionBtn
                            label="释放"
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onPress={() => void handleLeaseTransition(lease.id, "release")}
                            colors={colors}
                            palette={palette}
                          />
                        </View>
                      ))}
                    </View>
                  ) : null}
                  {hostLiveSessions.length > 0 ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>
                        该主机活跃会话（实时观测，未申请资源配额 · {hostLiveSessions.length}）
                      </Text>
                      {hostLiveSessions.map((sess) => (
                        <View
                          key={`${sess.serverId}:${sess.agentId}`}
                          style={{
                            flexDirection: "row",
                            justifyContent: "space-between",
                            alignItems: "center",
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 7,
                            backgroundColor: palette.subtle,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: colors.foreground, flex: 1 }}>
                            {sess.title || sess.agentId.slice(0, 10)}
                          </Text>
                          <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.statusSuccess }}>
                            {sess.provider || "agent"} · {sess.status}
                          </Text>
                        </View>
                      ))}
                    </View>
                  ) : null}
                </>
              )}
            </View>
          ) : null}

          {/* Layer 3: Background Jobs & Artifacts */}
          {occupancyTab === "jobs" ? (
            <View style={{ gap: 8 }}>
              {jobLeases.length === 0 && hostComputations.length === 0 ? (
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>当前无后台任务或大文件产物占用</Text>
              ) : (
                <>
                  {jobLeases.length > 0 ? (
                    <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted }}>
                      已申请的资源占用 ({jobLeases.length})
                    </Text>
                  ) : null}
                {jobLeases.map((lease) => {
                  const g = goalsById.get(lease.issueId);
                  const spillTargetConfigured = Boolean((lease.yieldHint?.target ?? res.spillTarget ?? "").trim());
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
                          {lease.amount}{res.unit} · {lease.ownerType} · {lease.status} · {YIELD_LABELS[lease.yieldMode]}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", gap: 6 }}>
                        {lease.status === "active" && lease.yieldMode === "pause" ? (
                          <ActionBtn
                            label="休眠让行"
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onPress={() => void handleLeaseTransition(lease.id, "pause")}
                            colors={colors}
                            palette={palette}
                          />
                        ) : null}
                        {lease.status === "active" && lease.yieldMode === "spill" ? (
                          <ActionBtn
                            label={spillTargetConfigured ? "转存慢盘" : "转存慢盘(未配目标)"}
                            size="xs"
                            variant="outline"
                            disabled={busy || !spillTargetConfigured}
                            onPress={() => void handleLeaseTransition(lease.id, "spill")}
                            colors={colors}
                            palette={palette}
                          />
                        ) : null}
                        {lease.status === "suspended" || lease.status === "spilled" ? (
                          <ActionBtn
                            label={lease.status === "spilled" ? "迁回" : "恢复"}
                            size="xs"
                            variant="outline"
                            disabled={busy}
                            onPress={() =>
                              void handleLeaseTransition(lease.id, lease.status === "spilled" ? "restore" : "resume")
                            }
                            colors={colors}
                            palette={palette}
                          />
                        ) : null}
                        <ActionBtn
                          label={lease.status === "queued" ? "取消排队" : "释放"}
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onPress={() => void handleLeaseTransition(lease.id, "release")}
                          colors={colors}
                          palette={palette}
                        />
                      </View>
                    </View>
                  );
                })}
                  {hostComputations.length > 0 ? (
                    <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foregroundMuted, marginTop: jobLeases.length > 0 ? 4 : 0 }}>
                      该主机运行中后台任务（实时观测，未申请资源配额 · {hostComputations.length}）
                    </Text>
                  ) : null}
                  {hostComputations.map(({ goal, task }) => (
                  <View
                    key={`${goal.id}:${task.id}`}
                    style={{
                      flexDirection: "row",
                      justifyContent: "space-between",
                      alignItems: "center",
                      paddingHorizontal: 10,
                      paddingVertical: 6,
                      borderRadius: 7,
                      backgroundColor: palette.subtle,
                    }}
                  >
                    <Text style={{ fontSize: 12, color: colors.foreground, flex: 1 }}>
                      {goal.identifier} · {task.title}
                    </Text>
                    <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.statusWarning }}>
                      {task.status} {task.progress !== null ? `${Math.round(task.progress)}%` : ""}
                    </Text>
                  </View>
                ))}
              </>
            )}
          </View>
          ) : null}

          {/* Priority Queue Summary */}
          {queuedEntries.length > 0 ? (
            <View style={{ gap: 6, paddingTop: 4, borderTopWidth: hairline(), borderTopColor: palette.border }}>
              <Text style={{ fontSize: 11.5, fontWeight: "700", color: colors.statusWarning }}>
                当前排队顺序 ({queuedEntries.length})
              </Text>
              {queuedEntries.map((entry) => (
                <Text key={entry.leaseId} style={{ fontSize: 11.5, color: colors.foregroundMuted }}>
                  #{entry.position} {goalsById.get(entry.issueId)?.identifier ?? entry.issueId} — {entry.reason}
                </Text>
              ))}
            </View>
          ) : null}
        </View>

        {/* Historical Utilization Chart (24h / 7d) */}
        <View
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
            <Text style={{ fontSize: 13.5, fontWeight: "700", color: colors.foreground }}>历史资源利用率</Text>
            <View style={{ flexDirection: "row", gap: 6 }}>
              {(["24h", "7d"] as const).map((r) => (
                <Pressable
                  key={r}
                  accessibilityRole="button"
                  onPress={() => setHistoryRange(r)}
                  style={{
                    paddingHorizontal: 9,
                    paddingVertical: 3,
                    borderRadius: 999,
                    backgroundColor: historyRange === r ? palette.accentSoft : palette.subtle,
                    borderWidth: hairline(),
                    borderColor: historyRange === r ? colors.accent : palette.border,
                  }}
                >
                  <Text style={{ fontSize: 11, fontWeight: "600", color: historyRange === r ? colors.accent : colors.foregroundMuted }}>
                    {r === "24h" ? "24h" : "7d"}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
          <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 8, height: 96 }}>
            {buckets.map((b) => (
              <View key={b.tsStart} style={{ flex: 1, alignItems: "center", gap: 4, height: "100%", justifyContent: "flex-end" }}>
                <View
                  style={{
                    width: "100%",
                    maxWidth: 34,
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
          <Text style={{ fontSize: 11, color: palette.textMuted }}>
            绿：我方占用 · 黄：外部占用 · 灰：空闲
          </Text>
        </View>

        {/* Resource Activity History (like Issue Activity) */}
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
          <Text style={{ fontSize: 13.5, fontWeight: "700", color: colors.foreground }}>
            占用历史记录 ({resActivities.length})
          </Text>
          {resActivities.length === 0 ? (
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>暂无历史记录</Text>
          ) : (
            resActivities.slice(0, 40).map((act) => {
              const g = act.issueId ? goalsById.get(act.issueId) : undefined;
              return (
                <View
                  key={act.id}
                  style={{
                    flexDirection: "row",
                    justifyContent: "space-between",
                    alignItems: "flex-start",
                    gap: 10,
                    paddingVertical: 6,
                    borderBottomWidth: hairline(),
                    borderBottomColor: palette.border,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0 }}>
                    <Text style={{ fontSize: 12, color: colors.foreground }}>
                      {g ? `[${g.identifier}] ` : act.issueId ? `[${act.issueId}] ` : ""}
                      {act.summary}
                    </Text>
                    <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                      {act.actorLabel} · {act.kind}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: palette.textMuted }}>
                    {formatShortRelativeTime(act.at)}
                  </Text>
                </View>
              );
            })
          )}
        </View>

        {pausedLeases.length > 0 ? (
          <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>
            当前有 {pausedLeases.length} 个已避让/转存租约，可在上方「后台任务与产物占用」中一键恢复。
          </Text>
        ) : null}
      </ScrollView>
    );
  }

  // ===========================================================================
  // Top-Level View: "预警" (Alerts) | "列表" (Resources List)
  // ===========================================================================
  return (
    <View style={{ flex: 1, backgroundColor: palette.canvas }}>
      {/* Top Bar with 预警 / 列表 Tab Switch */}
      <View
        style={{
          minHeight: 44,
          paddingHorizontal: 14,
          paddingVertical: 8,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
          borderBottomWidth: hairline(),
          borderBottomColor: palette.border,
          backgroundColor: palette.surface,
        }}
      >
        <View
          accessibilityRole="tablist"
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 2,
            padding: 2,
            borderRadius: 7,
            backgroundColor: palette.subtle,
            borderWidth: hairline(),
            borderColor: palette.border,
          }}
        >
          {(
            [
              { id: "alerts" as const, label: "预警", badge: alertCount },
              { id: "list" as const, label: "列表", badge: snapshot?.resources.length ?? 0 },
            ]
          ).map((tab) => {
            const active = activeTab === tab.id;
            return (
              <Pressable
                key={tab.id}
                accessibilityRole="tab"
                accessibilityState={{ selected: active }}
                onPress={() => setActiveTab(tab.id)}
                style={{
                  height: 24,
                  paddingHorizontal: 10,
                  borderRadius: 5,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 5,
                  backgroundColor: active ? palette.surface : "transparent",
                  borderWidth: active ? hairline() : 0,
                  borderColor: active ? palette.border : "transparent",
                }}
              >
                <Text style={{ fontSize: 12.5, fontWeight: active ? "600" : "500", color: active ? colors.foreground : colors.foregroundMuted }}>
                  {tab.label}
                </Text>
                {tab.badge > 0 ? (
                  <Text
                    style={{
                      fontSize: 10.5,
                      fontFamily: MONO_FONT,
                      fontWeight: "700",
                      color: tab.id === "alerts" ? colors.statusDanger : colors.foregroundMuted,
                    }}
                  >
                    {tab.badge}
                  </Text>
                ) : null}
              </Pressable>
            );
          })}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <ActionBtn
            label={busy ? "刷新中..." : "刷新"}
            size="xs"
            variant="outline"
            disabled={busy}
            onPress={() => void handleRefresh()}
            colors={colors}
            palette={palette}
          />
          <ActionBtn
            label={showAgentGuide ? "收起注册指引" : "+ 会话注册资源"}
            size="xs"
            variant="primary"
            onPress={() => setShowAgentGuide((v) => !v)}
            colors={colors}
            palette={palette}
          />
        </View>
      </View>

      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 14, gap: 12 }}>
        {error ? (
          <View style={{ padding: 10, borderRadius: 8, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: colors.statusDanger }}>
            <Text style={{ fontSize: 12, color: colors.statusDanger }}>资源同步提示：{error}</Text>
          </View>
        ) : null}

        {/* Agent Session Registration Guide (replaces manual UI form) */}
        {showAgentGuide ? (
          <View
            style={{
              padding: 14,
              borderRadius: 10,
              backgroundColor: palette.surface,
              borderWidth: hairline(),
              borderColor: colors.accent,
              gap: 10,
            }}
          >
            <Text style={{ fontSize: 13.5, fontWeight: "700", color: colors.foreground }}>
              在 Paseo 会话中通过 Agent 注册资源
            </Text>
            <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
              资源参数较多且配置频率低，建议直接在任意 Paseo 会话里让 Agent 自动探测机器硬件或编写额度轮询脚本，并调用 MCP 工具{" "}
              <Text style={{ fontFamily: MONO_FONT, color: colors.accent }}>issue_resource_save</Text> 完成注册（自动分配 R-1、R-2… 编号）。
            </Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ActionBtn
                label="复制：注册 Paseo Host 机器"
                size="xs"
                variant="primary"
                onPress={() => handleCopyPrompt(REGISTER_HOST_PROMPT, "注册 Paseo Host")}
                colors={colors}
                palette={palette}
              />
              <ActionBtn
                label="复制：注册 API 额度（自定义轮询）"
                size="xs"
                variant="outline"
                onPress={() => handleCopyPrompt(REGISTER_QUOTA_PROMPT, "注册 API 额度")}
                colors={colors}
                palette={palette}
              />
            </View>
          </View>
        ) : null}

        {/* TAB 1: ALERTS */}
        {activeTab === "alerts" ? (
          <View style={{ gap: 10 }}>
            {alertCount === 0 ? (
              <View
                style={{
                  padding: 20,
                  borderRadius: 10,
                  backgroundColor: palette.surface,
                  borderWidth: hairline(),
                  borderColor: palette.border,
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Text style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground }}>
                  当前无资源预警或待处理提案
                </Text>
                <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                  磁盘水位、算力队列与探针状态均正常
                </Text>
                <ActionBtn
                  label="查看资源列表"
                  size="xs"
                  variant="outline"
                  onPress={() => setActiveTab("list")}
                  colors={colors}
                  palette={palette}
                />
              </View>
            ) : (
              <>
                {openProposals.map((prop) => {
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
                        padding: 12,
                        borderRadius: 10,
                        backgroundColor: palette.surface,
                        borderWidth: hairline(),
                        borderColor,
                        gap: 6,
                      }}
                    >
                      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
                        <Text style={{ fontSize: 13, fontWeight: "700", color: colors.foreground, flex: 1 }}>
                          {prop.title}
                        </Text>
                        {prop.resourceId ? (
                          <ActionBtn
                            label="查看详情 →"
                            size="xs"
                            variant="outline"
                            onPress={() => setSelectedResourceId(prop.resourceId)}
                            colors={colors}
                            palette={palette}
                          />
                        ) : null}
                      </View>
                      <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{prop.summary}</Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6, marginTop: 2 }}>
                        {prop.options.map((opt, idx) => (
                          <ActionBtn
                            key={opt.id}
                            label={opt.label}
                            size="xs"
                            variant={idx === 0 && opt.action !== "dismiss" ? "primary" : "outline"}
                            disabled={busy}
                            onPress={() => void handleProposalOption(prop.id, opt.id, opt.label)}
                            colors={colors}
                            palette={palette}
                          />
                        ))}
                      </View>
                    </View>
                  );
                })}

                {probeErrorResources.map((res) => (
                  <Pressable
                    key={`probe-err-${res.id}`}
                    accessibilityRole="button"
                    onPress={() => setSelectedResourceId(res.id)}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      backgroundColor: palette.surface,
                      borderWidth: hairline(),
                      borderColor: colors.statusDanger,
                      gap: 4,
                    }}
                  >
                    <Text style={{ fontSize: 13, fontWeight: "700", color: colors.statusDanger }}>
                      {res.identifier || res.id} · {res.name} 探针异常
                    </Text>
                    <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                      {snapshot?.probes[res.id]?.error ?? "无法读取实时水位，已暂停新租约准入"}
                    </Text>
                  </Pressable>
                ))}
              </>
            )}

            {/* Ready / Running Speculative Branches */}
            {(snapshot?.speculativeBranches ?? []).length > 0 ? (
              <View style={{ gap: 8, marginTop: 6 }}>
                <Text style={{ fontSize: 12.5, fontWeight: "700", color: colors.foregroundMuted }}>
                  分支探索状态 ({snapshot?.speculativeBranches.length})
                </Text>
                {(snapshot?.speculativeBranches ?? []).map((br) => (
                  <View
                    key={br.id}
                    style={{
                      padding: 11,
                      borderRadius: 10,
                      backgroundColor: palette.surface,
                      borderWidth: hairline(),
                      borderColor: br.status === "ready" ? colors.accent : palette.border,
                      gap: 5,
                    }}
                  >
                    <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
                      <Text style={{ fontSize: 12.5, fontWeight: "700", color: colors.foreground }}>
                        {goalsById.get(br.issueId)?.identifier ?? br.issueId} · {br.title}
                      </Text>
                      <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.accent }}>
                        [{br.status}] · {br.branchName} · 上限 {br.budgetCap.maxDurationMin}m
                      </Text>
                    </View>
                    {br.evidenceSummary ? (
                      <Text style={{ fontSize: 12, color: colors.foreground }}>{br.evidenceSummary}</Text>
                    ) : null}
                    {br.status === "running" || br.status === "paused" || br.status === "ready" ? (
                      <View style={{ flexDirection: "row", gap: 6, marginTop: 2 }}>
                        <ActionBtn
                          label="采纳分支"
                          size="xs"
                          variant="primary"
                          disabled={busy}
                          onPress={() => void handleBranchDecision(br.id, "adopted")}
                          colors={colors}
                          palette={palette}
                        />
                        <ActionBtn
                          label="丢弃"
                          size="xs"
                          variant="outline"
                          disabled={busy}
                          onPress={() => void handleBranchDecision(br.id, "discarded")}
                          colors={colors}
                          palette={palette}
                        />
                      </View>
                    ) : null}
                  </View>
                ))}
              </View>
            ) : null}
          </View>
        ) : (
          /* TAB 2: RESOURCES LIST (R-1, R-2, ... compact rows) */
          <View
            style={{
              borderRadius: 10,
              backgroundColor: palette.surface,
              borderWidth: hairline(),
              borderColor: palette.border,
              overflow: "hidden",
            }}
          >
            {(snapshot?.resources ?? []).length === 0 ? (
              <View style={{ padding: 20, alignItems: "center", gap: 8 }}>
                <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>尚未注册任何资源</Text>
                <ActionBtn
                  label="通过 Paseo 会话注册资源"
                  size="xs"
                  variant="primary"
                  onPress={() => setShowAgentGuide(true)}
                  colors={colors}
                  palette={palette}
                />
              </View>
            ) : (
              (snapshot?.resources ?? []).map((res, idx) => {
                const probe = snapshot?.probes[res.id];
                const cap = computeResourceCapacityView(res, probe, snapshot?.leases ?? []);
                const usagePct = computeUsagePercent(res, cap, probe);
                const activeCount = (snapshot?.leases ?? []).filter(
                  (l) => l.resourceId === res.id && l.status === "active",
                ).length;
                const qCount = (snapshot?.queueOrder[res.id] ?? []).length;
                const tone = resolvePillTone(res, cap.available, cap.total, qCount, cap.probeHealthy, colors);
                const resetLabel = formatQuotaResetLabel(probe?.resetAt ?? res.resetAt);

                const inUse =
                  activeCount > 0 ||
                  cap.externalUsed > 0 ||
                  (res.kind === "human" && Number(probe?.meta?.openInboxCount ?? "0") > 0);
                const statusBadge = !cap.probeHealthy
                  ? { text: "探针异常", color: colors.statusDanger }
                  : tone.warn
                    ? { text: qCount > 0 ? `排队 ${qCount}` : "预警", color: tone.color }
                    : inUse
                      ? { text: "使用中", color: colors.statusSuccess }
                      : { text: "空闲", color: colors.foregroundMuted };

                return (
                  <Pressable
                    key={res.id}
                    accessibilityRole="button"
                    accessibilityLabel={`打开资源 ${res.identifier || res.id} ${res.name}`}
                    onPress={() => setSelectedResourceId(res.id)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 10,
                      paddingHorizontal: 14,
                      paddingVertical: 11,
                      borderTopWidth: idx === 0 ? 0 : hairline(),
                      borderTopColor: palette.border,
                      backgroundColor: pressed ? palette.hover : "transparent",
                      flexWrap: "wrap",
                    })}
                  >
                    {/* Left: R-N + Name + Kind + Status capsule */}
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1, minWidth: 180 }}>
                      <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: tone.color }} />
                      <Text style={{ fontSize: 12, fontFamily: MONO_FONT, fontWeight: "700", color: colors.foregroundMuted, minWidth: 32 }}>
                        {res.identifier || `R-${idx + 1}`}
                      </Text>
                      <Text numberOfLines={1} style={{ fontSize: 13.5, fontWeight: "600", color: colors.foreground, flexShrink: 1 }}>
                        {res.name}
                      </Text>
                      <View
                        style={{
                          paddingHorizontal: 6,
                          paddingVertical: 1,
                          borderRadius: 4,
                          backgroundColor: palette.subtle,
                          borderWidth: hairline(),
                          borderColor: palette.border,
                        }}
                      >
                        <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>{KIND_LABELS[res.kind]}</Text>
                      </View>
                      <View
                        style={{
                          paddingHorizontal: 7,
                          paddingVertical: 2,
                          borderRadius: 999,
                          backgroundColor: palette.subtle,
                          borderWidth: hairline(),
                          borderColor: statusBadge.color,
                        }}
                      >
                        <Text style={{ fontSize: 10.5, fontWeight: "600", color: statusBadge.color }}>
                          {statusBadge.text}
                        </Text>
                      </View>
                    </View>

                    {/* Right: Usage bar + ratio/quota + optional reset time + chevron */}
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                      {cap.probeHealthy ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                          <View
                            style={{
                              width: 64,
                              height: 6,
                              borderRadius: 99,
                              backgroundColor: palette.subtle,
                              overflow: "hidden",
                            }}
                          >
                            <View style={{ width: `${usagePct}%`, height: "100%", backgroundColor: tone.color }} />
                          </View>
                          <Text style={{ fontSize: 12, fontFamily: MONO_FONT, color: colors.foreground, minWidth: 96, textAlign: "right" }}>
                            {res.kind === "human"
                              ? `待处理 ${probe?.meta?.openInboxCount ?? "0"}`
                              : `${usagePct}% · ${cap.available}/${cap.total}${res.unit}`}
                          </Text>
                        </View>
                      ) : (
                        <Text style={{ fontSize: 11.5, fontFamily: MONO_FONT, color: colors.statusDanger }}>
                          容量未知
                        </Text>
                      )}
                      {resetLabel ? (
                        <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.accent }}>
                          {resetLabel}
                        </Text>
                      ) : null}
                      <Icon name="ChevronRight" size={14} color={palette.textMuted} />
                    </View>
                  </Pressable>
                );
              })
            )}
          </View>
        )}
      </ScrollView>
    </View>
  );
}
