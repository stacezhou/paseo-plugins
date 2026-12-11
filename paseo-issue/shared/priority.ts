import type { GoalPriority } from "./contracts.ts";
import type { PluginSvgIcon } from "@getpaseo/plugin";

function priorityBars(active: number): PluginSvgIcon {
  const bars = [
    { x: 1, y: 9, height: 6 },
    { x: 6.5, y: 5, height: 10 },
    { x: 12, y: 1, height: 14 },
  ].map(({ x, y, height }, index) => `<rect x="${x}" y="${y}" width="3" height="${height}" rx="1"${index >= active ? ' opacity="0.3"' : ""}/>`).join("");
  return { svg: `<svg viewBox="0 0 16 16" fill="currentColor">${bars}</svg>` };
}

export const ISSUE_PRIORITIES = [
  { value: 0, label: "未设置", icon: { svg: '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="1" y="7" width="3" height="1.5" rx="0.5"/><rect x="6.5" y="7" width="3" height="1.5" rx="0.5"/><rect x="12" y="7" width="3" height="1.5" rx="0.5"/></svg>' } },
  // The two inner subpaths cut out the exclamation mark, preserving the surface in either theme.
  { value: 1, label: "紧急", icon: { svg: '<svg viewBox="0 0 16 16" fill="currentColor"><path fill-rule="evenodd" d="M3.5 1h9A2.5 2.5 0 0 1 15 3.5v9a2.5 2.5 0 0 1-2.5 2.5h-9A2.5 2.5 0 0 1 1 12.5v-9A2.5 2.5 0 0 1 3.5 1ZM7.2 4h1.6v5.5H7.2V4ZM8 10.6a.9.9 0 1 0 0 1.8.9.9 0 0 0 0-1.8Z"/></svg>' } },
  { value: 2, label: "高", icon: priorityBars(3) },
  { value: 3, label: "中", icon: priorityBars(2) },
  { value: 4, label: "低", icon: priorityBars(1) },
] as const satisfies readonly { value: GoalPriority; label: string; icon: PluginSvgIcon }[];

/** Older host snapshots and client caches can predate the priority field. */
export function getIssuePriority(value: unknown): (typeof ISSUE_PRIORITIES)[number] {
  return ISSUE_PRIORITIES.find((priority) => priority.value === value) ?? ISSUE_PRIORITIES[0];
}
