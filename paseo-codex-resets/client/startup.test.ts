import assert from "node:assert/strict";
import { it } from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import contribute from "../index.client.ts";

it("registers a valid SVG icon and continues to mount the Usage card action", async (t) => {
  const globals = ["document", "MutationObserver"] as const;
  const saved = globals.map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  let attached = false;
  let removed = false;
  let disconnected = false;
  let queriedHost = false;
  let observers = 0;
  const buttons: Record<string, unknown>[] = [];
  const card = {
    getAttribute: () => "usage-report-codex-reset-credits:account-1",
    __reactFiber$test: { memoizedProps: { serverId: "host-a", entry: {
      id: "codex-reset-credits:account-1", sourceId: "codex-reset-credits",
    } } },
    querySelector: () => buttons[0] ?? null,
    append: (button: Record<string, unknown>) => { button.parentElement = card; buttons.push(button); },
  };
  const body = {};
  Object.defineProperty(globalThis, "document", { configurable: true, value: {
    body,
    querySelectorAll: () => [card],
    createElement: () => ({
      dataset: {}, style: {}, isConnected: true, addEventListener() {},
      remove() { buttons.pop(); },
    }),
  } });
  Object.defineProperty(globalThis, "MutationObserver", { configurable: true, value: class {
    constructor() { observers++; }
    observe(target: unknown) { assert.equal(target, body); attached = true; }
    disconnect() { disconnected = true; }
  } });
  t.after(() => {
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    Reflect.deleteProperty(globalThis, Symbol.for("paseo-codex-resets.client.v1"));
  });
  const client = {
    addCommandCenterItem(item: { icon: unknown }) {
      // Paseo treats strings as exact Lucide export names, so inline SVG must be { svg }.
      assert.ok(typeof item.icon === "object" && item.icon !== null);
      assert.ok("svg" in item.icon && typeof item.icon.svg === "string");
      assert.equal(findSvgIconProblem(item.icon.svg), null);
      return () => { removed = true; };
    },
    paseo: { hosts: { list: async () => {
      queriedHost = true;
      return { self: { serverId: "host-a", label: "Test host" } };
    } } },
    rpc() { throw new Error("Startup must never invoke redemption or any RPC"); },
  } as unknown as PluginClientContext;
  const cleanup = contribute(client);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(queriedHost, true);
  assert.equal(attached, true);
  assert.equal(buttons.length, 1);
  assert.equal(buttons[0]?.textContent, "使用重置卡");
  cleanup();
  assert.equal(removed, true);
  assert.equal(disconnected, true);
  assert.equal(buttons.length, 0);
  // Hot reload must create the new bundle's renderer instead of retaining an old sync closure.
  const reloadedCleanup = contribute(client);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(observers, 2);
  assert.equal(buttons[0]?.textContent, "使用重置卡");
  reloadedCleanup();
});
