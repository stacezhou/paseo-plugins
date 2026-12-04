import type { PluginClientContext } from "@getpaseo/plugin/client";
import { consumeResetRpc, listResetsRpc, type ResetAccount, type ResetCard } from "../shared/contracts.ts";
import { earliestResetCard } from "../shared/presentation.ts";

function requestId(): string {
  // randomUUID requires a secure context; getRandomValues also works on HTTP LAN hosts.
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 15) | 64;
  bytes[8] = (bytes[8]! & 63) | 128;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface ResetHost {
  client: Pick<PluginClientContext, "rpc">;
  label: string;
  serverId: string;
}

export function openResetDialog(
  host: ResetHost,
  accountKey: string | undefined,
  attempts: Map<string, string>,
  onChanged: () => void,
): () => void {
  const previousFocus = document.activeElement;
  const dialog = document.createElement("dialog");
  dialog.id = "paseo-codex-reset-dialog";
  dialog.setAttribute("aria-labelledby", "paseo-codex-reset-title");
  const style = document.createElement("style");
  style.textContent = `
    #paseo-codex-reset-dialog { color-scheme: light dark; background: Canvas; color: CanvasText;
      border: 1px solid GrayText; border-radius: 12px; padding: 24px; width: 460px;
      max-width: calc(100vw - 64px); max-height: 80vh; font: 14px/1.5 system-ui; }
    #paseo-codex-reset-dialog::backdrop { background: rgb(0 0 0 / .45); }
    #paseo-codex-reset-dialog h2 { font-size: 18px; margin: 0 0 8px; }
    #paseo-codex-reset-dialog p { margin: 8px 0; white-space: pre-wrap; overflow-wrap: anywhere; }
    #paseo-codex-reset-dialog select { width: 100%; padding: 8px; margin: 8px 0; font: inherit; }
    #paseo-codex-reset-dialog button { padding: 7px 12px; margin: 12px 8px 0 0; font: inherit; cursor: pointer; }
    #paseo-codex-reset-dialog button:disabled { cursor: default; opacity: .5; }
  `;
  dialog.append(style);
  const heading = document.createElement("h2");
  heading.id = "paseo-codex-reset-title";
  heading.textContent = "使用 Codex 重置卡";
  dialog.append(heading);
  const hostLabel = document.createElement("p");
  hostLabel.textContent = `主机：${host.label}`;
  dialog.append(hostLabel);
  const content = document.createElement("div");
  const status = document.createElement("p");
  status.setAttribute("role", "status");
  const close = document.createElement("button");
  close.textContent = "关闭";
  close.type = "button";
  dialog.append(content, status, close);
  let busy = false;
  let disposed = false;

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    dialog.remove();
    if (previousFocus instanceof HTMLElement && previousFocus.isConnected) previousFocus.focus();
  };
  close.addEventListener("click", () => { if (!busy) dispose(); });
  dialog.addEventListener("cancel", (event) => { event.preventDefault(); if (!busy) dispose(); });

  function button(label: string, action: () => void) {
    const element = document.createElement("button");
    element.type = "button";
    element.textContent = label;
    element.addEventListener("click", action);
    return element;
  }

  function expiration(card: ResetCard): string {
    return card.expiresAt === null ? "无过期时间" : new Date(card.expiresAt).toLocaleString("zh-CN", {
      year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
  }

  function selectCard(account: ResetAccount) {
    content.replaceChildren();
    if (account.error) {
      const error = document.createElement("p");
      error.textContent = account.error;
      content.append(error, button("重新查询", () => void load()));
      return;
    }
    const card = earliestResetCard(account.cards);
    if (card && account.availableCount !== 0) {
      confirmCard(account, card);
      return;
    }
    const empty = document.createElement("p");
    empty.textContent = account.availableCount === 0 ? "当前没有可用重置卡。"
      : account.cards.length ? "当前没有可使用的重置卡。"
      : "到期详情暂不可用，请稍后重新查询。";
    content.append(empty, button("刷新", () => void load()));
  }

  function confirmCard(account: ResetAccount, card: ResetCard) {
    content.replaceChildren();
    const confirmation = document.createElement("p");
    confirmation.textContent = `过期时间：${expiration(card)}\n\n将使用最早到期的重置卡，恢复其覆盖的额度。`;
    close.hidden = true;
    const back = button("取消", dispose);
    const confirm = button("确认使用 1 张", () => {
      if (busy || disposed) return;
      busy = true;
      confirm.disabled = back.disabled = close.disabled = true;
      status.textContent = "正在使用重置卡…";
      const attemptKey = JSON.stringify([host.serverId, account.key, card.id]);
      const idempotencyKey = attempts.get(attemptKey) ?? requestId();
      attempts.set(attemptKey, idempotencyKey);
      void host.client.rpc(consumeResetRpc, { accountKey: account.key, creditId: card.id, idempotencyKey }).then(async (result) => {
        attempts.delete(attemptKey);
        if (disposed) return;
        status.textContent = {
          reset: "重置成功，正在刷新使用情况。",
          nothing_to_reset: "当前额度无需重置，未消耗重置卡。",
          no_credit: "此卡片已不可用，正在刷新列表。",
          already_redeemed: "此卡片已使用，正在刷新列表。",
        }[result.code];
        onChanged();
        busy = false;
        close.disabled = false;
        close.hidden = false;
        // Keep the result on screen: a double-click must never confirm the next card.
        content.replaceChildren();
        await host.client.rpc(listResetsRpc, {}).catch(() => {});
      }).catch((error: unknown) => {
        if (disposed) return;
        busy = false;
        confirm.disabled = back.disabled = close.disabled = false;
        // Keep the same idempotency key after uncertain network failures, including reopen/retry.
        const message = error instanceof Error ? error.message : "未能确认使用结果。";
        status.textContent = `${message}\n可刷新查询最新状态；若重试同一张卡，将沿用同一请求编号。`;
        if (!content.querySelector("[data-reset-requery]")) {
          const requery = button("刷新状态", () => void load());
          requery.dataset.resetRequery = "true";
          content.append(requery);
        }
      });
    });
    content.append(confirmation, confirm, back);
  }

  async function load() {
    if (busy || disposed) return;
    close.hidden = false;
    content.textContent = "正在查询重置卡…";
    try {
      const { accounts } = await host.client.rpc(listResetsRpc, {});
      if (disposed) return;
      content.replaceChildren();
      const selected = accounts.find((account) => account.key === accountKey);
      if (selected) selectCard(selected);
      else if (accountKey) content.textContent = "此账号登录已变更，请刷新使用情况后重试。";
      else if (accounts.length === 1) selectCard(accounts[0]!);
      else if (!accounts.length) content.textContent = "未找到本机 Codex 登录，请先运行 codex login。";
      else for (const account of accounts) {
        content.append(button(`${account.label} · ${account.availableCount ?? "?"} 张`, () => selectCard(account)));
      }
    } catch {
      if (disposed) return;
      content.textContent = "查询失败，请检查 Codex 登录及网络连接。";
      content.append(button("重试查询", () => void load()));
    }
  }

  document.body.append(dialog);
  dialog.showModal();
  close.focus();
  void load();
  return dispose;
}
