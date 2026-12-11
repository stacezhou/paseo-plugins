import { useRef, useState } from "react";
import { Modal, Pressable, Text, View, useWindowDimensions } from "react-native";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import type { Goal, GoalPatch } from "../shared/contracts";
import { getIssuePriority, ISSUE_PRIORITIES } from "../shared/priority";
import { hairline, type Colors, type GoalPalette } from "./theme";

interface Props {
  goal: Goal;
  busy: boolean;
  compact: boolean;
  colors: Colors;
  palette: GoalPalette;
  onPatchGoal: (patch: GoalPatch) => Promise<unknown>;
}

export function IssuePriorityPicker({ goal, busy, compact, colors, palette, onPatchGoal }: Props) {
  const trigger = useRef<View>(null);
  const saving = useRef(false);
  const [pending, setPending] = useState(false);
  const [anchor, setAnchor] = useState<{ x: number; y: number } | null>(null);
  const { width, height } = useWindowDimensions();
  const toast = useToast();
  const priority = getIssuePriority(goal.priority);
  const disabled = busy || pending || Boolean(goal.archivedAt);
  const menuWidth = Math.min(220, width - 24);

  return (
    <View ref={trigger} collapsable={false}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`设置 ${goal.identifier || goal.title} 的优先级：${priority.label}`}
        accessibilityState={{ disabled, expanded: anchor !== null }}
        disabled={disabled}
        hitSlop={4}
        onPress={(event) => {
          event.stopPropagation();
          if (disabled) return;
          trigger.current?.measureInWindow((x, y, _width, buttonHeight) => {
            setAnchor({
              x: Math.max(12, Math.min(x, width - menuWidth - 12)),
              y: Math.max(12, Math.min(y + buttonHeight + 6, height - 252)),
            });
          });
        }}
        style={({ pressed }) => ({ width: compact ? 24 : 22, height: compact ? 24 : 22, borderRadius: 5, alignItems: "center", justifyContent: "center", backgroundColor: pressed || anchor ? palette.active : "transparent" })}
      >
        <Icon icon={priority.icon} size={compact ? 12 : 14} color={colors.foregroundMuted} />
      </Pressable>
      {anchor ? (
        <Modal transparent animationType="fade" onRequestClose={() => setAnchor(null)}>
          <Pressable accessibilityRole="button" accessibilityLabel="关闭优先级选项" onPress={(event) => { event.stopPropagation(); setAnchor(null); }} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} />
          <View style={{ position: "absolute", left: anchor.x, top: anchor.y, width: menuWidth, maxHeight: Math.max(0, height - anchor.y - 12), padding: 6, borderRadius: 9, backgroundColor: palette.surface, borderWidth: hairline(), borderColor: palette.borderStrong, shadowColor: "#000", shadowOpacity: palette.isDark ? 0.4 : 0.12, shadowRadius: 20, shadowOffset: { width: 0, height: 8 }, elevation: 12 }}>
            <ScrollView keyboardShouldPersistTaps="handled" style={{ flexShrink: 1 }}>
              {ISSUE_PRIORITIES.map((item) => (
                <Pressable
                  key={item.value}
                  accessibilityRole="button"
                  accessibilityLabel={`优先级：${item.label}`}
                  accessibilityState={{ selected: priority.value === item.value, disabled }}
                  disabled={disabled}
                  onPress={async (event) => {
                    event.stopPropagation();
                    if (disabled || saving.current) return;
                    if (priority.value === item.value) { setAnchor(null); return; }
                    saving.current = true;
                    setPending(true);
                    try {
                      await onPatchGoal({ id: goal.id, priority: item.value });
                      setAnchor(null);
                    } catch (error) {
                      toast.error(error instanceof Error ? error.message : "设置优先级失败");
                    } finally {
                      saving.current = false;
                      setPending(false);
                    }
                  }}
                  style={({ pressed }) => ({ minHeight: 40, paddingHorizontal: 10, borderRadius: 5, flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: pressed ? palette.hover : priority.value === item.value ? palette.active : "transparent", opacity: disabled ? 0.55 : 1 })}
                >
                  <Icon icon={item.icon} size={14} color={colors.foregroundMuted} />
                  <Text style={{ flex: 1, fontSize: 13, color: colors.foreground }}>{item.label}</Text>
                  {priority.value === item.value ? <Icon name="Check" size={12} color={colors.accent} /> : null}
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </Modal>
      ) : null}
    </View>
  );
}
