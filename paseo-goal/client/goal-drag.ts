import type { Goal, GoalPatch } from "../shared/contracts.ts";
import { wouldCreateDepCycle, wouldCreateParentCycle } from "../shared/health.ts";
import { goalOwner } from "./fleet-store.ts";

export type GoalDropResult =
  | { kind: "change"; patch: GoalPatch; message: string }
  | { kind: "noop"; message: string }
  | { kind: "invalid"; message: string };

/** Resolve a drop using the latest snapshot; the dragged goal owns either relationship. */
export function resolveGoalDrop(
  goals: readonly Goal[],
  sourceId: string,
  targetId: string | null,
  dependency: boolean,
): GoalDropResult {
  const source = goals.find((g) => g.id === sourceId);
  const target = targetId === null ? null : goals.find((g) => g.id === targetId);
  if (!source || (targetId !== null && !target)) return { kind: "invalid", message: "目标已不存在，请刷新后重试" };
  if (source.archivedAt || target?.archivedAt) return { kind: "invalid", message: "已归档目标不能调整关系" };
  if (target && goalOwner(source.id).hostId !== goalOwner(target.id).hostId) return { kind: "invalid", message: "父子目标和依赖必须属于同一主机" };
  if (sourceId === targetId) return { kind: "invalid", message: "不能将目标拖到自身" };

  if (dependency) {
    if (!target) return { kind: "invalid", message: "建立依赖时，请按住 Ctrl 拖到另一个目标" };
    if (source.dependencies.includes(target.id)) return { kind: "noop", message: "该依赖关系已存在" };
    if (wouldCreateDepCycle(goals, source.id, target.id)) return { kind: "invalid", message: "无法建立依赖：会形成循环依赖" };
    if (source.dependencies.length >= 100) return { kind: "invalid", message: "每个目标最多支持 100 个前置依赖" };
    return {
      kind: "change",
      patch: { id: source.id, dependencies: [...source.dependencies, target.id] },
      message: `已建立「${source.title}」依赖「${target.title}」`,
    };
  }

  if (wouldCreateParentCycle(goals, source.id, targetId)) return { kind: "invalid", message: "无法移动：不能把目标放入自己的子目标" };
  if (source.parentId === targetId) return { kind: "noop", message: target ? "目标已在该父目标下" : "目标已在顶层" };
  return {
    kind: "change",
    patch: { id: source.id, parentId: targetId },
    message: target ? `已将「${source.title}」移入「${target.title}」` : `已将「${source.title}」移到顶层`,
  };
}
