import type { ReactNode } from "react";
import { Platform, Pressable, Text, View, type ViewStyle } from "react-native";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import type { Goal, GoalStatus, LiveSession } from "../shared/contracts";
import type { HealthLevel } from "../shared/health";
import { hasActiveBackgroundWork, hasHealthyNativeHeartbeat } from "../shared/native-heartbeat.ts";
import { buildStatusSvg, PROVIDER_SVG } from "../shared/icons";
import { inferProvider, pickPrimarySessions, type SessionDisplayStatus } from "./linear-view-model";
import { extractEventModifiers, ShimmerText } from "./web";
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
  colors,
  size = 15,
  onPress,
}: {
  status: GoalStatus;
  level?: HealthLevel;
  colors: Colors;
  size?: number;
  onPress?: () => void;
}) {
  const col =
    status === "done"
      ? colors.accent
      : status === "in_review"
        ? colors.statusSuccess
        : status === "in_progress"
          ? colors.statusWarning
          : colors.foregroundMuted;
  const svg = buildStatusSvg(status, colors.accentForeground);
  const inner = (
    <View style={{ width: size, height: size, alignItems: "center", justifyContent: "center" }}>
      <Icon icon={{ svg }} size={size} color={col} />
    </View>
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

export function ProviderBadge({
  provider,
  title,
  hostId,
  status = "idle",
  size = 20,
  showDot = true,
  dimIdle = true,
  colors,
  palette,
}: {
  provider?: string;
  title?: string;
  hostId?: string;
  status?: SessionDisplayStatus;
  size?: number;
  showDot?: boolean;
  dimIdle?: boolean;
  colors: Colors;
  palette: GoalPalette;
}) {
  const kind = inferProvider(provider || title);
  const bg =
    kind === "codex"
      ? palette.isDark ? "#F5F7FA" : "#FFFFFF"
      : kind === "claude"
        ? palette.isDark ? "#FDBA74" : "#FFEDD5"
        : kind === "gemini"
          ? "#DBEAFE"
          : palette.elevated;
  const fg =
    kind === "codex"
      ? "#14161B"
      : kind === "claude"
        ? "#9A3412"
        : kind === "gemini"
          ? "#3730A3"
          : colors.foreground;
  const iconSize = size >= 20 ? 12 : size === 18 ? 11 : 10;
  const trimmedProvider = (provider ?? "").trim();

  const dotColor =
    status === "running"
      ? colors.statusSuccess
      : status === "permission"
        ? colors.statusWarning
        : status === "error"
          ? colors.statusDanger
          : palette.surface;

  return (
    <View
      style={{
        position: "relative",
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: bg,
        borderWidth: 1.5,
        borderColor: kind === "codex" && !palette.isDark ? palette.borderStrong : palette.surface,
        alignItems: "center",
        justifyContent: "center",
        opacity: dimIdle && status === "idle" ? 0.55 : 1,
        flexShrink: 0,
      }}
    >
      {trimmedProvider ? (
        <ProviderIcon provider={trimmedProvider} hostId={hostId} size={iconSize} color={fg} />
      ) : (
        <Icon icon={{ svg: PROVIDER_SVG[kind] }} size={iconSize} color={fg} />
      )}
      {showDot ? (
        <View
          style={{
            position: "absolute",
            right: -2,
            bottom: -1,
            width: 7,
            height: 7,
            borderRadius: 4,
            backgroundColor: dotColor,
            borderWidth: 1.5,
            borderColor: status === "idle" ? colors.foregroundMuted : palette.surface,
          }}
        />
      ) : null}
    </View>
  );
}

export function WorkingCapsule({
  goal,
  liveSessions,
  colors,
  palette,
  compact = false,
  includeLiveSubagents = true,
  onPress,
}: {
  goal: Goal;
  liveSessions: Readonly<Record<string, LiveSession>>;
  colors: Colors;
  palette: GoalPalette;
  compact?: boolean;
  includeLiveSubagents?: boolean;
  onPress?: () => void;
}) {
  const sessions = pickPrimarySessions(goal, liveSessions, { includeLiveSubagents });
  if (sessions.length === 0) return null;
  const primary = sessions[0];

  const handlePress = onPress
    ? (event: { stopPropagation?: () => void }) => {
        event.stopPropagation?.();
        onPress();
      }
    : undefined;

  if (primary.status === "running") {
    const content = (
      <View
        style={{
          height: compact ? 20 : 22,
          paddingLeft: compact ? 8 : 9,
          paddingRight: compact ? 8 : 3,
          borderRadius: 999,
          borderWidth: hairline(),
          borderColor: palette.borderStrong,
          backgroundColor: palette.surface,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          flexShrink: 0,
        }}
      >
        <ShimmerText
          text={
            hasActiveBackgroundWork(primary.live)
              ? "后台任务中"
              : hasHealthyNativeHeartbeat(primary.live)
                ? "心跳等待中"
                : "Working..."
          }
          isDark={palette.isDark}
          fontSize={compact ? 11 : 11.5}
          fallbackColor={colors.foregroundMuted}
        />
        {!compact ? (
          <View style={{ flexDirection: "row", alignItems: "center" }}>
            {sessions.slice(0, 2).map((s, idx) => (
              <View key={`${s.bound.serverId}:${s.bound.agentId}`} style={{ marginLeft: idx > 0 ? -5 : 0 }}>
                <ProviderBadge
                  provider={s.provider}
                  title={s.title}
                  hostId={s.bound.serverId}
                  status={s.status}
                  size={16}
                  showDot={false}
                  dimIdle={false}
                  colors={colors}
                  palette={palette}
                />
              </View>
            ))}
            {sessions.length > 2 ? (
              <Text style={{ fontSize: 10, fontFamily: MONO_FONT, color: colors.foregroundMuted, paddingHorizontal: 3 }}>
                +{sessions.length - 2}
              </Text>
            ) : null}
          </View>
        ) : null}
      </View>
    );
    return handlePress ? (
      <Pressable accessibilityRole="button" accessibilityLabel={`跳转到会话 ${primary.title}`} onPress={handlePress} style={({ pressed }) => ({ opacity: pressed ? 0.78 : 1 })}>
        {content}
      </Pressable>
    ) : content;
  }

  if (primary.status === "permission" || primary.status === "error") {
    const isPerm = primary.status === "permission";
    const textLabel = compact ? (isPerm ? "待审批 ↗" : "报错 ↗") : (isPerm ? "待审批" : "报错");
    const content = (
      <View
        style={{
          height: compact ? 20 : 22,
          paddingLeft: compact ? 8 : 9,
          paddingRight: compact ? 8 : 3,
          borderRadius: 999,
          borderWidth: hairline(),
          borderColor: isPerm ? palette.warningBorder : palette.dangerBorder,
          backgroundColor: isPerm ? palette.warningSoft : palette.dangerSoft,
          flexDirection: "row",
          alignItems: "center",
          gap: 5,
          flexShrink: 0,
        }}
      >
        <ShimmerText
          text={textLabel}
          tone="warning"
          isDark={palette.isDark}
          fontSize={compact ? 11 : 11.5}
          fallbackColor={isPerm ? colors.statusWarning : colors.statusDanger}
        />
        {!compact ? (
          <ProviderBadge
            provider={primary.provider}
            title={primary.title}
            hostId={primary.bound.serverId}
            status={primary.status}
            size={16}
            showDot={false}
            dimIdle={false}
            colors={colors}
            palette={palette}
          />
        ) : null}
      </View>
    );
    return handlePress ? (
      <Pressable accessibilityRole="button" accessibilityLabel={`跳转到会话 ${primary.title}`} onPress={handlePress} style={({ pressed }) => ({ opacity: pressed ? 0.78 : 1 })}>
        {content}
      </Pressable>
    ) : content;
  }

  if (compact) {
    return handlePress ? (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`打开会话 ${primary.title}`}
        onPress={handlePress}
        style={{
          paddingHorizontal: 6,
          paddingVertical: 2,
          borderRadius: 4,
          backgroundColor: palette.accentSoft,
        }}
      >
        <Text style={{ fontSize: 11, fontWeight: "600", color: colors.accent }}>打开 ↗</Text>
      </Pressable>
    ) : null;
  }

  const idleBadge = (
    <ProviderBadge
      provider={primary.provider}
      title={primary.title}
      hostId={primary.bound.serverId}
      status="idle"
      size={18}
      showDot
      dimIdle
      colors={colors}
      palette={palette}
    />
  );
  return handlePress ? (
    <Pressable accessibilityRole="button" accessibilityLabel={`跳转到会话 ${primary.title}`} onPress={handlePress} hitSlop={4} style={({ pressed }) => ({ opacity: pressed ? 0.72 : 1 })}>
      {idleBadge}
    </Pressable>
  ) : idleBadge;
}

export function RowCheckbox({
  checked,
  visible,
  accessibilityLabel,
  colors,
  palette,
  onPress,
}: {
  checked: boolean;
  visible: boolean;
  accessibilityLabel: string;
  colors: Colors;
  palette: GoalPalette;
  onPress: (mods: { shiftKey: boolean; metaKey: boolean; ctrlKey: boolean }) => void;
}) {
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ checked }}
      hitSlop={6}
      onPress={(e) => {
        e.stopPropagation?.();
        onPress(extractEventModifiers(e));
      }}
      style={({ pressed }) => ({
        width: 15,
        height: 15,
        borderRadius: 4,
        borderWidth: 1.4,
        borderColor: checked ? colors.accent : palette.borderStrong,
        backgroundColor: checked ? colors.accent : palette.surface,
        alignItems: "center",
        justifyContent: "center",
        opacity: checked || visible ? (pressed ? 0.78 : 1) : 0,
        flexShrink: 0,
      })}
    >
      {checked ? <Icon name="Check" size={10} color={colors.accentForeground} /> : null}
    </Pressable>
  );
}

export function ModeSwitch({
  view,
  unreadCount,
  compact = false,
  onChange,
  colors,
  palette,
}: {
  view: "inbox" | "issues" | "resources";
  unreadCount: number;
  compact?: boolean;
  onChange: (next: "inbox" | "issues" | "resources") => void;
  colors: Colors;
  palette: GoalPalette;
}) {
  return (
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
          { id: "inbox" as const, label: "Inbox", badge: unreadCount },
          { id: "issues" as const, label: "Issues", badge: 0 },
          { id: "resources" as const, label: "资源", badge: 0 },
        ]
      ).map((item) => {
        const active = view === item.id;
        return (
          <Pressable
            key={item.id}
            accessibilityRole="tab"
            accessibilityState={{ selected: active }}
            onPress={() => onChange(item.id)}
            style={{
              height: compact ? 28 : 24,
              paddingHorizontal: compact ? 8 : 9,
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
              {item.label}
            </Text>
            {item.badge > 0 ? (
              <View
                style={{
                  minWidth: 16,
                  height: 16,
                  paddingHorizontal: 5,
                  borderRadius: 999,
                  backgroundColor: palette.dangerSoft,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text style={{ fontSize: 10.5, fontFamily: MONO_FONT, fontWeight: "700", color: colors.statusDanger }}>
                  {item.badge}
                </Text>
              </View>
            ) : null}
          </Pressable>
        );
      })}
    </View>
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
  variant?: "default" | "primary" | "outline" | "success" | "amber" | "danger" | "dangerGhost" | "ghost";
  size?: "xs" | "sm" | "md";
  disabled?: boolean;
  colors: Colors;
  palette: GoalPalette;
  style?: ViewStyle;
  onPress: () => void;
}) {
  const bg =
    variant === "primary"
      ? colors.foreground
      : variant === "outline"
        ? palette.surface
        : variant === "success"
          ? palette.successSoft
          : variant === "amber"
            ? palette.warningSoft
            : variant === "danger"
              ? colors.statusDanger
              : variant === "ghost" || variant === "dangerGhost"
                ? "transparent"
                : palette.elevated;

  const bd =
    variant === "primary"
      ? colors.foreground
      : variant === "outline"
        ? palette.borderStrong
        : variant === "success"
          ? palette.successBorder
          : variant === "amber"
            ? palette.warningBorder
            : variant === "danger"
              ? colors.statusDanger
              : variant === "ghost" || variant === "dangerGhost"
                ? "transparent"
                : palette.borderStrong;

  const fg =
    variant === "primary"
      ? colors.surface0
      : variant === "danger"
        ? colors.accentForeground
        : variant === "success"
          ? colors.statusSuccess
          : variant === "amber"
            ? colors.statusWarning
            : variant === "dangerGhost"
              ? colors.statusDanger
              : variant === "ghost"
                ? colors.foregroundMuted
                : colors.foreground;

  const padV = size === "xs" ? 3 : size === "sm" ? 5 : 7;
  const padH = size === "xs" ? 8 : size === "sm" ? 10 : 12;
  const fontSize = size === "xs" ? 11.5 : size === "sm" ? 12.5 : 13;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: Boolean(disabled) }}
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
