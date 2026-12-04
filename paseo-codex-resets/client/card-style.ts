import { expirationText } from "../shared/presentation.ts";
import type { CardContext } from "./usage-card.ts";

/** Keep the host header and refresh control; only compact our own detail rows. */
export function styleResetCard(card: HTMLElement, context: CardContext, now = Date.now()): void {
  const details = context.details;
  if (!details) return;
  const body = card.children[1];
  if (!body || body.children.length !== details.length) return;
  card.style.gap = "10px";
  details.forEach((detail, index) => {
    const row = body.children[index];
    const label = row?.children[0];
    const value = row?.children[1];
    if (!(row instanceof HTMLElement) || !label || !value) return;
    const rawExpiry = /^reset_\d+_(.+)$/.exec(detail.id)?.[1];
    if (!rawExpiry) return;
    const text = expirationText(rawExpiry === "never" ? null : rawExpiry, now);
    row.style.justifyContent = "flex-start";
    row.style.alignItems = "baseline";
    row.style.gap = "6px";
    if (label.textContent !== text.label) label.textContent = text.label;
    const countdown = text.value ? `· ${text.value}` : "";
    if (value.textContent !== countdown) value.textContent = countdown;
    const color = text.tone === "danger" ? "#dc2626" : text.tone === "warning" ? "#c77710" : "";
    (value as HTMLElement).style.color = color;
    (value as HTMLElement).style.opacity = color ? "1" : "0.65";
  });
}
