import { useEffect, useMemo, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { Icon, Modal } from "@getpaseo/plugin/client/ui";
import type { AccessMode, DesiredBinding, Goal, GoalInput, Resource } from "../shared/contracts";
import { ActionButton, Choice, Field, Pill, SegmentedControl } from "./primitives";
import { driverIcon, PRIORITY_META, priorityColor, STATUS_META, type Colors, type MissionPalette } from "./theme";

function bindingKey(b: DesiredBinding): string {
  return `${b.resourceId}\0${b.itemId ?? "*"}`;
}

function findDependents(goalId: string, goals: readonly Goal[]): Set<string> {
  const blocked = new Set<string>([goalId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const c of goals) {
      if (!blocked.has(c.id) && c.dependencies.some((dep) => blocked.has(dep))) {
        blocked.add(c.id);
        changed = true;
      }
    }
  }
  return blocked;
}

export function GoalModal({
  editing,
  goals,
  resources,
  colors,
  palette,
  busy,
  submitError,
  onClose,
  onSubmit,
}: {
  editing: Goal | null;
  goals: readonly Goal[];
  resources: readonly Resource[];
  colors: Colors;
  palette: MissionPalette;
  busy: boolean;
  submitError?: string | null;
  onClose(): void;
  onSubmit(input: GoalInput): void;
}) {
  const open = editing !== null;
  const [title, setTitle] = useState("");
  const [intent, setIntent] = useState("");
  const [priority, setPriority] = useState(2);
  const [dependencies, setDependencies] = useState<string[]>([]);
  const [bindings, setBindings] = useState<DesiredBinding[]>([]);
  const [showExtra, setShowExtra] = useState(false);
  const [localError, setLocalError] = useState<string | null>(null);
  const initIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!editing) {
      initIdRef.current = null;
      return;
    }
    if (initIdRef.current === editing.id) return;
    initIdRef.current = editing.id;
    setLocalError(null);
    setTitle(editing.title);
    setIntent(editing.intent);
    setPriority(editing.priority);
    setDependencies([...editing.dependencies]);
    setBindings([...editing.bindings]);
    setShowExtra(editing.bindings.length > 0 || editing.dependencies.length > 0);
  }, [editing]);

  const forbidden = useMemo(() => (editing ? findDependents(editing.id, goals) : new Set<string>()), [editing, goals]);
  const depCandidates = useMemo(
    () => [...goals].reverse().filter((g) => !forbidden.has(g.id) && g.status !== "canceled" && (!g.archivedAt || dependencies.includes(g.id))),
    [goals, forbidden, dependencies],
  );
  const selectableResources = useMemo(() => resources.filter((r) => !r.policy.defaultAcquire), [resources]);
  const selectedMap = new Map(bindings.map((b) => [bindingKey(b), b]));

  function toggleBinding(b: DesiredBinding) {
    const key = bindingKey(b);
    if (selectedMap.has(key)) {
      setBindings((cur) => cur.filter((x) => bindingKey(x) !== key));
    } else {
      setBindings((cur) => [...cur, b]);
    }
  }

  function cycleBindingMode(key: string, current: AccessMode | undefined) {
    const next: AccessMode = current === "exclusive" ? "shared" : "exclusive";
    setBindings((cur) => cur.map((x) => (bindingKey(x) === key ? { ...x, mode: next } : x)));
  }

  function handleSubmit() {
    if (!editing) return;
    setLocalError(null);
    if (!title.trim()) {
      setLocalError("请填写目标标题。");
      return;
    }
    onSubmit({
      id: editing.id,
      title: title.trim(),
      intent: intent.trim(),
      priority,
      dependencies,
      bindings,
    });
  }

  const hasExtraOptions = selectableResources.length > 0 || depCandidates.length > 0;
  const visibleError = localError ?? submitError ?? null;

  return (
    <Modal title="编辑目标" open={open} onOpenChange={(next) => { if (!next && !busy) onClose(); }}>
      <Modal.Content>
        <View style={{ gap: 12 }}>
          <Field colors={colors} disabled={busy} label="标题" value={title} onChangeText={(v) => { setTitle(v); setLocalError(null); }} placeholder="目标名称" />
          <Field colors={colors} disabled={busy} label="说明" value={intent} onChangeText={setIntent} multiline placeholder="目标说明与验收标准（可选）" />

          <SegmentedControl
            colors={colors}
            palette={palette}
            disabled={busy}
            value={String(priority)}
            onChange={(v) => setPriority(Number(v))}
            options={PRIORITY_META.map((p) => ({ value: String(p.value), label: p.label, color: priorityColor(p.value, colors) }))}
          />

          {hasExtraOptions ? (
            <View style={{ gap: 8 }}>
              <Pressable onPress={() => setShowExtra((v) => !v)} style={{ flexDirection: "row", alignItems: "center", gap: 5, alignSelf: "flex-start" }}>
                <Icon name={showExtra ? "ChevronDown" : "ChevronRight"} size={13} color={colors.foregroundMuted} />
                <Text style={{ color: colors.foregroundMuted, fontSize: 12.5, fontWeight: "500" }}>
                  资源与前置依赖{bindings.length + dependencies.length > 0 ? ` (${bindings.length + dependencies.length})` : ""}
                </Text>
              </Pressable>

              {showExtra ? (
                <View style={{ gap: 9 }}>
                  {selectableResources.map((res) => (
                    <View key={res.id} style={{ gap: 5 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
                        <Icon name={driverIcon(res.driverType)} size={12} color={colors.foregroundMuted} />
                        <Text style={{ color: colors.foreground, fontSize: 12.5, fontWeight: "600" }}>{res.name}</Text>
                      </View>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5 }}>
                        {[{ id: null as string | null, name: "任意" }, ...res.items.map((i) => ({ id: i.id as string | null, name: i.name }))].map((entry) => {
                          const key = bindingKey({ resourceId: res.id, itemId: entry.id });
                          const chosen = selectedMap.get(key);
                          const mode = chosen?.mode ?? res.policy.defaultMode;
                          return (
                            <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
                              <Pill colors={colors} palette={palette} active={Boolean(chosen)} label={chosen ? `${entry.name}·${mode === "shared" ? "共享" : "独占"}` : entry.name} onPress={busy ? undefined : () => toggleBinding({ resourceId: res.id, itemId: entry.id, mode: res.policy.defaultMode, lifetime: res.policy.defaultLifetime })} />
                              {chosen ? (
                                <ActionButton colors={colors} palette={palette} size="xs" variant="ghost" icon="ArrowLeftRight" accessibilityLabel="切换模式" onPress={() => cycleBindingMode(key, chosen.mode ?? res.policy.defaultMode)} />
                              ) : null}
                            </View>
                          );
                        })}
                      </View>
                    </View>
                  ))}

                  {depCandidates.length > 0 ? (
                    <View style={{ gap: 5 }}>
                      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>前置依赖</Text>
                      {depCandidates.slice(0, 8).map((c) => {
                        const selected = dependencies.includes(c.id);
                        return (
                          <Choice key={c.id} colors={colors} palette={palette} disabled={busy} label={c.title} detail={STATUS_META[c.status].label} selected={selected} onPress={() => setDependencies((cur) => (selected ? cur.filter((id) => id !== c.id) : [...cur, c.id]))} />
                        );
                      })}
                    </View>
                  ) : null}
                </View>
              ) : null}
            </View>
          ) : null}

          {visibleError ? (
            <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: 12.5 }}>{visibleError}</Text>
          ) : null}

          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8, paddingTop: 2 }}>
            <ActionButton colors={colors} palette={palette} variant="ghost" disabled={busy} onPress={onClose}>取消</ActionButton>
            <ActionButton colors={colors} palette={palette} variant="primary" disabled={busy} onPress={handleSubmit}>
              {busy ? "保存中…" : "保存"}
            </ActionButton>
          </View>
        </View>
      </Modal.Content>
    </Modal>
  );
}
