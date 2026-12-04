import type { PluginClientContext } from "@getpaseo/plugin/client";
import { openResetDialog, type ResetHost } from "./client/dialog.ts";
import { inspectUsageCard, SOURCE_ID } from "./client/usage-card.ts";
import { styleResetCard } from "./client/card-style.ts";

interface Manager {
  registrations: number;
  hosts: Map<string, ResetHost>;
  attempts: Map<string, string>;
  buttons: Set<HTMLButtonElement>;
  observer: MutationObserver;
  sync(): void;
  closeDialog?: () => void;
}

const MANAGER = Symbol.for("paseo-codex-resets.client.v1");
const CARD_SELECTOR = `[data-testid^="usage-report-${SOURCE_ID}:"]`;

function manager(): Manager {
  const global = globalThis as unknown as Record<symbol, Manager | undefined>;
  if (global[MANAGER]?.registrations) return global[MANAGER]!;
  const state: Manager = {
    registrations: 0,
    hosts: new Map(), attempts: global[MANAGER]?.attempts ?? new Map(), buttons: new Set(),
    observer: new MutationObserver(() => state.sync()),
    sync() {
      for (const button of state.buttons) if (!button.isConnected) state.buttons.delete(button);
      for (const card of document.querySelectorAll<HTMLElement>(CARD_SELECTOR)) {
        const context = inspectUsageCard(card);
        if (!context || context.sourceId !== SOURCE_ID || !state.hosts.has(context.serverId)) continue;
        styleResetCard(card, context);
        if (card.querySelector("[data-codex-reset-action]")) continue;
        const button = document.createElement("button");
        button.type = "button";
        button.textContent = "使用重置卡";
        button.dataset.codexResetAction = "true";
        button.style.cssText = "align-self:flex-end;margin-top:2px;padding:5px 10px;border:0;border-radius:6px;background:rgba(127,127,127,.12);color:inherit;font:500 12px/18px system-ui;cursor:pointer";
        button.addEventListener("click", () => {
          const current = inspectUsageCard(card);
          const host = current && state.hosts.get(current.serverId);
          if (!current || current.sourceId !== SOURCE_ID || !host) return;
          state.closeDialog?.();
          state.closeDialog = openResetDialog(host, current.accountKey, state.attempts, () => {
            for (const element of document.querySelectorAll<HTMLElement>("[data-testid^='usage-report-']")) {
              const target = inspectUsageCard(element);
              if (target?.serverId === current.serverId && [SOURCE_ID, "codex"].includes(target.sourceId)) {
                element.querySelector<HTMLElement>("[data-testid='usage-refresh']")?.click();
              }
            }
          });
        });
        state.buttons.add(button);
        card.append(button);
      }
    },
  };
  global[MANAGER] = state;
  return state;
}

export default function contribute(client: PluginClientContext) {
  if (typeof document === "undefined" || typeof MutationObserver === "undefined") return () => {};
  const state = manager();
  state.registrations++;
  let stopped = false;
  let host: ResetHost | undefined;
  const removeCommand = client.addCommandCenterItem({
    id: "codex-reset-cards", title: "Codex 重置卡",
    icon: { svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 11a9 9 0 1 1 2.7 7.3M3 5v6h6"/><path d="M12 7v5l3 2"/></svg>' },
    context: "global",
    keywords: ["codex", "reset", "usage", "重置卡"],
    onSelect() {
      if (!host) return;
      state.closeDialog?.();
      state.closeDialog = openResetDialog(host, undefined, state.attempts, () => {
        for (const card of document.querySelectorAll<HTMLElement>("[data-testid^='usage-report-']")) {
          const context = inspectUsageCard(card);
          if (context?.serverId === host!.serverId && [SOURCE_ID, "codex"].includes(context.sourceId)) {
            card.querySelector<HTMLElement>("[data-testid='usage-refresh']")?.click();
          }
        }
      });
    },
  });
  void client.paseo.hosts.list().then(({ self }) => {
    if (stopped) return;
    host = { client, label: self.label, serverId: self.serverId };
    state.hosts.set(self.serverId, host);
    state.observer.observe(document.body, { childList: true, subtree: true });
    state.sync();
  }).catch(() => { /* A disconnected host must never borrow another host's RPC. */ });
  return () => {
    stopped = true;
    state.registrations--;
    removeCommand();
    if (host && state.hosts.get(host.serverId) === host) state.hosts.delete(host.serverId);
    for (const button of state.buttons) {
      const context = button.parentElement && inspectUsageCard(button.parentElement);
      if (!context || !state.hosts.has(context.serverId)) { button.remove(); state.buttons.delete(button); }
    }
    if (!state.registrations) {
      state.observer.disconnect();
      state.closeDialog?.();
      state.closeDialog = undefined;
    }
  };
}
