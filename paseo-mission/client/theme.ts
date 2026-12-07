import { PixelRatio, Platform, StyleSheet } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type {
  GoalStatus,
  ResourceOperation,
} from "../shared/contracts";

export type Colors = PluginScreenProps["theme"]["colors"];
export type LaneId = "queued" | "active" | "review" | "done";

export const LANES: readonly {
  id: LaneId;
  title: string;
  icon: string;
  statuses: readonly GoalStatus[];
}[] = [
  { id: "queued", title: "待执行", icon: "CircleDashed", statuses: ["queued"] },
  { id: "active", title: "进行中", icon: "PlayCircle", statuses: ["active", "blocked"] },
  { id: "review", title: "待准入", icon: "GitPullRequest", statuses: ["review"] },
  { id: "done", title: "已结束", icon: "CheckCircle2", statuses: ["done", "canceled"] },
];

export const STATUS_META: Record<GoalStatus, { label: string }> = {
  queued: { label: "排队" },
  active: { label: "进行中" },
  blocked: { label: "待处理" },
  review: { label: "待准入" },
  done: { label: "已完成" },
  canceled: { label: "已取消" },
};

export const PRIORITY_META: readonly { value: number; label: string; short: string }[] = [
  { value: 0, label: "紧急", short: "P0" },
  { value: 1, label: "高", short: "P1" },
  { value: 2, label: "普通", short: "P2" },
  { value: 3, label: "低", short: "P3" },
];

export function driverIcon(driverType: string): string {
  if (driverType === "git-branch") return "GitBranch";
  if (driverType === "agent-session") return "Bot";
  if (driverType === "generic") return "BookMarked";
  return "Puzzle";
}

export function itemAvailability(
  resourceId: string,
  itemId: string,
  operations: readonly ResourceOperation[],
): { sharedCount: number; exclusiveCount: number } {
  let sharedCount = 0;
  let exclusiveCount = 0;
  for (const op of operations) {
    if (op.kind !== "acquire" || op.status !== "active") continue;
    if (op.resourceId !== resourceId || op.itemId !== itemId) continue;
    if (op.mode === "exclusive") exclusiveCount += 1;
    else sharedCount += 1;
  }
  return { sharedCount, exclusiveCount };
}

export function hairline(): number {
  return Platform.OS === "web" ? 1 / Math.max(1, PixelRatio.get()) : StyleSheet.hairlineWidth;
}

function parseRgb(color: string): [number, number, number] | null {
  const value = color.trim();
  const hex6 = /^#([0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex6) {
    return [Number.parseInt(hex6.slice(0, 2), 16), Number.parseInt(hex6.slice(2, 4), 16), Number.parseInt(hex6.slice(4, 6), 16)];
  }
  const hex3 = /^#([0-9a-f]{3})$/i.exec(value)?.[1];
  if (hex3) {
    return [Number.parseInt(hex3[0] + hex3[0], 16), Number.parseInt(hex3[1] + hex3[1], 16), Number.parseInt(hex3[2] + hex3[2], 16)];
  }
  const rgb = /^rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)/i.exec(value);
  return rgb ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : null;
}

function mix(from: string, to: string, amount: number): string {
  const a = parseRgb(from);
  const b = parseRgb(to);
  if (!a || !b) return from;
  const t = Math.max(0, Math.min(1, amount));
  const c = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
  return `#${c(a[0] + (b[0] - a[0]) * t)}${c(a[1] + (b[1] - a[1]) * t)}${c(a[2] + (b[2] - a[2]) * t)}`;
}

export interface MissionPalette {
  page: string;
  lane: string;
  laneBorder: string;
  card: string;
  cardSelected: string;
  cardSelectedBorder: string;
  cardBorder: string;
  pillBg: string;
  pillBorder: string;
  accentSoft: string;
  accentBorder: string;
  warningSoft: string;
  warningBorder: string;
  dangerSoft: string;
  dangerBorder: string;
  successSoft: string;
  successBorder: string;
  controlHover: string;
  sidebarBg: string;
}

export function buildPalette(colors: Colors): MissionPalette {
  const rgb = parseRgb(colors.surface0);
  const isDark = rgb ? (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255 < 0.5 : false;
  const page = colors.surface0;
  const lane = isDark ? colors.surface1 : mix(colors.surface1, colors.surface2, 0.55);
  const card = isDark ? colors.surface2 : colors.surface0;
  return {
    page,
    lane,
    laneBorder: mix(colors.border, lane, isDark ? 0.25 : 0.4),
    card,
    cardSelected: mix(card, colors.accent, isDark ? 0.12 : 0.07),
    cardSelectedBorder: mix(colors.border, colors.accent, 0.55),
    cardBorder: colors.border,
    pillBg: mix(card, colors.foreground, isDark ? 0.07 : 0.04),
    pillBorder: mix(colors.border, colors.foreground, isDark ? 0.12 : 0.06),
    accentSoft: mix(page, colors.accent, isDark ? 0.16 : 0.1),
    accentBorder: mix(colors.border, colors.accent, 0.45),
    warningSoft: mix(page, colors.statusWarning, isDark ? 0.16 : 0.1),
    warningBorder: mix(colors.border, colors.statusWarning, 0.45),
    dangerSoft: mix(page, colors.statusDanger, isDark ? 0.16 : 0.1),
    dangerBorder: mix(colors.border, colors.statusDanger, 0.45),
    successSoft: mix(page, colors.statusSuccess, isDark ? 0.16 : 0.1),
    successBorder: mix(colors.border, colors.statusSuccess, 0.45),
    controlHover: mix(page, colors.foreground, isDark ? 0.08 : 0.05),
    sidebarBg: isDark ? colors.surface1 : colors.surface0,
  };
}

export function statusColor(status: GoalStatus, colors: Colors): string {
  if (status === "done") return colors.statusSuccess;
  if (status === "blocked" || status === "review") return colors.statusWarning;
  if (status === "active") return colors.accent;
  return colors.foregroundMuted;
}

export function priorityColor(priority: number, colors: Colors): string {
  if (priority === 0) return colors.statusDanger;
  if (priority === 1) return colors.statusWarning;
  return colors.foregroundMuted;
}

export function laneColor(lane: LaneId, colors: Colors): string {
  if (lane === "active") return colors.accent;
  if (lane === "review") return colors.statusWarning;
  if (lane === "done") return colors.statusSuccess;
  return colors.foregroundMuted;
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 45) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay}天前`;
  return new Date(ts).toLocaleDateString();
}
