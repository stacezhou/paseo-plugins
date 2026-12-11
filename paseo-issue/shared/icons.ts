import type { GoalStatus } from "./contracts.ts";

export function buildStatusSvg(status: GoalStatus, doneCheckColor = "#ffffff"): string {
  switch (status) {
    case "done":
      return `<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.5" fill="currentColor"/><path d="M5.2 8.2L7.1 10.1L11 6" stroke="${doneCheckColor}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
    case "in_review":
      return `<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/><path d="M8 3.6A4.4 4.4 0 1 1 3.6 8H8V3.6Z" fill="currentColor"/></svg>`;
    case "in_progress":
      return `<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/><path d="M8 3.6A4.4 4.4 0 0 1 8 12.4V3.6Z" fill="currentColor"/></svg>`;
    default:
      return `<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="6.2" stroke="currentColor" stroke-width="1.5"/></svg>`;
  }
}

export const PROVIDER_SVG: Record<"claude" | "codex" | "gemini" | "other", string> = {
  codex: `<svg viewBox="0 0 16 16" fill="none"><path d="M8 2.2a2.6 2.6 0 0 1 2.3 1.4 2.6 2.6 0 0 1 3.4 2.4 2.6 2.6 0 0 1-.2 3.8 2.6 2.6 0 0 1-1.9 3.5 2.6 2.6 0 0 1-3.6.5 2.6 2.6 0 0 1-3.6-.5 2.6 2.6 0 0 1-1.9-3.5 2.6 2.6 0 0 1-.2-3.8 2.6 2.6 0 0 1 3.4-2.4A2.6 2.6 0 0 1 8 2.2Z" stroke="currentColor" stroke-width="1.25"/><circle cx="8" cy="8" r="1.9" stroke="currentColor" stroke-width="1.2"/><path d="M8 2.2v3.9M12.9 5.2L9.6 7.1M12.9 10.8L9.6 8.9M8 13.8V9.9M3.1 10.8l3.3-1.9M3.1 5.2l3.3 1.9" stroke="currentColor" stroke-width="1.05" stroke-linecap="round"/></svg>`,
  claude: `<svg viewBox="0 0 16 16" fill="none"><path d="M8 2v12M2 8h12M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="8" r="1.4" fill="currentColor"/></svg>`,
  gemini: `<svg viewBox="0 0 16 16" fill="none"><path d="M8 1.6L9.6 6.4L14.4 8L9.6 9.6L8 14.4L6.4 9.6L1.6 8L6.4 6.4L8 1.6Z" fill="currentColor"/></svg>`,
  other: `<svg viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="5" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="1.8" fill="currentColor"/></svg>`,
};
