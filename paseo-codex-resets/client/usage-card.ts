export const SOURCE_ID = "codex-reset-credits";

interface Fiber {
  return?: Fiber | null;
  alternate?: Fiber | null;
  memoizedProps?: Record<string, unknown> | null;
}

export interface CardContext {
  serverId: string;
  accountKey: string;
  sourceId: string;
  details?: { id: string; label: string; value: string }[];
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** Private desktop/web adapter. Never infer a host from an account name or DOM order. */
export function inspectUsageCard(element: {
  getAttribute(name: string): string | null;
}): CardContext | null {
  const testId = element.getAttribute("data-testid");
  if (!testId?.startsWith("usage-report-")) return null;
  const reportId = testId.slice("usage-report-".length);
  const value = element as unknown as Record<string, unknown>;
  const contexts: CardContext[] = [];
  for (const key of Object.keys(value)) {
    if (!key.startsWith("__reactFiber$") && !key.startsWith("__reactInternalInstance$")) continue;
    if (!record(value[key])) continue;
    let node: Fiber | null | undefined = value[key] as Fiber;
    for (let steps = 0; node && steps < 60; steps++, node = node.return) {
      for (const candidate of [node, node.alternate]) {
        const props = candidate?.memoizedProps;
        if (!props || !record(props.entry)) continue;
        const entry = props.entry;
        if (entry.id !== reportId || typeof props.serverId !== "string" || !props.serverId) continue;
        if (typeof entry.sourceId !== "string" || !reportId.startsWith(`${entry.sourceId}:`)) continue;
        const accountKey = reportId.slice(entry.sourceId.length + 1);
        if (!/^[A-Za-z0-9._-]{1,128}$/.test(accountKey)) continue;
        const report = record(entry.report) ? entry.report : null;
        const details = report?.status === "available" && Array.isArray(report.details)
          ? report.details.filter((detail): detail is { id: string; label: string; value: string } =>
            record(detail) && typeof detail.id === "string" && typeof detail.label === "string" && typeof detail.value === "string")
          : undefined;
        contexts.push({ serverId: props.serverId, accountKey, sourceId: entry.sourceId, ...(details ? { details } : {}) });
      }
    }
  }
  const first = contexts[0];
  if (!first || contexts.some((ctx) => ctx.serverId !== first.serverId || ctx.sourceId !== first.sourceId)) return null;
  return first;
}
