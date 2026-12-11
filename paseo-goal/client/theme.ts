import { PixelRatio, Platform, StyleSheet } from "react-native";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import type { GoalStatus, LiveSession, RecoveryMode } from "../shared/contracts";
import type { HealthLevel } from "../shared/health";
import { addDaysDeadline } from "../shared/deadline";
import { hasActiveBackgroundWork, hasHealthyNativeHeartbeat } from "../shared/native-heartbeat.ts";

export type Colors = PluginScreenProps["theme"]["colors"];

export const STATUS_ORDER: readonly GoalStatus[] = ["todo", "in_progress", "in_review", "done"];

export const STATUS_META: Record<GoalStatus, { label: string; short: string }> = {
  todo: { label: "待启动", short: "待启动" },
  in_progress: { label: "推进中", short: "推进中" },
  in_review: { label: "待人审", short: "待人审" },
  done: { label: "已完成", short: "已完成" },
};

export const RECOVERY_MODE_META: Record<RecoveryMode, { label: string; desc: string }> = {
  retry_errors: { label: "报错自动重试", desc: "临时报错自动恢复（最多2次），停住/送人审立即通知" },
  auto_continue: { label: "停住自动轻推", desc: "未完成就停住时自动轻推1~2次，熔断后通知人类" },
  notify_only: { label: "仅提醒人类", desc: "不自动恢复会话，在 Inbox 显示待处理事项；系统提醒遵循通知设置" },
};

export type ColumnId = "labels" | "progress" | "session" | "due" | "health" | "deps" | "activeDur" | "elapsedDur";

export interface ColumnDef {
  id: ColumnId;
  label: string;
  hint: string;
  width: number;
  align: "left" | "right";
  defaultOn: boolean;
}

export const COLUMN_DEFS: readonly ColumnDef[] = [
  { id: "labels", label: "标签", hint: "自定义标签分类", width: 124, align: "left", defaultOn: true },
  { id: "progress", label: "进展", hint: "进度条 + 今日标尺", width: 112, align: "left", defaultOn: true },
  { id: "session", label: "活跃会话", hint: "实时推进 / 待审批", width: 108, align: "left", defaultOn: true },
  { id: "due", label: "截止时间", hint: "小时级倒计时 / 逾期", width: 112, align: "right", defaultOn: true },
  { id: "health", label: "健康判定", hint: "综合文字结论", width: 130, align: "left", defaultOn: false },
  { id: "deps", label: "依赖状态", hint: "前置 / 上游风险", width: 92, align: "left", defaultOn: false },
  { id: "activeDur", label: "推进耗时", hint: "活跃累计（含子）", width: 74, align: "right", defaultOn: false },
  { id: "elapsedDur", label: "总历时", hint: "启动至今跨度", width: 70, align: "right", defaultOn: false },
];

export type VisibleColumns = Record<ColumnId, boolean>;

const STORAGE_KEY = "paseo_goal_visible_cols_v1";

export function defaultVisibleColumns(): VisibleColumns {
  const out = {} as VisibleColumns;
  for (const col of COLUMN_DEFS) out[col.id] = col.defaultOn;
  return out;
}

export function loadSavedColumns(): VisibleColumns {
  const base = defaultVisibleColumns();
  try {
    const ls = (globalThis as { localStorage?: { getItem(k: string): string | null } }).localStorage;
    const raw = ls?.getItem(STORAGE_KEY);
    if (!raw) return base;
    const parsed = JSON.parse(raw) as Partial<Record<ColumnId, unknown>>;
    for (const col of COLUMN_DEFS) {
      if (typeof parsed[col.id] === "boolean") base[col.id] = parsed[col.id] as boolean;
    }
  } catch {
    // Ignore unavailable storage on native targets
  }
  return base;
}

export function saveColumns(cols: VisibleColumns): void {
  try {
    const ls = (globalThis as { localStorage?: { setItem(k: string, v: string): void } }).localStorage;
    ls?.setItem(STORAGE_KEY, JSON.stringify(cols));
  } catch {
    // Ignore
  }
}

export function healthColor(level: HealthLevel, colors: Colors): string {
  if (level === "blocker") return colors.statusDanger;
  if (level === "risk") return colors.statusWarning;
  if (level === "on_track" || level === "done") return colors.statusSuccess;
  return colors.foregroundMuted;
}

export function statusColor(status: GoalStatus, colors: Colors): string {
  if (status === "done") return colors.statusSuccess;
  if (status === "in_review") return colors.statusWarning;
  if (status === "in_progress") return colors.accent;
  return colors.foregroundMuted;
}

export function labelStyle(
  label: string,
  colors: Colors,
  palette: GoalPalette,
): { bg: string; border: string; text: string } {
  let hash = 0;
  const key = label.trim().toLowerCase();
  for (let i = 0; i < key.length; i++) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  const tones = [
    { bg: palette.accentSoft, border: palette.accentBorder, text: colors.accent },
    { bg: palette.warningSoft, border: palette.warningBorder, text: colors.statusWarning },
    { bg: palette.successSoft, border: palette.successBorder, text: colors.statusSuccess },
    { bg: palette.dangerSoft, border: palette.dangerBorder, text: colors.statusDanger },
    { bg: palette.elevated, border: palette.borderStrong, text: colors.foreground },
  ];
  return tones[hash % tones.length];
}

export function sessionVisual(
  live: LiveSession | undefined,
  colors: Colors,
): { label: string; color: string; running: boolean; permission: boolean; offline: boolean } {
  if (!live || !live.hostOnline) {
    return { label: live && !live.hostOnline ? "主机离线" : "离线", color: colors.foregroundMuted, running: false, permission: false, offline: true };
  }
  if (live.attentionReason === "permission") {
    return { label: "待审批", color: colors.statusWarning, running: false, permission: true, offline: false };
  }
  if (live.status === "running" || live.status === "initializing") {
    return { label: "推进中", color: colors.statusSuccess, running: true, permission: false, offline: false };
  }
  if (live.computationActive) {
    return { label: "后台计算中", color: colors.statusSuccess, running: true, permission: false, offline: false };
  }
  if (live.status === "error" || live.attentionReason === "error") {
    return { label: "异常", color: colors.statusDanger, running: false, permission: false, offline: false };
  }
  if (live.status === "closed") {
    return { label: "已关闭", color: colors.foregroundMuted, running: false, permission: false, offline: false };
  }
  if (hasActiveBackgroundWork(live)) {
    return { label: "后台任务中", color: colors.statusSuccess, running: true, permission: false, offline: false };
  }
  if (hasHealthyNativeHeartbeat(live)) {
    return { label: "心跳等待中", color: colors.statusSuccess, running: true, permission: false, offline: false };
  }
  return { label: "空闲", color: colors.foregroundMuted, running: false, permission: false, offline: false };
}

export function dueDatePresets(nowMs = Date.now(), existing?: string | null): { label: string; value: string }[] {
  return [
    { label: "今天", value: addDaysDeadline(0, nowMs, existing) },
    { label: "明天", value: addDaysDeadline(1, nowMs, existing) },
    { label: "+2天", value: addDaysDeadline(2, nowMs, existing) },
    { label: "+5天", value: addDaysDeadline(5, nowMs, existing) },
    { label: "+7天", value: addDaysDeadline(7, nowMs, existing) },
  ];
}

export function hairline(): number {
  return Platform.OS === "web" ? 1 / Math.max(1, PixelRatio.get()) : StyleSheet.hairlineWidth;
}

function parseRgb(color: string): [number, number, number] | null {
  const value = color.trim();
  const hex6 = /^#([0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex6) {
    return [
      Number.parseInt(hex6.slice(0, 2), 16),
      Number.parseInt(hex6.slice(2, 4), 16),
      Number.parseInt(hex6.slice(4, 6), 16),
    ];
  }
  const hex3 = /^#([0-9a-f]{3})$/i.exec(value)?.[1];
  if (hex3) {
    return [
      Number.parseInt(hex3[0] + hex3[0], 16),
      Number.parseInt(hex3[1] + hex3[1], 16),
      Number.parseInt(hex3[2] + hex3[2], 16),
    ];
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

export interface GoalPalette {
  isDark: boolean;
  canvas: string;
  surface: string;
  subtle: string;
  groupBg: string;
  elevated: string;
  hover: string;
  active: string;
  selected: string;
  selectedBorder: string;
  textMuted: string;
  border: string;
  borderStrong: string;
  accentSoft: string;
  accentBorder: string;
  successSoft: string;
  successBorder: string;
  warningSoft: string;
  warningBorder: string;
  dangerSoft: string;
  dangerBorder: string;
}

export function buildPalette(colors: Colors): GoalPalette {
  const rgb = parseRgb(colors.surface0);
  const isDark = rgb ? (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255 < 0.5 : true;
  const canvas = colors.surface0;
  const surface = isDark ? colors.surface1 : colors.surface0;
  const elevated = isDark ? colors.surface2 : mix(colors.surface1, colors.surface2, 0.55);
  return {
    isDark,
    canvas,
    surface,
    subtle: mix(surface, colors.foreground, isDark ? 0.04 : 0.028),
    groupBg: mix(surface, colors.foreground, isDark ? 0.03 : 0.024),
    elevated,
    hover: mix(surface, colors.foreground, isDark ? 0.05 : 0.035),
    active: mix(surface, colors.foreground, isDark ? 0.09 : 0.055),
    selected: mix(surface, colors.accent, isDark ? 0.14 : 0.08),
    selectedBorder: mix(colors.border, colors.accent, 0.55),
    textMuted: mix(colors.foregroundMuted, surface, isDark ? 0.22 : 0.2),
    border: colors.border,
    borderStrong: mix(colors.border, colors.foreground, isDark ? 0.12 : 0.08),
    accentSoft: mix(canvas, colors.accent, isDark ? 0.16 : 0.1),
    accentBorder: mix(colors.border, colors.accent, 0.45),
    successSoft: mix(canvas, colors.statusSuccess, isDark ? 0.14 : 0.09),
    successBorder: mix(colors.border, colors.statusSuccess, 0.42),
    warningSoft: mix(canvas, colors.statusWarning, isDark ? 0.15 : 0.1),
    warningBorder: mix(colors.border, colors.statusWarning, 0.45),
    dangerSoft: mix(canvas, colors.statusDanger, isDark ? 0.15 : 0.09),
    dangerBorder: mix(colors.border, colors.statusDanger, 0.45),
  };
}

export function labelDotColor(label: string, colors: Colors): string {
  const key = label.trim().toLowerCase();
  if (key.includes("紧急") || key === "p0" || key.includes("blocker") || key.includes("bug")) {
    return colors.statusDanger;
  }
  if (key.includes("gpu") || key.includes("perf") || key.includes("eval")) {
    return colors.statusSuccess;
  }
  if (key.includes("doc") || key.includes("文档")) {
    return colors.foregroundMuted;
  }
  const palette = [colors.accent, colors.statusSuccess, colors.statusWarning, colors.statusDanger, colors.foregroundMuted];
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  return palette[hash % palette.length];
}

export function formatShortRelativeTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return iso;
  const diffMs = nowMs - ts;
  if (diffMs >= 0 && diffMs < 60_000) return "刚刚";
  if (diffMs >= 0 && diffMs < 3600_000) return `${Math.floor(diffMs / 60_000)}m`;
  if (diffMs >= 0 && diffMs < 86_400_000) return `${Math.floor(diffMs / 3600_000)}h`;
  const d = new Date(ts);
  return `${d.getMonth() + 1}/${d.getDate()}`;
}
