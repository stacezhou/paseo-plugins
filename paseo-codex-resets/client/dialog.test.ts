import assert from "node:assert/strict";
import { it, type TestContext } from "node:test";
import { openResetDialog, type ResetHost } from "./dialog.ts";

// Minimal in-memory DOM. Every RPC is mocked; no browser or live redemption is involved.
class Element {
  tagName: string;
  children: Element[] = [];
  parent: Element | null = null;
  attributes = new Map<string, string>();
  dataset: Record<string, string> = {};
  id = "";
  value = "";
  type = "";
  disabled = false;
  isConnected = true;
  textContent: string | null = "";
  listeners = new Map<string, (() => void)[]>();
  constructor(tagName: string) { this.tagName = tagName; }
  setAttribute(name: string, value: string) { this.attributes.set(name, value); }
  append(...elements: Element[]) { for (const child of elements) { child.parent = this; this.children.push(child); } }
  replaceChildren(...elements: Element[]) { this.children = []; this.append(...elements); }
  addEventListener(type: string, callback: () => void) { this.listeners.set(type, [...this.listeners.get(type) ?? [], callback]); }
  click() { if (!this.disabled) for (const callback of this.listeners.get("click") ?? []) callback(); }
  remove() { this.isConnected = false; if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); }
  focus() {}
  showModal() {}
  querySelector() { return this.all().find((child) => child.dataset.resetRequery); }
  all(): Element[] { return this.children.flatMap((child) => [child, ...child.all()]); }
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

function harness(t: TestContext, consume: (input: Record<string, unknown>) => Promise<unknown>, cards = [
  { id: "card-1", title: "Test reset", expiresAt: "2099-01-01T00:00:00.000Z" as string | null, canRedeem: true },
]) {
  const saved = ["document", "HTMLElement", "fetch"].map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  const body = new Element("body");
  Object.defineProperty(globalThis, "document", { configurable: true, value: { body, activeElement: null, createElement: (tag: string) => new Element(tag) } });
  Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: Element });
  Object.defineProperty(globalThis, "fetch", { configurable: true, value: () => { throw new Error("Live network forbidden in redemption tests"); } });
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  let lists = 0;
  const calls: Record<string, unknown>[] = [];
  const host: ResetHost = {
    serverId: "host-a", label: "Test host",
    client: { rpc: async (contract: { name: string }, input: Record<string, unknown>) => {
      if (contract.name === "codex-resets.list") {
        lists++;
        return { accounts: [{ key: "account-1", label: "test@example.test", availableCount: cards.length, cards }] };
      }
      assert.equal(contract.name, "codex-resets.consume");
      calls.push(input);
      return consume(input);
    } } as ResetHost["client"],
  };
  function button(text: string) {
    const element = body.all().find((item) => item.tagName === "button" && item.textContent === text);
    assert.ok(element, `Expected button: ${text}`);
    return element;
  }
  return { body, host, calls, button, lists: () => lists };
}

it("opening the earliest-card confirmation and cancelling never redeem a card", async (t) => {
  const h = harness(t, async () => { throw new Error("Must not redeem"); });
  openResetDialog(h.host, "account-1", new Map(), () => {});
  await flush();
  assert.equal(h.lists(), 1);
  assert.ok(h.body.all().some((element) => element.textContent?.includes("将使用最早到期的重置卡")));
  assert.equal(h.body.all().some((element) => element.tagName === "select"), false);
  assert.equal(h.body.all().some((element) => element.textContent?.includes("test@example.test")), false);
  assert.equal(h.calls.length, 0);
  h.button("取消").click();
  assert.equal(h.calls.length, 0);
  assert.equal(h.body.children.length, 0);
});

it("only explicit final confirmation invokes a mocked redemption and blocks repeated clicks", async (t) => {
  let finish!: (value: unknown) => void;
  const h = harness(t, () => new Promise((resolve) => { finish = resolve; }));
  let changed = 0;
  const dispose = openResetDialog(h.host, "account-1", new Map(), () => { changed++; });
  await flush();
  const confirm = h.button("确认使用 1 张");
  confirm.click();
  confirm.click();
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.accountKey, "account-1");
  assert.equal(h.calls[0]?.creditId, "card-1");
  assert.equal(h.button("关闭").disabled, true);
  finish({ code: "reset", windowsReset: 2 });
  await flush();
  assert.equal(changed, 1);
  assert.equal(h.lists(), 2);
  assert.equal(h.body.all().some((element) => element.textContent === "确认使用 1 张"), false);
  dispose();
});

it("uncertain errors preserve the exact request ID across retries and dialog reopening", async (t) => {
  const h = harness(t, async () => { throw new Error("Mock network failure"); });
  const attempts = new Map<string, string>();
  const first = openResetDialog(h.host, "account-1", attempts, () => {});
  await flush();
  h.button("确认使用 1 张").click();
  await flush();
  assert.ok(h.body.all().some((element) => element.textContent?.includes("Mock network failure")));
  h.button("确认使用 1 张").click();
  await flush();
  first();
  const second = openResetDialog(h.host, "account-1", attempts, () => {});
  await flush();
  h.button("确认使用 1 张").click();
  await flush();
  assert.equal(h.calls.length, 3);
  assert.equal(h.calls[0]?.idempotencyKey, h.calls[1]?.idempotencyKey);
  assert.equal(h.calls[1]?.idempotencyKey, h.calls[2]?.idempotencyKey);
  second();
});

it("does not offer an action when the requested account has changed", async (t) => {
  const h = harness(t, async () => { throw new Error("Must not redeem"); });
  const dispose = openResetDialog(h.host, "old-account", new Map(), () => {});
  await flush();
  assert.ok(h.body.all().some((element) => element.textContent?.includes("账号登录已变更")));
  assert.equal(h.calls.length, 0);
  assert.equal(h.body.all().some((element) => element.textContent === "确认使用 1 张"), false);
  dispose();
});

it("automatically targets the earliest redeemable card even when the list is unsorted", async (t) => {
  const h = harness(t, async () => ({ code: "reset", windowsReset: 1 }), [
    { id: "forever", title: "Full reset", expiresAt: null, canRedeem: true },
    { id: "late", title: "Full reset", expiresAt: "2099-12-26T00:00:00Z", canRedeem: true },
    { id: "unsupported", title: "Full reset", expiresAt: "2099-12-01T00:00:00Z", canRedeem: false },
    { id: "soon", title: "Full reset", expiresAt: "2099-12-13T00:00:00Z", canRedeem: true },
  ]);
  const dispose = openResetDialog(h.host, "account-1", new Map(), () => {});
  await flush();
  assert.equal(h.calls.length, 0);
  h.button("确认使用 1 张").click();
  await flush();
  assert.equal(h.calls[0]?.creditId, "soon");
  dispose();
});

it("does not offer confirmation when no cards are available", async (t) => {
  const h = harness(t, async () => { throw new Error("Must not redeem"); }, []);
  const dispose = openResetDialog(h.host, "account-1", new Map(), () => {});
  await flush();
  assert.equal(h.calls.length, 0);
  assert.equal(h.body.all().some((element) => element.textContent === "确认使用 1 张"), false);
  dispose();
});
