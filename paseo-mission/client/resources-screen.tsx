import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import {
  decideOperation,
  handleDriverAction,
  openStudioSession,
  releaseOperation,
  removeResource,
  saveResource,
  type AccessMode,
  type ApprovalPolicy,
  type Lifetime,
  type Resource,
  type ResourceInput,
  type ResourceItemInput,
  type WriteApproval,
} from "../shared/contracts";
import { useMissionControl } from "./mission-store";
import { ActionButton, Choice, Field, Pill, SegmentedControl, ViewModeToggle, type ViewMode } from "./primitives";
import { buildPalette, driverIcon, formatRelativeTime, hairline, itemAvailability, type Colors, type MissionPalette } from "./theme";

let rememberedResourceView: ViewMode = "cards";

interface DraftItem {
  id?: string;
  name: string;
  envText: string;
  config?: Record<string, unknown>;
}

function parseEnvText(text: string): Record<string, string> | undefined {
  const env: Record<string, string> = Object.create(null);
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    const key = trimmed.slice(0, eq).trim();
    if (eq < 1 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      throw new Error("环境变量需为每行 KEY=value 格式。");
    }
    env[key] = trimmed.slice(eq + 1);
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

export function ResourcesScreen({
  theme,
  layout,
  navigation,
  onOpenGoal,
}: PluginScreenProps & { onOpenGoal(goalId: string): void }) {
  const colors = theme.colors;
  const palette = useMemo(() => buildPalette(colors), [colors]);
  const toast = useToast();
  const { snapshot, busy, error, refresh, mutate, clearError } = useMissionControl();

  const openStudioRpc = useRpc(openStudioSession);
  const saveResRpc = useRpc(saveResource);
  const removeResRpc = useRpc(removeResource);
  const decideOpRpc = useRpc(decideOperation);
  const releaseOpRpc = useRpc(releaseOperation);
  const driverActRpc = useRpc(handleDriverAction);

  const [width, setWidth] = useState(0);
  const [viewMode, setViewModeState] = useState<ViewMode>(rememberedResourceView);
  const [editing, setEditing] = useState<Resource | null>(null);
  const [creating, setCreating] = useState(false);

  const setViewMode = (next: ViewMode) => {
    rememberedResourceView = next;
    setViewModeState(next);
  };

  const goals = snapshot?.goals ?? [];
  const resources = snapshot?.resources ?? [];
  const operations = snapshot?.operations ?? [];
  const drivers = snapshot?.drivers ?? [];
  const driverMap = useMemo(() => new Map(drivers.map((d) => [d.type, d])), [drivers]);
  const compact = layout.compact || (width > 0 && width < 760);

  const gridPadding = compact ? 12 : 16;
  const gridGap = 12;
  const availWidth = Math.max(0, Math.min(width, 1280) - gridPadding * 2);
  const gridCols = availWidth >= 960 ? 3 : availWidth >= 560 ? 2 : 1;
  const cardWidth = gridCols > 1 ? Math.floor((availWidth - gridGap * (gridCols - 1)) / gridCols) : undefined;

  const openOwner = (ownerId: string) => {
    if (goals.some((g) => g.id === ownerId)) onOpenGoal(ownerId);
  };

  async function handleStartCreateResource() {
    if (creating) return;
    setCreating(true);
    clearError();
    try {
      const { agentId } = await openStudioRpc({ kind: "resource" });
      if (navigation) {
        navigation.openAgent({ agentId });
      } else {
        toast.show("已开启资源配置会话", { variant: "success" });
      }
    } catch (cause) {
      toast.error(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setCreating(false);
    }
  }

  const renderResourceItem = (res: Resource, grid: boolean) => {
    const driver = driverMap.get(res.driverType);
    const activeAcq = operations.filter((o) => o.resourceId === res.id && o.kind === "acquire" && o.status === "active");
    const pendingAcq = operations.filter((o) => o.resourceId === res.id && o.kind === "acquire" && o.status === "pending");
    const pendingWrites = operations.filter((o) => o.resourceId === res.id && o.kind === "write" && o.status === "pending");
    const subtitle =
      res.driverType === "git-branch" && typeof res.config.repoPath === "string"
        ? res.config.repoPath
        : res.driverType === "agent-session"
          ? `续跑 ${String(res.config.maxNudges ?? 3)}次 · 超时 ${String(res.config.stallTimeoutMinutes ?? 30)}分`
          : res.description || null;

    return (
      <View
        key={res.id}
        style={{
          ...(grid ? (cardWidth ? { width: cardWidth } : { width: "100%" }) : {}),
          padding: 13,
          borderRadius: 10,
          borderWidth: hairline(),
          borderColor: pendingAcq.length + pendingWrites.length > 0 ? palette.warningBorder : palette.laneBorder,
          backgroundColor: palette.card,
          gap: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: 8 }}>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <Icon name={driverIcon(res.driverType)} size={14} color={colors.accent} />
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 14.5, fontWeight: "700", flexShrink: 1 }}>{res.name}</Text>
              <Pill colors={colors} palette={palette} label={driver?.label ?? res.driverType} />
              {res.policy.defaultAcquire ? <Pill colors={colors} palette={palette} label="默认" /> : null}
            </View>
            {subtitle ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>{subtitle}</Text> : null}
          </View>
          <View style={{ flexDirection: "row", gap: 2 }}>
            <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Pencil" accessibilityLabel="编辑" disabled={busy} onPress={() => { clearError(); setEditing(res); }} />
            <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Trash2" accessibilityLabel="删除" disabled={busy} onPress={() => void mutate(() => removeResRpc({ id: res.id }), "已删除")} />
          </View>
        </View>

        {res.items.length > 0 ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            {res.items.map((item) => {
              const avail = itemAvailability(res.id, item.id, operations);
              const label = avail.exclusiveCount > 0
                ? `${item.name} · 独占`
                : avail.sharedCount > 0
                  ? `${item.name} · ${avail.sharedCount}`
                  : item.name;
              return (
                <Pill
                  key={item.id}
                  colors={colors}
                  palette={palette}
                  dotColor={avail.exclusiveCount > 0 ? colors.statusDanger : avail.sharedCount > 0 ? colors.accent : colors.statusSuccess}
                  label={label}
                />
              );
            })}
          </View>
        ) : null}

        {pendingWrites.map((op) => {
          const item = res.items.find((i) => i.id === op.itemId);
          return (
            <View key={op.id} style={{ gap: 6, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: hairline(), borderColor: palette.successBorder, backgroundColor: palette.successSoft }}>
              <Pressable onPress={() => openOwner(op.ownerId)}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                  写入：{op.ownerLabel || op.ownerId} → {item?.name ?? res.name}
                </Text>
                {op.reason ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>{op.reason}</Text> : null}
              </Pressable>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                <ActionButton colors={colors} palette={palette} size="xs" variant="primary" disabled={busy} onPress={() => void mutate(() => decideOpRpc({ opId: op.id, decision: "approve" }), "已批准")}>
                  {res.driverType === "git-branch" ? "Squash" : "批准"}
                </ActionButton>
                {res.driverType === "git-branch" ? (
                  <ActionButton colors={colors} palette={palette} size="xs" variant="success" disabled={busy} onPress={() => void mutate(() => decideOpRpc({ opId: op.id, decision: "approve", payloadPatch: { mode: "merge" } }), "已批准")}>
                    Merge
                  </ActionButton>
                ) : null}
                <ActionButton colors={colors} palette={palette} size="xs" variant="danger" disabled={busy} onPress={() => void mutate(() => decideOpRpc({ opId: op.id, decision: "reject", note: "人工拒绝" }), "已拒绝")}>
                  拒绝
                </ActionButton>
              </View>
            </View>
          );
        })}

        {pendingAcq.map((op) => {
          const mode = op.mode ?? res.policy.defaultMode;
          const target = op.itemId ? res.items.find((i) => i.id === op.itemId)?.name ?? op.itemId : "任意";
          const choices = op.itemId ? res.items.filter((i) => i.id === op.itemId) : res.items;
          return (
            <View key={op.id} style={{ gap: 6, paddingHorizontal: 10, paddingVertical: 8, borderRadius: 8, borderWidth: hairline(), borderColor: palette.warningBorder, backgroundColor: palette.warningSoft }}>
              <Pressable onPress={() => openOwner(op.ownerId)}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                  申请：{op.ownerLabel || op.ownerId} → {target} ({mode === "shared" ? "共享" : "独占"})
                </Text>
                {op.reason ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11.5 }}>{op.reason}</Text> : null}
              </Pressable>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                {choices.slice(0, 4).map((item) => (
                  <ActionButton key={item.id} colors={colors} palette={palette} size="xs" variant="primary" disabled={busy} onPress={() => void mutate(() => decideOpRpc({ opId: op.id, decision: "approve", itemId: item.id }), "已批准")}>
                    {choices.length === 1 ? "批准" : item.name}
                  </ActionButton>
                ))}
                <ActionButton colors={colors} palette={palette} size="xs" variant="danger" disabled={busy} onPress={() => void mutate(() => decideOpRpc({ opId: op.id, decision: "reject", note: "人工拒绝" }), "已拒绝")}>
                  拒绝
                </ActionButton>
              </View>
            </View>
          );
        })}

        {activeAcq.map((op) => {
          const item = res.items.find((i) => i.id === op.itemId);
          const agentId = typeof op.grantState?.agentId === "string" ? op.grantState.agentId : null;
          const branch = typeof op.grantState?.branch === "string" ? op.grantState.branch : null;
          const nudgeCount = typeof op.grantState?.nudgeCount === "number" ? op.grantState.nudgeCount : 0;
          return (
            <View key={op.id} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 6, paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, borderWidth: hairline(), borderColor: palette.laneBorder, backgroundColor: palette.lane }}>
              <Pressable onPress={() => openOwner(op.ownerId)} style={{ flex: 1, minWidth: 120 }}>
                <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>
                  {item?.name ?? op.itemId} → {op.ownerLabel || op.ownerId}
                </Text>
                <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>
                  {branch ? `${branch} · ` : ""}
                  {res.driverType === "agent-session" ? `提醒 ${nudgeCount}/${String(res.config.maxNudges ?? 3)} · ` : ""}
                  {formatRelativeTime(op.decidedAt ?? op.createdAt)}
                </Text>
              </Pressable>
              <View style={{ flexDirection: "row", gap: 4 }}>
                {agentId && navigation ? (
                  <ActionButton colors={colors} palette={palette} size="xs" icon="Bot" onPress={() => navigation.openAgent({ agentId })}>会话</ActionButton>
                ) : null}
                {res.driverType === "agent-session" && agentId ? (
                  <>
                    <ActionButton colors={colors} palette={palette} size="xs" variant="primary" disabled={busy} onPress={() => void mutate(() => driverActRpc({ opId: op.id, action: "nudge" }), "已提醒")}>提醒</ActionButton>
                    {nudgeCount > 0 ? (
                      <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" disabled={busy} onPress={() => void mutate(() => driverActRpc({ opId: op.id, action: "reset_nudge" }), "已重置")}>重置</ActionButton>
                    ) : null}
                  </>
                ) : null}
                <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" disabled={busy} onPress={() => void mutate(() => releaseOpRpc({ opId: op.id }), "已归还")}>归还</ActionButton>
              </View>
            </View>
          );
        })}
      </View>
    );
  };

  return (
    <View onLayout={(e) => setWidth(e.nativeEvent.layout.width)} style={{ flex: 1, backgroundColor: palette.page }}>
      {/* Top Bar */}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: compact ? 12 : 16, paddingVertical: 8, borderBottomWidth: hairline(), borderBottomColor: palette.laneBorder }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
          <Icon name="BookMarked" size={15} color={colors.accent} />
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "700" }}>资源</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{resources.length}</Text>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <ViewModeToggle value={viewMode} onChange={setViewMode} colors={colors} palette={palette} />
          <ActionButton colors={colors} palette={palette} size="sm" variant="primary" icon="Sparkles" disabled={busy || creating} onPress={() => void handleStartCreateResource()}>
            {compact ? undefined : creating ? "开启中…" : "挂载"}
          </ActionButton>
        </View>
      </View>

      {error ? (
        <View accessibilityRole="alert" style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10, paddingHorizontal: 16, paddingVertical: 7, backgroundColor: palette.dangerSoft, borderBottomWidth: hairline(), borderBottomColor: palette.dangerBorder }}>
          <Text numberOfLines={2} style={{ color: colors.statusDanger, fontSize: 12.5, flex: 1 }}>{error}</Text>
          <ActionButton colors={colors} palette={palette} size="xs" icon="RefreshCw" onPress={() => void refresh()}>刷新</ActionButton>
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ padding: gridPadding, maxWidth: viewMode === "cards" ? 1280 : 1040, width: "100%", alignSelf: "center", paddingBottom: 40 }}
        keyboardShouldPersistTaps="handled"
      >
        {resources.length === 0 ? (
          <View style={{ alignItems: "center", justifyContent: "center", paddingVertical: 64, gap: 12 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 13.5 }}>暂无资源</Text>
            <ActionButton colors={colors} palette={palette} variant="primary" icon="Sparkles" disabled={busy || creating} onPress={() => void handleStartCreateResource()}>
              {creating ? "开启中…" : "挂载资源"}
            </ActionButton>
          </View>
        ) : viewMode === "cards" ? (
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: gridGap, alignItems: "flex-start" }}>
            {resources.map((res) => renderResourceItem(res, true))}
          </View>
        ) : (
          <View style={{ gap: 10 }}>
            {resources.map((res) => renderResourceItem(res, false))}
          </View>
        )}
      </ScrollView>

      <ResourceEditModal
        editing={editing}
        colors={colors}
        palette={palette}
        busy={busy}
        submitError={editing ? error : null}
        onClose={() => setEditing(null)}
        onSave={(input) => void mutate(() => saveResRpc(input), "已保存", () => setEditing(null))}
      />
    </View>
  );
}

function ResourceEditModal({
  editing,
  colors,
  palette,
  busy,
  submitError,
  onClose,
  onSave,
}: {
  editing: Resource | null;
  colors: Colors;
  palette: MissionPalette;
  busy: boolean;
  submitError?: string | null;
  onClose(): void;
  onSave(input: ResourceInput): void;
}) {
  const open = editing !== null;
  const [name, setName] = useState("");
  const [repoPath, setRepoPath] = useState("");
  const [provider, setProvider] = useState("codex");
  const [maxNudges, setMaxNudges] = useState("3");
  const [stallMinutes, setStallMinutes] = useState("30");
  const [defaultMode, setDefaultMode] = useState<AccessMode>("exclusive");
  const [defaultLifetime, setDefaultLifetime] = useState<Lifetime>("transient");
  const [defaultAcquire, setDefaultAcquire] = useState(false);
  const [sharedApproval, setSharedApproval] = useState<ApprovalPolicy>("auto");
  const [exclusiveApproval, setExclusiveApproval] = useState<ApprovalPolicy>("auto");
  const [writeApproval, setWriteApproval] = useState<WriteApproval>("disabled");
  const [items, setItems] = useState<DraftItem[]>([]);
  const [showPolicy, setShowPolicy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const initIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!editing) {
      initIdRef.current = null;
      return;
    }
    if (initIdRef.current === editing.id) return;
    initIdRef.current = editing.id;
    setError(null);
    setName(editing.name);
    setRepoPath(typeof editing.config.repoPath === "string" ? editing.config.repoPath : "");
    setProvider(typeof editing.config.provider === "string" ? editing.config.provider : "codex");
    setMaxNudges(String(editing.config.maxNudges ?? 3));
    setStallMinutes(String(editing.config.stallTimeoutMinutes ?? 30));
    setDefaultMode(editing.policy.defaultMode);
    setDefaultLifetime(editing.policy.defaultLifetime);
    setDefaultAcquire(editing.policy.defaultAcquire);
    setSharedApproval(editing.policy.approval.shared);
    setExclusiveApproval(editing.policy.approval.exclusive);
    setWriteApproval(editing.policy.approval.write);
    setItems(
      editing.items.map((i) => ({
        id: i.id,
        name: i.name,
        envText: Object.entries(i.env ?? {}).map(([k, v]) => `${k}=${v}`).join("\n"),
        config: i.config,
      })),
    );
    setShowPolicy(false);
  }, [editing]);

  function handleSave() {
    if (!editing) return;
    setError(null);
    try {
      if (!name.trim()) throw new Error("请填写资源名称。");
      const driverType = editing.driverType;
      const config: Record<string, unknown> = { ...editing.config };
      if (driverType === "git-branch") {
        if (!repoPath.trim()) throw new Error("请填写 Git 仓库绝对路径。");
        config.repoPath = repoPath.trim();
      } else if (driverType === "agent-session") {
        config.provider = provider.trim() || "codex";
        config.maxNudges = Math.max(0, Math.min(10, Number.parseInt(maxNudges, 10) || 0));
        config.stallTimeoutMinutes = Math.max(5, Math.min(240, Number.parseInt(stallMinutes, 10) || 30));
      }

      const cleaned: ResourceItemInput[] = items
        .filter((i) => i.name.trim().length > 0)
        .map((i) => {
          const env = parseEnvText(i.envText);
          const itemConfig = { ...(i.config ?? {}) };
          if (driverType === "git-branch") itemConfig.targetBranch = i.name.trim();
          if (driverType === "agent-session" && !itemConfig.provider) itemConfig.provider = config.provider;
          return {
            ...(i.id ? { id: i.id } : {}),
            name: i.name.trim(),
            description: "",
            ...(Object.keys(itemConfig).length > 0 ? { config: itemConfig } : {}),
            ...(env ? { env } : {}),
          };
        });

      onSave({
        id: editing.id,
        driverType,
        name: name.trim(),
        description: editing.description,
        config,
        policy: {
          allowedModes: ["shared", "exclusive"],
          defaultMode,
          defaultLifetime,
          defaultAcquire,
          approval: { shared: sharedApproval, exclusive: exclusiveApproval, write: writeApproval },
        },
        items: cleaned,
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  }

  const driverType = editing?.driverType ?? "generic";

  return (
    <Modal title={editing ? `编辑 · ${editing.name}` : "编辑资源"} open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <Field colors={colors} disabled={busy} label="名称" value={name} onChangeText={setName} placeholder="资源名称" />

          {driverType === "git-branch" ? (
            <Field colors={colors} disabled={busy} label="仓库路径" value={repoPath} onChangeText={setRepoPath} placeholder="/path/to/repo" />
          ) : null}

          {driverType === "agent-session" ? (
            <View style={{ gap: 10 }}>
              <Field colors={colors} disabled={busy} label="Provider" value={provider} onChangeText={setProvider} placeholder="codex" />
              <View style={{ flexDirection: "row", gap: 10 }}>
                <View style={{ flex: 1 }}>
                  <Field colors={colors} disabled={busy} label="自动续跑上限" value={maxNudges} onChangeText={setMaxNudges} placeholder="3" />
                </View>
                <View style={{ flex: 1 }}>
                  <Field colors={colors} disabled={busy} label="超时（分钟）" value={stallMinutes} onChangeText={setStallMinutes} placeholder="30" />
                </View>
              </View>
            </View>
          ) : null}

          <View style={{ gap: 7 }}>
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
              <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>
                {driverType === "git-branch" ? "目标分支" : "条目"} ({items.length})
              </Text>
              <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Plus" disabled={busy} onPress={() => setItems((cur) => [...cur, { name: "", envText: "" }])}>
                添加
              </ActionButton>
            </View>
            {items.map((item, idx) => (
              <View key={item.id ?? `draft-${idx}`} style={{ gap: 5 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                  <TextInput
                    accessibilityLabel={`条目 ${idx + 1}`}
                    value={item.name}
                    editable={!busy}
                    onChangeText={(v) => setItems((cur) => cur.map((x, i) => (i === idx ? { ...x, name: v } : x)))}
                    placeholder={driverType === "git-branch" ? "main" : "条目名称"}
                    placeholderTextColor={colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{ flex: 1, color: colors.foreground, backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 7, paddingHorizontal: 10, paddingVertical: 6, fontSize: 13 }}
                  />
                  <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="Trash2" accessibilityLabel="移除" onPress={() => setItems((cur) => cur.filter((_, i) => i !== idx))} />
                </View>
                {driverType === "generic" ? (
                  <TextInput
                    accessibilityLabel="环境变量"
                    value={item.envText}
                    editable={!busy}
                    multiline
                    onChangeText={(v) => setItems((cur) => cur.map((x, i) => (i === idx ? { ...x, envText: v } : x)))}
                    placeholder="环境变量 KEY=value（可选）"
                    placeholderTextColor={colors.foregroundMuted}
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{ color: colors.foreground, backgroundColor: colors.surface1, borderColor: colors.border, borderWidth: 1, borderRadius: 7, paddingHorizontal: 10, paddingVertical: 5, fontSize: 12, minHeight: 32 }}
                  />
                ) : null}
              </View>
            ))}
          </View>

          <View style={{ gap: 8 }}>
            <Pressable onPress={() => setShowPolicy((v) => !v)} style={{ flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start" }}>
              <Icon name={showPolicy ? "ChevronDown" : "ChevronRight"} size={13} color={colors.foregroundMuted} />
              <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, fontWeight: "500" }}>高级策略</Text>
            </Pressable>

            {showPolicy ? (
              <View style={{ gap: 9 }}>
                <View style={{ flexDirection: "row", gap: 8 }}>
                  <View style={{ flex: 1 }}>
                    <SegmentedControl<AccessMode> colors={colors} palette={palette} disabled={busy} value={defaultMode} onChange={setDefaultMode} options={[{ value: "shared", label: "共享" }, { value: "exclusive", label: "独占" }]} />
                  </View>
                  <View style={{ flex: 1 }}>
                    <SegmentedControl<Lifetime> colors={colors} palette={palette} disabled={busy} value={defaultLifetime} onChange={setDefaultLifetime} options={[{ value: "transient", label: "瞬态" }, { value: "persistent", label: "持久" }]} />
                  </View>
                </View>
                <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                  <Pill colors={colors} palette={palette} label={`共享:${sharedApproval}`} onPress={() => setSharedApproval((v) => (v === "auto" ? "manual" : "auto"))} />
                  <Pill colors={colors} palette={palette} label={`独占:${exclusiveApproval}`} onPress={() => setExclusiveApproval((v) => (v === "auto" ? "manual" : "auto"))} />
                  <Pill colors={colors} palette={palette} label={`写入:${writeApproval}`} onPress={() => setWriteApproval((v) => (v === "disabled" ? "manual" : v === "manual" ? "auto" : "disabled"))} />
                </View>
                <Choice colors={colors} palette={palette} disabled={busy} selected={defaultAcquire} label="目标启动前默认申请" onPress={() => setDefaultAcquire((v) => !v)} />
              </View>
            ) : null}
          </View>

          {error ?? submitError ? <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: 12.5 }}>{error ?? submitError}</Text> : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
            <ActionButton colors={colors} palette={palette} variant="ghost" disabled={busy} onPress={onClose}>取消</ActionButton>
            <ActionButton colors={colors} palette={palette} variant="primary" disabled={busy} onPress={handleSave}>
              {busy ? "保存中…" : "保存"}
            </ActionButton>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
