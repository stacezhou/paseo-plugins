import { useMemo, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginAgentPanelProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { boundSessionKey, evaluateGoalRadar, formatDuration, getEffectiveBoundSessions, makeSessionKey } from "../shared/health";
import { computationSummary, isSessionActive } from "../shared/computation";
import { useGoalTracker, useLiveClock } from "./goal-store";
import { ActionBtn, LiveDot, MONO_FONT, PaceBar, StatusRing } from "./primitives";
import { buildPalette, hairline, healthColor, labelStyle, STATUS_META } from "./theme";

export interface AgentGoalPanelExtendedProps extends PluginAgentPanelProps {
  onOpenGoal: (goalId: string) => void;
}

export function AgentGoalPanel({ agentId, host, theme, onOpenGoal }: AgentGoalPanelExtendedProps) {
  const colors = theme.colors;
  const palette = useMemo(() => buildPalette(colors), [colors]);
  const toast = useToast();
  const { snapshot, busy, saveGoal, patchGoal, bindSession, unbindSession } = useGoalTracker();

  const goals = snapshot?.goals ?? [];
  const liveSessions = snapshot?.liveSessions ?? {};
  const serverId = host?.id || snapshot?.selfHostId || "local";
  const hostLabel = host?.label || snapshot?.selfHostLabel || "本机";
  const myKey = makeSessionKey(serverId, agentId);
  const myLive = liveSessions[myKey];
  const nowMs = useLiveClock(isSessionActive(myLive) || goals.some((g) => !g.archivedAt && (
    g.status !== "done" || g.tasks.length > 0 || g.keyResults?.some((result) => !result.completed && result.dueAt)
  )));

  const [search, setSearch] = useState("");
  const [newTitle, setNewTitle] = useState("");

  const radar = useMemo(() => evaluateGoalRadar(goals, liveSessions, nowMs), [goals, liveSessions, nowMs]);

  const boundGoals = useMemo(
    () => goals.filter((g) => !g.archivedAt && getEffectiveBoundSessions(g, liveSessions).some((s) => boundSessionKey(s) === myKey)),
    [goals, liveSessions, myKey],
  );

  const unboundGoals = useMemo(() => {
    const q = search.trim().toLowerCase();
    return goals
      .filter((g) => !g.archivedAt && g.status !== "done" && !getEffectiveBoundSessions(g, liveSessions).some((s) => boundSessionKey(s) === myKey))
      .filter((g) => !q || g.title.toLowerCase().includes(q));
  }, [goals, liveSessions, myKey, search]);

  const createAndBind = async () => {
    const title = newTitle.trim();
    if (!title) return;
    setNewTitle("");
    try {
      const snap = await saveGoal({ title, description: "", status: "in_progress" });
      const created = snap.goals[snap.goals.length - 1];
      if (created) {
        await bindSession({
          goalId: created.id,
          serverId,
          hostLabel,
          agentId,
          workspaceId: myLive?.workspaceId ?? null,
          workspaceName: myLive?.workspaceName ?? null,
          title: myLive?.title || "",
          provider: myLive?.provider || "",
        });
        toast.show(`已创建并绑定「${title}」`, { variant: "success" });
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <View style={{ flex: 1, backgroundColor: palette.canvas }}>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 14, gap: 14 }}>
        <View style={{ gap: 8 }}>
          <Text style={{ fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>
            当前会话推进中的目标 ({boundGoals.length})
          </Text>

          {boundGoals.length === 0 ? (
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
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>本会话尚未关联目标 — 绑定后自动记录推进态与耗时</Text>
            </View>
          ) : (
            boundGoals.map((g) => {
              const info = radar.get(g.id);
              const hc = info ? healthColor(info.level, colors) : colors.foregroundMuted;
              return (
                <View
                  key={g.id}
                  style={{
                    padding: 11,
                    borderRadius: 9,
                    backgroundColor: palette.surface,
                    borderWidth: hairline(),
                    borderColor: palette.borderStrong,
                    gap: 8,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                    <Pressable onPress={() => onOpenGoal(g.id)} style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1, minWidth: 0 }}>
                      <StatusRing status={g.status} level={info?.level ?? "idle"} colors={colors} size={15} />
                      {g.identifier ? (
                        <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>{g.identifier}</Text>
                      ) : null}
                      <Text numberOfLines={1} style={{ fontSize: 13, fontWeight: "600", color: colors.foreground, flex: 1 }}>
                        {g.title}
                      </Text>
                    </Pressable>
                    <ActionBtn
                      label="解绑"
                      size="xs"
                      variant="ghost"
                      disabled={busy}
                      colors={colors}
                      palette={palette}
                      onPress={() => void unbindSession(g.id, agentId, serverId)}
                    />
                  </View>

                  {g.labels?.length ? (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                      {g.labels.map((label) => {
                        const tone = labelStyle(label, colors, palette);
                        return (
                          <View
                            key={label}
                            style={{
                              paddingHorizontal: 6,
                              paddingVertical: 1.5,
                              borderRadius: 999,
                              backgroundColor: tone.bg,
                              borderWidth: hairline(),
                              borderColor: tone.border,
                            }}
                          >
                            <Text style={{ fontSize: 10, fontWeight: "600", color: tone.text }}>#{label}</Text>
                          </View>
                        );
                      })}
                    </View>
                  ) : null}

                  {info ? (
                    <>
                      <PaceBar progress={info.progress} timePct={info.timePct} level={info.level} done={g.status === "done"} colors={colors} palette={palette} />
                      {g.tasks.length > 0 ? <Text style={{ fontSize: 11, color: colors.foregroundMuted }}>{computationSummary(g.tasks)}</Text> : null}
                      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                          <LiveDot color={hc} size={6} />
                          <Text style={{ fontSize: 11, fontWeight: "600", color: hc }}>{info.verdictText}</Text>
                        </View>
                        <Text style={{ fontSize: 11, fontFamily: MONO_FONT, color: colors.foregroundMuted }}>
                          投入 {formatDuration(info.subtreeActiveMs)} · {info.dueLabel}
                        </Text>
                      </View>
                    </>
                  ) : null}

                  <View style={{ flexDirection: "row", gap: 5, flexWrap: "wrap" }}>
                    {g.status !== "in_review" && g.status !== "done" ? (
                      <ActionBtn
                        label="送人审"
                        size="xs"
                        disabled={busy}
                        colors={colors}
                        palette={palette}
                        onPress={() => void patchGoal({ id: g.id, status: "in_review" })}
                      />
                    ) : null}
                    {g.status !== "done" ? (
                      <ActionBtn
                        label="标记完成"
                        size="xs"
                        variant="primary"
                        disabled={busy}
                        colors={colors}
                        palette={palette}
                        onPress={() => void patchGoal({ id: g.id, status: "done" })}
                      />
                    ) : null}
                    <ActionBtn label="打开详情 →" size="xs" colors={colors} palette={palette} onPress={() => onOpenGoal(g.id)} />
                  </View>
                </View>
              );
            })
          )}
        </View>

        {/* Quick Create & Bind */}
        <View style={{ gap: 7 }}>
          <Text style={{ fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>新建并绑定到本会话</Text>
          <View style={{ flexDirection: "row", gap: 6 }}>
            <TextInput
              value={newTitle}
              onChangeText={setNewTitle}
              onSubmitEditing={() => void createAndBind()}
              placeholder="输入新目标标题，回车创建并绑定…"
              placeholderTextColor={colors.foregroundMuted}
              style={{
                flex: 1,
                fontSize: 12,
                color: colors.foreground,
                backgroundColor: palette.surface,
                borderWidth: hairline(),
                borderColor: palette.borderStrong,
                borderRadius: 7,
                paddingVertical: 6,
                paddingHorizontal: 9,
              }}
            />
            <ActionBtn label="创建" size="sm" variant="primary" disabled={busy || !newTitle.trim()} colors={colors} palette={palette} onPress={() => void createAndBind()} />
          </View>
        </View>

        {/* Bind Existing Goal */}
        <View style={{ gap: 7 }}>
          <Text style={{ fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>绑定已有目标</Text>
          <TextInput
            value={search}
            onChangeText={setSearch}
            placeholder="搜索已有目标…"
            placeholderTextColor={colors.foregroundMuted}
            style={{
              fontSize: 12,
              color: colors.foreground,
              backgroundColor: palette.surface,
              borderWidth: hairline(),
              borderColor: palette.borderStrong,
              borderRadius: 7,
              paddingVertical: 6,
              paddingHorizontal: 9,
            }}
          />
          {unboundGoals.slice(0, 10).map((g) => (
            <Pressable
              key={g.id}
              onPress={() =>
                void bindSession({
                  goalId: g.id,
                  serverId,
                  hostLabel,
                  agentId,
                  workspaceId: myLive?.workspaceId ?? null,
                  workspaceName: myLive?.workspaceName ?? null,
                  title: myLive?.title || "",
                  provider: myLive?.provider || "",
                })
              }
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                paddingVertical: 7,
                paddingHorizontal: 9,
                borderRadius: 7,
                backgroundColor: palette.surface,
                borderWidth: hairline(),
                borderColor: palette.border,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1, minWidth: 0 }}>
                <Icon name="Target" size={12} color={colors.foregroundMuted} />
                <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foreground, flex: 1 }}>
                  {g.title}
                </Text>
                <Text style={{ fontSize: 10.5, color: colors.foregroundMuted }}>{STATUS_META[g.status].short}</Text>
              </View>
              <Text style={{ fontSize: 11.5, fontWeight: "600", color: colors.accent }}>绑定</Text>
            </Pressable>
          ))}
        </View>
      </ScrollView>
    </View>
  );
}
