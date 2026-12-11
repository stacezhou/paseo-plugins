import { useMemo, useRef, useState } from "react";
import { Modal, Pressable, Text, View, useWindowDimensions } from "react-native";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginSerializableIcon } from "@getpaseo/plugin";
import type { Goal, LiveSession } from "../shared/contracts";
import { ISSUE_PRIORITIES } from "../shared/priority";
import type { IssueFilters } from "./linear-view-model";
import type { IssueViewOptions } from "./issue-view-options";
import { hairline, STATUS_META, type Colors, type GoalPalette } from "./theme";

type Category = "statuses" | "priorities" | "label" | "hostId" | "provider" | "relation" | "due";
type Choice = { value: string; label: string; count?: number; icon?: PluginSerializableIcon };
const CATEGORIES: { id: Category; label: string; icon: PluginSerializableIcon }[] = [
  { id: "statuses", label: "状态", icon: "CircleDashed" },
  { id: "priorities", label: "优先级", icon: ISSUE_PRIORITIES[2].icon },
  { id: "label", label: "标签", icon: "Tag" },
  { id: "hostId", label: "主机", icon: "Server" },
  { id: "provider", label: "Agent", icon: "Bot" },
  { id: "relation", label: "Issue 关系", icon: "GitBranch" },
  { id: "due", label: "截止时间", icon: "Calendar" },
];
const GROUPING: Choice[] = [{ value: "none", label: "不分组" }, { value: "status", label: "状态" }, { value: "priority", label: "优先级" }];
const ORDERING: Choice[] = [
  { value: "priority", label: "优先级" }, { value: "attention", label: "提醒紧迫程度" },
  { value: "updated", label: "更新时间" }, { value: "created", label: "创建时间" },
  { value: "due", label: "截止时间" }, { value: "title", label: "标题" },
];
const COMPLETED: Choice[] = [{ value: "all", label: "全部" }, { value: "none", label: "不展示" }, { value: "week", label: "最近一周" }];

export function hasIssueFilters(filters: IssueFilters): boolean {
  return Boolean(filters.onlyAttention || filters.hostId || filters.label || filters.statuses?.length ||
    filters.priorities?.length || filters.provider || filters.relation || filters.due);
}

interface Props {
  inbox?: boolean;
  goals: readonly Goal[];
  liveSessions: Readonly<Record<string, LiveSession>>;
  hosts: readonly { hostId: string; label: string }[];
  filters: IssueFilters;
  onFiltersChange: (filters: IssueFilters) => void;
  options: IssueViewOptions;
  onOptionsChange: (options: IssueViewOptions) => void;
  scope?: "all" | "archived";
  onScopeChange?: (scope: "all" | "archived") => void;
  kind?: "all" | "human" | "runtime";
  onKindChange?: (kind: "all" | "human" | "runtime") => void;
  colors: Colors;
  palette: GoalPalette;
}

export function IssueViewControls(props: Props) {
  const { filters, onFiltersChange, options, onOptionsChange, colors, palette, inbox } = props;
  const [menu, setMenu] = useState<"filter" | "display" | null>(null);
  const [category, setCategory] = useState<Category | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [anchor, setAnchor] = useState({ x: 12, y: 60 });
  const filterAnchor = useRef<View>(null);
  const displayAnchor = useRef<View>(null);
  const { width, height } = useWindowDimensions();
  const menuWidth = Math.min(300, width - 24);
  const active = hasIssueFilters(filters) || props.scope === "archived" || (props.kind && props.kind !== "all");
  const openMenu = (next: "filter" | "display") => {
    const ref = next === "filter" ? filterAnchor : displayAnchor;
    ref.current?.measureInWindow((x, y, buttonWidth, buttonHeight) => {
      setAnchor({ x: Math.max(12, Math.min(x + buttonWidth - menuWidth, width - menuWidth - 12)), y: Math.max(12, Math.min(y + buttonHeight + 8, height - 260)) });
      setCategory(null); setExpanded(null); setQuery(""); setMenu(next);
    });
  };
  const choices = useMemo<Record<Category, Choice[]>>(() => {
    const goals = props.goals.filter((goal) => props.scope === "archived" ? Boolean(goal.archivedAt) : !goal.archivedAt);
    const labels = [...new Set(goals.flatMap((goal) => goal.labels))].sort();
    const providers = [...new Set([
      ...goals.flatMap((goal) => goal.sessions.map((session) => session.provider)),
      ...Object.values(props.liveSessions).map((session) => session.provider),
    ].filter((value): value is string => Boolean(value)))].sort();
    return {
      statuses: Object.entries(STATUS_META).map(([value, meta]) => ({ value, label: meta.label, count: goals.filter((goal) => goal.status === value).length })),
      priorities: ISSUE_PRIORITIES.map(({ value, label, icon }) => ({ value: String(value), label, icon, count: goals.filter((goal) => goal.priority === value).length })),
      label: labels.map((value) => ({ value, label: value, count: goals.filter((goal) => goal.labels.includes(value)).length })),
      hostId: props.hosts.map(({ hostId, label }) => ({ value: hostId, label })),
      provider: providers.map((value) => ({ value, label: value })),
      relation: [{ value: "root", label: "顶层 Issue" }, { value: "child", label: "子 issue" }, { value: "dependencies", label: "有前置依赖" }],
      due: [{ value: "overdue", label: "已逾期" }, { value: "week", label: "未来一周" }, { value: "none", label: "无截止时间" }],
    };
  }, [props.goals, props.hosts, props.liveSessions, props.scope]);

  const selected = (id: Category, value: string) => {
    if (id === "statuses") return Boolean(filters.statuses?.includes(value as Goal["status"]));
    if (id === "priorities") return Boolean(filters.priorities?.includes(Number(value)));
    return filters[id] === value;
  };
  const selectionLabel = (id: Category) => choices[id].filter((choice) => selected(id, choice.value)).map((choice) => choice.label).join("、");
  const chooseFilter = (id: Category, value: string) => {
    if (id === "statuses") {
      const status = value as Goal["status"];
      onFiltersChange({ ...filters, statuses: selected(id, value) ? filters.statuses?.filter((item) => item !== status) : [...(filters.statuses ?? []), status] });
    } else if (id === "priorities") {
      const priority = Number(value);
      onFiltersChange({ ...filters, priorities: selected(id, value) ? filters.priorities?.filter((item) => item !== priority) : [...(filters.priorities ?? []), priority] });
    } else {
      onFiltersChange({ ...filters, [id]: selected(id, value) ? null : value });
    }
  };
  const row = (key: string, label: string, onPress: () => void, checked?: boolean, detail?: string, icon?: PluginSerializableIcon, count?: number) => (
    <Pressable key={key} accessibilityRole={checked === undefined ? "button" : "checkbox"} accessibilityState={checked === undefined ? undefined : { checked }} onPress={onPress}
      style={({ pressed }) => ({ minHeight: 40, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 7, flexDirection: "row", alignItems: "center", gap: 10, backgroundColor: pressed ? palette.hover : checked ? palette.active : "transparent" })}>
      {checked !== undefined ? <Icon name={checked ? "SquareCheck" : "Square"} size={15} color={checked ? colors.accent : colors.foregroundMuted} /> : null}
      {icon ? <Icon icon={icon} size={16} color={colors.foregroundMuted} /> : null}
      <Text style={{ flex: 1, color: colors.foreground, fontSize: 13 }}>{label}</Text>
      {count !== undefined ? <Text style={{ color: palette.textMuted, fontSize: 11 }}>{count}</Text> : null}
      {detail ? <Text numberOfLines={1} style={{ maxWidth: 120, color: colors.foregroundMuted, fontSize: 12 }}>{detail}</Text> : null}
      {checked === undefined ? <Icon name="ChevronRight" size={13} color={palette.textMuted} /> : null}
    </Pressable>
  );
  const divider = <View style={{ height: hairline(), backgroundColor: palette.border, marginVertical: 6 }} />;
  const displayRow = <K extends "grouping" | "ordering" | "completed">(id: K, label: string, values: Choice[]) => (
    <View key={id}>
      {row(id, label, () => setExpanded(expanded === id ? null : id), undefined, values.find((item) => item.value === options[id])?.label)}
      {expanded === id ? values.map((choice) => row(choice.value, choice.label, () => {
        onOptionsChange({ ...options, [id]: choice.value }); setExpanded(null);
      }, options[id] === choice.value)) : null}
    </View>
  );

  return (
    <View style={{ flexDirection: "row", gap: 4 }}>
      {(["filter", "display"] as const).map((id) => (
        <View key={id} ref={id === "filter" ? filterAnchor : displayAnchor} collapsable={false}>
          <Pressable accessibilityRole="button" accessibilityLabel={id === "filter" ? `筛选${inbox ? " Inbox" : " Issues"}` : "显示选项"}
            onPress={() => openMenu(id)} style={({ pressed }) => ({ width: 30, height: 30, borderRadius: 8, borderWidth: hairline(), borderColor: palette.border, backgroundColor: pressed || menu === id || (id === "filter" && active) ? palette.active : palette.surface, alignItems: "center", justifyContent: "center" })}>
            <Icon name={id === "filter" ? "ListFilter" : "SlidersHorizontal"} size={15} color={id === "filter" && active ? colors.accent : colors.foregroundMuted} />
          </Pressable>
        </View>
      ))}
      <Modal visible={menu !== null} transparent animationType="fade" onRequestClose={() => setMenu(null)}>
        <Pressable accessibilityLabel="关闭视图选项" onPress={() => setMenu(null)} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} />
        <View style={{ position: "absolute", left: anchor.x, top: anchor.y, width: menuWidth, maxHeight: Math.max(180, height - anchor.y - 12), padding: 8, borderRadius: 12, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: palette.borderStrong, shadowColor: "#000", shadowOpacity: palette.isDark ? 0.4 : 0.12, shadowRadius: 20, shadowOffset: { width: 0, height: 8 }, elevation: 12 }}>
          <View style={{ flexDirection: "row", alignItems: "center", padding: 10, gap: 6 }}>
            {category ? <Pressable accessibilityLabel="返回筛选分类" onPress={() => { setCategory(null); setQuery(""); }}><Icon name="ChevronLeft" size={16} color={colors.foregroundMuted} /></Pressable> : null}
            <Text style={{ flex: 1, fontSize: 13, fontWeight: "600", color: colors.foreground }}>{menu === "display" ? "显示选项" : category ? CATEGORIES.find((item) => item.id === category)?.label : "添加筛选…"}</Text>
            <Pressable accessibilityLabel="关闭视图选项" onPress={() => setMenu(null)}><Icon name="X" size={14} color={colors.foregroundMuted} /></Pressable>
          </View>
          {divider}
          <ScrollView keyboardShouldPersistTaps="handled" style={{ flexShrink: 1 }}>
            {menu === "filter" ? category ? (
              <>
                <TextInput accessibilityLabel="搜索筛选值" placeholder="搜索…" placeholderTextColor={palette.textMuted} value={query} onChangeText={setQuery}
                  style={{ color: colors.foreground, minHeight: 36, marginHorizontal: 8, marginBottom: 6, paddingHorizontal: 8, borderRadius: 6, backgroundColor: palette.subtle }} />
                {choices[category].filter((choice) => choice.label.toLowerCase().includes(query.trim().toLowerCase())).map((choice) =>
                  row(choice.value, choice.label, () => chooseFilter(category, choice.value), selected(category, choice.value), undefined, choice.icon, choice.count))}
                {!choices[category].length ? <Text style={{ color: palette.textMuted, fontSize: 12, padding: 12 }}>暂无可选项</Text> : null}
                {row("clear-category", "清除此项筛选", () => onFiltersChange({ ...filters, [category]: category === "statuses" || category === "priorities" ? [] : null }), undefined, undefined, "X")}
              </>
            ) : (
              <>
                {CATEGORIES.filter(({ id }) => id !== "hostId" || props.hosts.length > 1 || Boolean(filters.hostId)).map(({ id, label, icon }) =>
                  row(id, label, () => { setCategory(id); setQuery(""); }, undefined, selectionLabel(id), icon))}
                {divider}
                {!inbox ? row("attention", "仅看待我处理", () => onFiltersChange({ ...filters, onlyAttention: !filters.onlyAttention }), filters.onlyAttention) : null}
                {props.onKindChange ? ([{ id: "all", label: "全部提醒" }, { id: "human", label: "评论与待验收" }, { id: "runtime", label: "审批与运行异常" }] as const).map((kind) =>
                  row(kind.id, kind.label, () => props.onKindChange?.(kind.id), props.kind === kind.id)) : null}
                {props.onScopeChange ? row("archived", "查看已归档", () => props.onScopeChange?.(props.scope === "archived" ? "all" : "archived"), props.scope === "archived") : null}
                {active ? <>{divider}{row("reset", "重置全部筛选", () => {
                  onFiltersChange({ onlyAttention: false, hostId: null, label: null }); props.onKindChange?.("all"); props.onScopeChange?.("all");
                }, undefined, undefined, "RotateCcw")}</> : null}
              </>
            ) : (
              <>
                {displayRow("grouping", "分组", GROUPING)}
                {displayRow("ordering", "排序", inbox ? ORDERING : ORDERING.filter((item) => item.value !== "attention"))}
                {row("direction", "反向排序", () => onOptionsChange({ ...options, reversed: !options.reversed }), options.reversed)}
                {divider}
                {displayRow("completed", "已完成的 Issue", COMPLETED)}
                {row("sub-issues", "展示子 issue", () => onOptionsChange({ ...options, showSubIssues: !options.showSubIssues }), options.showSubIssues)}
              </>
            )}
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}
