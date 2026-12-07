import type { ReactNode } from "react";
import { Platform, Pressable, Text, View, type GestureResponderEvent } from "react-native";
import { Icon, TextInput } from "@getpaseo/plugin/client/ui";
import { buildPalette, hairline, type Colors, type MissionPalette } from "./theme";

export type ButtonVariant = "default" | "primary" | "danger" | "ghost" | "success" | "warning";
export type ButtonSize = "xs" | "sm" | "md";

export function ActionButton({
  children,
  icon,
  onPress,
  disabled = false,
  variant = "default",
  size = "sm",
  colors,
  palette: providedPalette,
  accessibilityLabel,
}: {
  children?: string;
  icon?: string;
  onPress(event?: GestureResponderEvent): void;
  disabled?: boolean;
  variant?: ButtonVariant;
  size?: ButtonSize;
  colors: Colors;
  palette?: MissionPalette;
  accessibilityLabel?: string;
}) {
  const palette = providedPalette ?? buildPalette(colors);
  const iconOnly = Boolean(icon && !children);
  const height = size === "xs" ? 26 : size === "sm" ? 30 : 36;
  const paddingHorizontal = iconOnly ? 0 : size === "xs" ? 8 : size === "sm" ? 11 : 14;
  const fontSize = size === "xs" ? 12 : size === "sm" ? 13 : 14;
  const iconSize = size === "xs" ? 13 : size === "sm" ? 14 : 16;

  const borderColor =
    variant === "primary"
      ? colors.accent
      : variant === "danger"
        ? palette.dangerBorder
        : variant === "success"
          ? palette.successBorder
          : variant === "warning"
            ? palette.warningBorder
            : variant === "ghost"
              ? "transparent"
              : palette.pillBorder;

  const baseBg =
    variant === "primary"
      ? colors.accent
      : variant === "danger"
        ? palette.dangerSoft
        : variant === "success"
          ? palette.successSoft
          : variant === "warning"
            ? palette.warningSoft
            : variant === "ghost"
              ? "transparent"
              : palette.card;

  const textColor =
    variant === "primary"
      ? colors.accentForeground
      : variant === "danger"
        ? colors.statusDanger
        : variant === "success"
          ? colors.statusSuccess
          : variant === "warning"
            ? colors.statusWarning
            : colors.foreground;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? children ?? icon}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={(event) => {
        event?.stopPropagation?.();
        onPress(event);
      }}
      style={(state) => {
        const hovered = Platform.OS === "web" && "hovered" in state && Boolean((state as { hovered?: boolean }).hovered);
        return {
          height,
          minWidth: iconOnly ? height : undefined,
          paddingHorizontal,
          borderRadius: 7,
          borderWidth: variant === "ghost" ? 0 : hairline(),
          borderColor,
          backgroundColor: hovered && !disabled && variant !== "primary" ? palette.controlHover : baseBg,
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          opacity: disabled ? 0.42 : state.pressed ? 0.78 : 1,
        };
      }}
    >
      {icon ? <Icon name={icon} size={iconSize} color={textColor} /> : null}
      {children ? (
        <Text numberOfLines={1} style={{ color: textColor, fontSize, fontWeight: "500" }}>
          {children}
        </Text>
      ) : null}
    </Pressable>
  );
}

export type PillTone = "neutral" | "accent" | "success" | "warning" | "danger";

export function Pill({
  label,
  icon,
  dotColor,
  tone = "neutral",
  active = false,
  onPress,
  colors,
  palette: providedPalette,
  trailing,
}: {
  label: string;
  icon?: string;
  dotColor?: string;
  tone?: PillTone;
  active?: boolean;
  onPress?: () => void;
  colors: Colors;
  palette?: MissionPalette;
  trailing?: ReactNode;
}) {
  const palette = providedPalette ?? buildPalette(colors);
  const bg =
    active
      ? palette.accentSoft
      : tone === "accent"
        ? palette.accentSoft
        : tone === "success"
          ? palette.successSoft
          : tone === "warning"
            ? palette.warningSoft
            : tone === "danger"
              ? palette.dangerSoft
              : palette.pillBg;
  const border =
    active
      ? colors.accent
      : tone === "accent"
        ? palette.accentBorder
        : tone === "success"
          ? palette.successBorder
          : tone === "warning"
            ? palette.warningBorder
            : tone === "danger"
              ? palette.dangerBorder
              : palette.pillBorder;
  const fg =
    active
      ? colors.accent
      : tone === "accent"
        ? colors.accent
        : tone === "success"
          ? colors.statusSuccess
          : tone === "warning"
            ? colors.statusWarning
            : tone === "danger"
              ? colors.statusDanger
              : colors.foregroundMuted;

  const content = (
    <>
      {dotColor ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dotColor }} /> : null}
      {icon ? <Icon name={icon} size={12} color={fg} /> : null}
      <Text numberOfLines={1} style={{ color: active ? colors.foreground : fg, fontSize: 12, fontWeight: active ? "600" : "500", flexShrink: 1 }}>
        {label}
      </Text>
      {trailing}
    </>
  );

  const boxStyle = {
    flexDirection: "row" as const,
    alignItems: "center" as const,
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: hairline(),
    borderColor: border,
    backgroundColor: bg,
    maxWidth: 260,
  };

  if (!onPress) return <View style={boxStyle}>{content}</View>;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected: active }}
      accessibilityLabel={label}
      onPress={(event) => {
        event?.stopPropagation?.();
        onPress();
      }}
      style={({ pressed }) => ({ ...boxStyle, opacity: pressed ? 0.72 : 1 })}
    >
      {content}
    </Pressable>
  );
}

export function Field({
  label,
  hint,
  value,
  onChangeText,
  colors,
  disabled = false,
  multiline = false,
  placeholder,
}: {
  label: string;
  hint?: string;
  value: string;
  onChangeText(value: string): void;
  colors: Colors;
  disabled?: boolean;
  multiline?: boolean;
  placeholder?: string;
}) {
  return (
    <View style={{ gap: 6 }}>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "baseline", gap: 8 }}>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>{label}</Text>
        {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{hint}</Text> : null}
      </View>
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        editable={!disabled}
        multiline={multiline}
        placeholder={placeholder}
        placeholderTextColor={colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        style={{
          color: colors.foreground,
          backgroundColor: colors.surface1,
          borderColor: colors.border,
          borderWidth: 1,
          borderRadius: 8,
          paddingHorizontal: 11,
          paddingVertical: multiline ? 10 : 8,
          fontSize: 13,
          minHeight: multiline ? 90 : 38,
          textAlignVertical: multiline ? "top" : "center",
        }}
      />
    </View>
  );
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  colors,
  palette: providedPalette,
  disabled = false,
}: {
  options: readonly { value: T; label: string; icon?: string; color?: string }[];
  value: T;
  onChange(value: T): void;
  colors: Colors;
  palette?: MissionPalette;
  disabled?: boolean;
}) {
  const palette = providedPalette ?? buildPalette(colors);
  return (
    <View
      style={{
        flexDirection: "row",
        backgroundColor: palette.lane,
        borderRadius: 8,
        padding: 3,
        borderWidth: hairline(),
        borderColor: palette.laneBorder,
        gap: 3,
      }}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Pressable
            key={option.value}
            accessibilityRole="button"
            accessibilityState={{ selected, disabled }}
            disabled={disabled}
            onPress={() => onChange(option.value)}
            style={({ pressed }) => ({
              flex: 1,
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "center",
              gap: 5,
              paddingVertical: 7,
              paddingHorizontal: 8,
              borderRadius: 6,
              backgroundColor: selected ? palette.card : "transparent",
              borderWidth: selected ? hairline() : 0,
              borderColor: selected ? palette.pillBorder : "transparent",
              opacity: disabled ? 0.45 : pressed ? 0.78 : 1,
            })}
          >
            {option.icon ? (
              <Icon name={option.icon} size={13} color={selected ? (option.color ?? colors.foreground) : colors.foregroundMuted} />
            ) : null}
            <Text
              numberOfLines={1}
              style={{
                color: selected ? colors.foreground : colors.foregroundMuted,
                fontSize: 12,
                fontWeight: selected ? "600" : "500",
              }}
            >
              {option.label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function Choice({
  label,
  detail,
  selected,
  onPress,
  colors,
  palette: providedPalette,
  disabled = false,
  badge,
}: {
  label: string;
  detail?: string;
  selected: boolean;
  onPress(): void;
  colors: Colors;
  palette?: MissionPalette;
  disabled?: boolean;
  badge?: ReactNode;
}) {
  const palette = providedPalette ?? buildPalette(colors);
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={label}
      accessibilityState={{ checked: selected, disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        gap: 10,
        alignItems: "center",
        paddingHorizontal: 10,
        paddingVertical: 8,
        borderRadius: 8,
        borderWidth: hairline(),
        borderColor: selected ? palette.cardSelectedBorder : palette.laneBorder,
        backgroundColor: selected ? palette.cardSelected : palette.card,
        opacity: disabled ? 0.48 : pressed ? 0.8 : 1,
      })}
    >
      <View
        style={{
          width: 18,
          height: 18,
          borderWidth: 1,
          borderRadius: 4,
          borderColor: selected ? colors.accent : colors.border,
          backgroundColor: selected ? colors.accent : colors.surface0,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        {selected ? <Icon name="Check" size={12} color={colors.accentForeground} /> : null}
      </View>
      <View style={{ flex: 1, gap: 2, minWidth: 0 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: "500" }}>
          {label}
        </Text>
        {detail ? (
          <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>
            {detail}
          </Text>
        ) : null}
      </View>
      {badge}
    </Pressable>
  );
}

export function SectionHeading({
  title,
  icon,
  trailing,
  colors,
}: {
  title: string;
  icon?: string;
  trailing?: ReactNode;
  colors: Colors;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        {icon ? <Icon name={icon} size={13} color={colors.foregroundMuted} /> : null}
        <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", letterSpacing: 0.3 }}>
          {title}
        </Text>
      </View>
      {trailing}
    </View>
  );
}

export type ViewMode = "cards" | "list";

export function ViewModeToggle({
  value,
  onChange,
  colors,
  palette: providedPalette,
}: {
  value: ViewMode;
  onChange(next: ViewMode): void;
  colors: Colors;
  palette?: MissionPalette;
}) {
  const palette = providedPalette ?? buildPalette(colors);
  return (
    <View
      style={{
        flexDirection: "row",
        height: 30,
        padding: 2,
        borderRadius: 7,
        borderWidth: hairline(),
        borderColor: palette.laneBorder,
        backgroundColor: palette.lane,
        gap: 2,
      }}
    >
      {([
        { id: "cards" as const, icon: "LayoutGrid", label: "卡片视图" },
        { id: "list" as const, icon: "List", label: "列表视图" },
      ]).map((opt) => {
        const active = value === opt.id;
        return (
          <Pressable
            key={opt.id}
            accessibilityRole="button"
            accessibilityLabel={opt.label}
            accessibilityState={{ selected: active }}
            onPress={() => onChange(opt.id)}
            style={{
              width: 28,
              borderRadius: 5,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: active ? palette.card : "transparent",
            }}
          >
            <Icon name={opt.icon} size={14} color={active ? colors.accent : colors.foregroundMuted} />
          </Pressable>
        );
      })}
    </View>
  );
}
