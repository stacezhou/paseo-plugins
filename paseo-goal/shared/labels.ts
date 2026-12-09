export const MAX_GOAL_LABELS = 20;
export const MAX_GOAL_LABEL_LENGTH = 32;

export function normalizeLabels(raw: readonly string[] | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const clipped = trimmed.slice(0, MAX_GOAL_LABEL_LENGTH);
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clipped);
    if (out.length >= MAX_GOAL_LABELS) break;
  }
  return out;
}

export function diffLabels(prev: readonly string[], next: readonly string[]): { added: string[]; removed: string[] } {
  const prevKeys = new Set(prev.map((item) => item.toLowerCase()));
  const nextKeys = new Set(next.map((item) => item.toLowerCase()));
  const added = next.filter((item) => !prevKeys.has(item.toLowerCase()));
  const removed = prev.filter((item) => !nextKeys.has(item.toLowerCase()));
  return { added, removed };
}

/**
 * Parses trailing or inline `#label` tokens from quick-create input.
 * Example: "修复构建缓存 #紧急 #infra" -> { title: "修复构建缓存", labels: ["紧急", "infra"] }.
 * If removing `#label` tokens would leave an empty title, preserves the raw title with no labels.
 */
export function parseQuickGoalInput(raw: string): { title: string; labels: string[] } {
  const trimmed = raw.trim();
  if (!trimmed) return { title: "", labels: [] };

  const labels: string[] = [];
  const titleParts: string[] = [];
  for (const token of trimmed.split(/\s+/)) {
    if (token.startsWith("#") && token.length > 1) {
      const candidate = token.slice(1).trim();
      if (candidate) {
        labels.push(candidate);
        continue;
      }
    }
    titleParts.push(token);
  }

  const title = titleParts.join(" ").trim();
  if (!title) return { title: trimmed, labels: [] };
  return { title, labels: normalizeLabels(labels) };
}
