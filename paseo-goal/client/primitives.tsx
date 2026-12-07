import type { ReactNode } from "react";
import { Platform, Pressable, Text, View, type ViewStyle } from "react-native";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { GoalStatus } from "../shared/contracts";
import type { HealthLevel } from "../shared/health";
import { hairline, healthColor, type Colors, type GoalPalette } from "./theme";

export const MONO_FONT = Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : "ui-monospace, SFMono-Regular, Menlo, monospace";

export function LiveDot({ color, size = 7 }: { color: string; size?: number }) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: color,
      }}
    />
  );
}

export function StatusRing({
  status,
  level,
  colors,
  size = 16,
  onPress,
}: {
  status: GoalStatus;
  level: HealthLevel;
  colors: Colors;
  size?: number;
  onPress?: () => void;
}) {
  const col = healthColor(level, colors);
  const inner =
    status === "done" ? (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          backgroundColor: colors.statusSuccess,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name="Check" size={Math.max(10, size - 5)} color={colors.accentForeground} />
      </View>
    ) : level === "blocker" ? (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          borderWidth: 1.7,
          borderColor: colors.statusDanger,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Text style={{ color: colors.statusDanger, fontSize: Math.max(9, size - 6), fontWeight: "800", lineHeight: size - 3 }}>!</Text>
      </View>
    ) : status === "in_review" ? (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          borderWidth: 1.7,
          borderColor: colors.statusWarning,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View style={{ width: size * 0.42, height: size * 0.42, borderRadius: size, backgroundColor: colors.statusWarning }} />
      </View>
    ) : status === "in_progress" ? (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          borderWidth: 1.7,
          borderColor: col,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <View style={{ width: size * 0.46, height: size * 0.46, borderRadius: size, backgroundColor: col }} />
      </View>
    ) : (
      <View
        style={{
          width: size,
          height: size,
          borderRadius: size / 2,
          borderWidth: 1.5,
          borderStyle: "dashed",
          borderColor: colors.foregroundMuted,
        }}
      />
    );

  if (!onPress) return inner;
  return (
    <Pressable
      onPress={(e) => {
        e.stopPropagation?.();
        onPress();
      }}
      hitSlop={6}
      style={({ pressed }) => ({ opacity: pressed ? 0.65 : 1 })}
    >
      {inner}
    </Pressable>
  );
}

/** Single-line Progress Bar with vertical today time-elapsed marker (|=今日) */
export function PaceBar({
  progress,
  timePct,
  level,
  done,
  colors,
  palette,
}: {
  progress: number;
  timePct: number | null;
  level: HealthLevel;
  done: boolean;
  colors: Colors;
  palette: GoalPalette;
}) {
  const barColor =
    level === "blocker"
      ? colors.statusDanger
      : level === "risk"
        ? colors.statusWarning
        : level === "on_track" || done
          ? colors.statusSuccess
          : colors.foregroundMuted;

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flex: 1 }}>
      <View
        style={{
          flex: 1,
          height: 5,
          borderRadius: 999,
          backgroundColor: palette.elevated,
          position: "relative",
          justifyContent: "center",
        }}
      >
        <View
          style={{
            width: `${Math.max(0, Math.min(100, progress))}%`,
            height: 5,
            borderRadius: 999,
            backgroundColor: barColor,
          }}
        />
        {timePct !== null && !done ? (
          <View
            style={{
              position: "absolute",
              left: `${Math.max(0, Math.min(100, timePct))}%`,
              top: -3,
              bottom: -3,
              width: 1.5,
              borderRadius: 1,
              backgroundColor: colors.foreground,
              opacity: 0.65,
            }}
          />
        ) : null}
      </View>
      <Text
        style={{
          width: 32,
          textAlign: "right",
          fontSize: 11,
          color: colors.foregroundMuted,
          fontFamily: MONO_FONT,
        }}
      >
        {progress}%
      </Text>
    </View>
  );
}

/** Crisp vertical connector rails for unlimited multi-level nesting (│ ├ └) */
export function TreeGuides({
  guides,
  isLast,
  borderColor,
}: {
  guides: readonly boolean[];
  isLast: boolean;
  borderColor: string;
}) {
  return (
    <View style={{ flexDirection: "row", alignSelf: "stretch", alignItems: "stretch" }}>
      {guides.map((hasLine, idx) => (
        <View key={idx} style={{ width: 16, position: "relative" }}>
          {hasLine ? (
            <View
              style={{
                position: "absolute",
                left: 7,
                top: -10,
                bottom: -10,
                width: 1,
                backgroundColor: borderColor,
              }}
            />
          ) : null}
        </View>
      ))}
      <View style={{ width: 16, position: "relative" }}>
        <View
          style={{
            position: "absolute",
            left: 7,
            top: -10,
            bottom: isLast ? "50%" : -10,
            width: 1,
            backgroundColor: borderColor,
          }}
        />
        <View
          style={{
            position: "absolute",
            left: 7,
            top: "50%",
            width: 8,
            height: 1,
            backgroundColor: borderColor,
          }}
        />
      </View>
    </View>
  );
}

export function ActionBtn({
  label,
  icon,
  variant = "default",
  size = "sm",
  disabled,
  colors,
  palette,
  style,
  onPress,
}: {
  label?: string;
  icon?: string;
  variant?: "default" | "primary" | "amber" | "danger" | "dangerGhost" | "ghost";
  size?: "xs" | "sm" | "md";
  disabled?: boolean;
  colors: Colors;
  palette: GoalPalette;
  style?: ViewStyle;
  onPress: () => void;
}) {
  const bg =
    variant === "primary"
      ? colors.accent
      : variant === "amber"
        ? colors.statusWarning
        : variant === "danger"
          ? colors.statusDanger
          : variant === "ghost" || variant === "dangerGhost"
            ? "transparent"
            : palette.elevated;

  const bd =
    variant === "primary"
      ? colors.accent
      : variant === "amber"
        ? colors.statusWarning
        : variant === "danger"
          ? colors.statusDanger
          : variant === "ghost" || variant === "dangerGhost"
            ? "transparent"
            : palette.borderStrong;

  const fg =
    variant === "primary" || variant === "danger"
      ? colors.accentForeground
      : variant === "amber"
        ? "#0B0D11"
        : variant === "dangerGhost"
          ? colors.statusDanger
          : variant === "ghost"
            ? colors.foregroundMuted
            : colors.foreground;

  const padV = size === "xs" ? 3 : size === "sm" ? 5 : 7;
  const padH = size === "xs" ? 7 : size === "sm" ? 9 : 12;
  const fontSize = size === "xs" ? 11 : size === "sm" ? 11.5 : 12.5;

  return (
    <Pressable
      disabled={disabled}
      onPress={(e) => {
        e.stopPropagation?.();
        onPress();
      }}
      style={({ pressed }) => [
        {
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "center",
          gap: 5,
          paddingVertical: padV,
          paddingHorizontal: padH,
          borderRadius: 7,
          backgroundColor: bg,
          borderWidth: hairline(),
          borderColor: bd,
          opacity: disabled ? 0.45 : pressed ? 0.78 : 1,
        },
        style,
      ]}
    >
      {icon ? <Icon name={icon} size={fontSize + 1} color={fg} /> : null}
      {label ? <Text style={{ color: fg, fontSize, fontWeight: variant === "primary" || variant === "amber" || variant === "danger" ? "600" : "500" }}>{label}</Text> : null}
    </Pressable>
  );
}

export function SectionHeader({
  title,
  trailing,
  colors,
}: {
  title: string;
  trailing?: ReactNode;
  colors: Colors;
}) {
  return (
    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
      <Text
        style={{
          fontSize: 11,
          fontWeight: "700",
          letterSpacing: 0.4,
          color: colors.foregroundMuted,
        }}
      >
        {title}
      </Text>
      {trailing}
    </View>
  );
}
