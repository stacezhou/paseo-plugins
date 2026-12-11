import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import type { Goal, GoalPatch, KeyResult, KeyResultInput } from "../shared/contracts";
import { deadlineTimezoneLabel, formatDeadlineAt, formatDeadlineInput, parseDeadlineInput } from "../shared/deadline";
import { formatDueShort } from "../shared/health";
import { ActionBtn, MONO_FONT, SectionHeader } from "./primitives";
import { hairline, type Colors, type GoalPalette } from "./theme";

interface KeyResultsProps {
  goal: Goal;
  busy: boolean;
  nowMs: number;
  colors: Colors;
  palette: GoalPalette;
  onPatchGoal: (patch: GoalPatch) => Promise<unknown>;
}

interface Draft {
  id?: string;
  title: string;
  kind: KeyResult["kind"];
  currentValue: string;
  targetValue: string;
  comparison: KeyResult["comparison"];
  unit: string;
  completed: boolean;
  dueAt: string;
}

function createDraft(result?: KeyResult): Draft {
  return {
    id: result?.id,
    title: result?.title ?? "",
    kind: result?.kind ?? "metric",
    currentValue: String(result?.currentValue ?? 0),
    targetValue: String(result?.targetValue ?? 1),
    comparison: result?.comparison ?? "gte",
    unit: result?.unit ?? "",
    completed: result?.completed ?? false,
    dueAt: formatDeadlineInput(result?.dueAt),
  };
}

function toInput({ completedAt: _completedAt, ...result }: KeyResult): KeyResultInput {
  return result;
}

// Keying the panel prevents drafts or pending confirmations leaking between goals.
export function KeyResults(props: KeyResultsProps) {
  return <KeyResultsPanel key={props.goal.id} {...props} />;
}

function KeyResultsPanel({ goal, busy, nowMs, colors, palette, onPatchGoal }: KeyResultsProps) {
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const results = goal.keyResults ?? [];
  const disabled = busy || saving || Boolean(goal.archivedAt);
  const completedCount = results.filter((result) => result.completed).length;
  const inputStyle = {
    color: colors.foreground,
    fontSize: 12,
    backgroundColor: palette.canvas,
    borderWidth: hairline(),
    borderColor: palette.borderStrong,
    borderRadius: 6,
    paddingHorizontal: 8,
    paddingVertical: 6,
    minWidth: 0,
  };
  const labelStyle = { color: colors.foregroundMuted, fontSize: 11.5 };

  const saveResults = async (keyResults: KeyResultInput[]): Promise<boolean> => {
    if (disabled) return false;
    setSaving(true);
    try {
      return (await onPatchGoal({ id: goal.id, keyResults })) !== false;
    } catch (error) {
      toast.error(`保存 KR 失败：${error instanceof Error ? error.message : String(error)}`);
      return false;
    } finally {
      setSaving(false);
    }
  };

  const submit = async () => {
    if (!draft || disabled) return;
    try {
      const title = draft.title.trim();
      if (!title) throw new Error("请输入关键结果及其达成标准。");
      const existingResult = results.find((result) => result.id === draft.id);
      if (draft.id && !existingResult) {
        throw new Error("该 KR 已被删除，请取消后重新添加。");
      }
      const currentValue = Number(draft.currentValue);
      const targetValue = Number(draft.targetValue);
      if (draft.kind === "metric" && (!draft.currentValue.trim() || !draft.targetValue.trim() || !Number.isFinite(currentValue) || !Number.isFinite(targetValue))) {
        throw new Error("当前值和目标值必须是有效数字。");
      }
      const result: KeyResultInput = {
        ...(draft.id ? { id: draft.id } : {}),
        title,
        kind: draft.kind,
        ...(draft.kind === "metric" ? { currentValue, targetValue, comparison: draft.comparison, unit: draft.unit.trim() } : { completed: draft.completed }),
        dueAt: existingResult && draft.dueAt === formatDeadlineInput(existingResult.dueAt)
          ? existingResult.dueAt
          : parseDeadlineInput(draft.dueAt),
      };
      const next = draft.id
        ? results.map((existing) => existing.id === draft.id ? result : toInput(existing))
        : [...results.map(toInput), result];
      if (await saveResults(next)) setDraft(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <View style={{ gap: 8 }}>
      <SectionHeader
        title={`关键结果 KR · ${completedCount}/${results.length} 已达成`}
        colors={colors}
        trailing={<ActionBtn label="添加 KR" icon="Plus" size="xs" disabled={disabled || Boolean(draft) || results.length >= 100} colors={colors} palette={palette} onPress={() => { setDeleteId(null); setDraft(createDraft()); }} />}
      />
      <Text style={{ ...labelStyle, lineHeight: 17 }}>衡量结果，与子任务执行进度独立；指标达标自动勾选，成果验收后勾选。</Text>
      {results.some((result) => result.dueAt) ? <Text style={labelStyle}>截止时间均按 {deadlineTimezoneLabel()} 显示</Text> : null}
      {results.length === 0 && !draft ? <Text style={{ ...labelStyle, paddingVertical: 6 }}>暂无 KR，添加可验证的指标或成果。</Text> : null}
      {results.map((result) => {
        const due = formatDueShort(result.dueAt, result.completed ? "done" : "todo", nowMs);
        const metric = result.kind === "metric";
        return (
          <View key={result.id} style={{ padding: 10, gap: 7, borderRadius: 8, borderWidth: hairline(), borderColor: palette.border, backgroundColor: palette.canvas }}>
            <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel={`${result.title}，${metric ? "指标达标后自动勾选" : "验收完成"}`}
                accessibilityState={{ checked: result.completed, disabled: disabled || metric }}
                disabled={disabled || metric}
                hitSlop={5}
                onPress={() => void saveResults(results.map((existing) => existing.id === result.id ? { ...toInput(existing), completed: !existing.completed } : toInput(existing)))}
                style={{ width: 18, height: 18, marginTop: 1, alignItems: "center", justifyContent: "center", borderRadius: 4, borderWidth: 1.3, borderColor: result.completed ? colors.statusSuccess : colors.foregroundMuted, backgroundColor: result.completed ? colors.statusSuccess : "transparent", opacity: disabled ? 0.5 : 1 }}
              >
                {result.completed ? <Icon name="Check" size={13} color={colors.accentForeground} /> : null}
              </Pressable>
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <Text style={{ fontSize: 12.5, lineHeight: 18, fontWeight: "600", color: colors.foreground }}>{result.title}</Text>
                <Text style={{ ...labelStyle, color: result.completed ? colors.statusSuccess : colors.foregroundMuted }}>
                  {metric ? `${result.currentValue}${result.unit} / 目标 ${result.comparison === "gte" ? "≥" : "≤"} ${result.targetValue}${result.unit} · ${result.completed ? "已达标" : "未达标"}` : result.completed ? "成果已验收" : "成果待验收"}
                </Text>
                {result.dueAt ? (
                  <Text style={{ ...labelStyle, color: due.overdue ? colors.statusDanger : due.dueSoon ? colors.statusWarning : colors.foregroundMuted }}>
                    截止 {formatDeadlineAt(result.dueAt)}{!result.completed ? ` · ${due.label}` : ""}
                  </Text>
                ) : null}
              </View>
            </View>
            <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 5 }}>
              <ActionBtn label="编辑" size="xs" disabled={disabled || Boolean(draft)} colors={colors} palette={palette} onPress={() => { setDeleteId(null); setDraft(createDraft(result)); }} />
              <ActionBtn label="删除" size="xs" variant="dangerGhost" disabled={disabled || Boolean(draft)} colors={colors} palette={palette} onPress={() => setDeleteId(result.id)} />
            </View>
            {deleteId === result.id ? (
              <View style={{ padding: 8, gap: 7, borderRadius: 6, backgroundColor: palette.dangerSoft }}>
                <Text style={{ ...labelStyle, color: colors.statusDanger }}>确认删除这个 KR？</Text>
                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 5 }}>
                  <ActionBtn label="取消" size="xs" disabled={saving} colors={colors} palette={palette} onPress={() => setDeleteId(null)} />
                  <ActionBtn label="确认删除" size="xs" variant="danger" disabled={disabled} colors={colors} palette={palette} onPress={() => { void saveResults(results.filter((existing) => existing.id !== result.id).map(toInput)).then((saved) => { if (saved) setDeleteId(null); }); }} />
                </View>
              </View>
            ) : null}
          </View>
        );
      })}
      {draft ? (
        <View style={{ padding: 10, gap: 9, borderRadius: 8, borderWidth: hairline(), borderColor: palette.borderStrong, backgroundColor: palette.elevated }}>
          <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{draft.id ? "编辑关键结果" : "添加关键结果"}</Text>
          <View style={{ gap: 5 }}>
            <Text style={labelStyle}>结果及达成标准</Text>
            <TextInput accessibilityLabel="KR 结果及达成标准" value={draft.title} onChangeText={(title) => setDraft({ ...draft, title })} editable={!disabled} maxLength={200} placeholder="例如：核心接口 P95 延迟降至 200ms" placeholderTextColor={colors.foregroundMuted} style={inputStyle} />
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
            <ActionBtn label="指标型 · 自动达标" size="xs" variant={draft.kind === "metric" ? "primary" : "default"} disabled={disabled} colors={colors} palette={palette} onPress={() => setDraft({ ...draft, kind: "metric" })} />
            <ActionBtn label="成果型 · 验收确认" size="xs" variant={draft.kind === "boolean" ? "primary" : "default"} disabled={disabled} colors={colors} palette={palette} onPress={() => setDraft({ ...draft, kind: "boolean", completed: draft.kind === "boolean" ? draft.completed : false })} />
          </View>
          {draft.kind === "metric" ? (
            <>
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 7 }}>
                <View style={{ flexGrow: 1, flexBasis: 100, gap: 5 }}>
                  <Text style={labelStyle}>当前值</Text>
                  <TextInput accessibilityLabel="KR 当前值" value={draft.currentValue} onChangeText={(currentValue) => setDraft({ ...draft, currentValue })} editable={!disabled} placeholder="0" placeholderTextColor={colors.foregroundMuted} style={{ ...inputStyle, fontFamily: MONO_FONT }} />
                </View>
                <View style={{ flexGrow: 1, flexBasis: 100, gap: 5 }}>
                  <Text style={labelStyle}>目标值</Text>
                  <TextInput accessibilityLabel="KR 目标值" value={draft.targetValue} onChangeText={(targetValue) => setDraft({ ...draft, targetValue })} editable={!disabled} placeholder="200" placeholderTextColor={colors.foregroundMuted} style={{ ...inputStyle, fontFamily: MONO_FONT }} />
                </View>
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 5 }}>
                <Text style={labelStyle}>达标条件</Text>
                <ActionBtn label="≥ 目标值" size="xs" variant={draft.comparison === "gte" ? "primary" : "default"} disabled={disabled} colors={colors} palette={palette} onPress={() => setDraft({ ...draft, comparison: "gte" })} />
                <ActionBtn label="≤ 目标值" size="xs" variant={draft.comparison === "lte" ? "primary" : "default"} disabled={disabled} colors={colors} palette={palette} onPress={() => setDraft({ ...draft, comparison: "lte" })} />
              </View>
              <View style={{ gap: 5 }}>
                <Text style={labelStyle}>单位（可选）</Text>
                <TextInput accessibilityLabel="KR 指标单位" value={draft.unit} onChangeText={(unit) => setDraft({ ...draft, unit })} editable={!disabled} maxLength={40} placeholder="例如：ms、%、个" placeholderTextColor={colors.foregroundMuted} style={inputStyle} />
              </View>
            </>
          ) : (
            <Text style={{ ...labelStyle, lineHeight: 17 }}>保存后，在成果验收通过时勾选；也可由 Agent 提交验收结果。</Text>
          )}
          <View style={{ gap: 5 }}>
            <Text style={labelStyle}>独立截止时间（可选，{deadlineTimezoneLabel()}）</Text>
            <TextInput accessibilityLabel="KR 独立截止时间" value={draft.dueAt} onChangeText={(dueAt) => setDraft({ ...draft, dueAt })} editable={!disabled} placeholder="YYYY-MM-DD HH:mm，留空不设置" placeholderTextColor={colors.foregroundMuted} style={{ ...inputStyle, fontFamily: MONO_FONT }} />
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 5 }}>
            <ActionBtn label="取消" size="xs" disabled={saving} colors={colors} palette={palette} onPress={() => setDraft(null)} />
            <ActionBtn label={saving ? "保存中" : "保存 KR"} size="xs" variant="primary" disabled={disabled} colors={colors} palette={palette} onPress={() => void submit()} />
          </View>
        </View>
      ) : null}
    </View>
  );
}
