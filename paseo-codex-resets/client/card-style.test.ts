import assert from "node:assert/strict";
import { it } from "node:test";
import { styleResetCard } from "./card-style.ts";
import { expirationText } from "../shared/presentation.ts";

it("keeps expiry and countdown inline and preserves the native header", (t) => {
  class Element {
    children: Element[] = [];
    style: Record<string, string> = {};
    textContent = "";
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, "HTMLElement");
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: Element });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, "HTMLElement", saved);
    else Reflect.deleteProperty(globalThis, "HTMLElement");
  });
  const card = new Element();
  const header = new Element();
  header.textContent = "Codex 重置卡";
  const body = new Element();
  const row = new Element();
  row.children = [new Element(), new Element()];
  body.children = [row];
  card.children = [header, body];
  const expiry = "2026-12-12T22:24:02.205Z";
  const now = Date.parse("2026-12-04T08:00:00Z");
  const context = { serverId: "host", accountKey: "account", sourceId: "codex-reset-credits", details: [
    { id: `reset_0_${expiry}`, label: "old", value: expiry },
  ] };
  styleResetCard(card as unknown as HTMLElement, context, now);
  assert.equal(header.textContent, "Codex 重置卡");
  assert.equal(row.style.justifyContent, "flex-start");
  assert.equal(row.children[0]?.textContent, expirationText(expiry, now).label);
  assert.equal(row.children[1]?.textContent, "· 剩余8天");
  assert.equal(card.style.gap, "10px");
});
