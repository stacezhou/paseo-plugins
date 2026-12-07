export const PANE_HANDLE_WIDTH = 8;
export const MIN_PANE_WIDTHS = { list: 360, detail: 360, inbox: 240 };
export const MAX_INBOX_WIDTH = 420;
export const DEFAULT_PANE_SIZES = { list: 0.44, detail: 0.34, inbox: 0.22 };
export type PaneSizes = typeof DEFAULT_PANE_SIZES;
// Boundaries are named for their outer pane: Inbox on the left, list on the right.
export type PaneBoundary = "list" | "inbox";
const STORAGE_KEY = "paseo-goal:pane-sizes:v1";
const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

export function loadPaneSizes(): PaneSizes {
  try {
    const storage = (globalThis as { localStorage?: { getItem(key: string): string | null } }).localStorage;
    const sizes = JSON.parse(storage?.getItem(STORAGE_KEY) ?? "null") as PaneSizes | null;
    if (sizes && [sizes.list, sizes.detail, sizes.inbox].every((value) => typeof value === "number" && Number.isFinite(value) && value > 0)) {
      const total = sizes.list + sizes.detail + sizes.inbox;
      if (Number.isFinite(total)) return { list: sizes.list / total, detail: sizes.detail / total, inbox: sizes.inbox / total };
    }
  } catch {
    // Storage is optional on native targets and in private browsing.
  }
  return { ...DEFAULT_PANE_SIZES };
}

export function savePaneSizes(sizes: PaneSizes): void {
  try {
    const storage = (globalThis as { localStorage?: { setItem(key: string, value: string): void } }).localStorage;
    storage?.setItem(STORAGE_KEY, JSON.stringify(sizes));
  } catch {
    // Keep resizing available even when storage is unavailable.
  }
}

// Called only for the wide layout, where all minimum widths fit.
export function resolvePaneWidths(total: number, sizes: PaneSizes, showDetail: boolean): PaneSizes {
  const inbox = clamp(total * sizes.inbox, MIN_PANE_WIDTHS.inbox, Math.min(MAX_INBOX_WIDTH, total - MIN_PANE_WIDTHS.list - (showDetail ? MIN_PANE_WIDTHS.detail : 0)));
  const list = showDetail ? clamp(total * sizes.list, MIN_PANE_WIDTHS.list, total - inbox - MIN_PANE_WIDTHS.detail) : total - inbox;
  return { list, detail: showDetail ? total - inbox - list : 0, inbox };
}

export function resizePanes(total: number, sizes: PaneSizes, showDetail: boolean, boundary: PaneBoundary, delta: number): PaneSizes {
  const widths = resolvePaneWidths(total, sizes, showDetail);
  if (boundary === "list" && showDetail) {
    const list = clamp(widths.list - delta, MIN_PANE_WIDTHS.list, total - widths.inbox - MIN_PANE_WIDTHS.detail);
    return { list: list / total, detail: (total - widths.inbox - list) / total, inbox: widths.inbox / total };
  }
  const inbox = clamp(widths.inbox + delta, MIN_PANE_WIDTHS.inbox, Math.min(MAX_INBOX_WIDTH, total - widths.list - MIN_PANE_WIDTHS.detail));
  if (showDetail) return { list: widths.list / total, detail: (total - widths.list - inbox) / total, inbox: inbox / total };
  // Preserve the list/detail split while the detail column is hidden.
  const hiddenInbox = clamp(widths.inbox + delta, MIN_PANE_WIDTHS.inbox, Math.min(MAX_INBOX_WIDTH, total - MIN_PANE_WIDTHS.list));
  const remaining = 1 - hiddenInbox / total;
  return { list: remaining * sizes.list / (sizes.list + sizes.detail), detail: remaining * sizes.detail / (sizes.list + sizes.detail), inbox: hiddenInbox / total };
}
