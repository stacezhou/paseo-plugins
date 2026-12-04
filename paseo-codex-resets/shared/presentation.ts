import type { ResetCard } from "./contracts.ts";

export function expirationText(expiresAt: string | null, now: number, timeZone?: string) {
  if (expiresAt === null) return { label: "无过期时间", value: "", tone: "default" as const };
  const date = new Date(expiresAt);
  const remaining = date.getTime() - now;
  const formatter = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "numeric", day: "numeric", timeZone });
  const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
  const currentYear = formatter.formatToParts(now).find((part) => part.type === "year")?.value;
  const label = `${parts.year !== currentYear ? `${parts.year}年` : ""}${parts.month}月${parts.day}日到期`;
  const days = Math.floor(remaining / 86_400_000);
  const hours = Math.floor(remaining / 3_600_000);
  return {
    label,
    value: remaining <= 0 ? "已过期" : days >= 1 ? `剩余${days}天`
      : hours >= 1 ? `剩余${hours}小时` : "不足1小时",
    tone: remaining <= 0 ? "danger" as const : remaining <= 3 * 86_400_000 ? "warning" as const : "default" as const,
  };
}

export function earliestResetCard(cards: readonly ResetCard[]): ResetCard | undefined {
  return cards.filter((card) => card.canRedeem).reduce<ResetCard | undefined>((first, card) => {
    if (!first) return card;
    return (card.expiresAt === null ? Infinity : Date.parse(card.expiresAt))
      < (first.expiresAt === null ? Infinity : Date.parse(first.expiresAt)) ? card : first;
  }, undefined);
}
