import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { DEFAULT_PANE_SIZES, MIN_PANE_WIDTHS, MAX_INBOX_WIDTH, loadPaneSizes, savePaneSizes, resizePanes, resolvePaneWidths } from "./pane-layout.ts";

const storageDescriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
afterEach(() => {
  if (storageDescriptor) Object.defineProperty(globalThis, "localStorage", storageDescriptor);
  else Reflect.deleteProperty(globalThis, "localStorage");
});

describe("goal panes", () => {
  it("fits all three columns at supported desktop widths, including saved extremes", () => {
    for (const total of [1084, 1280, 1920, 3840]) {
      for (const sizes of [DEFAULT_PANE_SIZES, { list: 0.98, detail: 0.01, inbox: 0.01 }, { list: 0.01, detail: 0.01, inbox: 0.98 }]) {
        const widths = resolvePaneWidths(total, sizes, true);
        assert.equal(widths.list + widths.detail + widths.inbox, total);
        for (const pane of ["list", "detail", "inbox"] as const) assert.ok(widths[pane] >= MIN_PANE_WIDTHS[pane]);
        assert.ok(widths.inbox <= MAX_INBOX_WIDTH);
      }
    }
  });

  it("resizes only the adjacent pair and clamps both ends", () => {
    const total = 1400;
    const before = resolvePaneWidths(total, DEFAULT_PANE_SIZES, true);
    const listDrag = resolvePaneWidths(total, resizePanes(total, DEFAULT_PANE_SIZES, true, "list", 50), true);
    assert.equal(listDrag.list, before.list - 50);
    assert.equal(listDrag.detail, before.detail + 50);
    assert.equal(listDrag.inbox, before.inbox);
    const inboxDrag = resolvePaneWidths(total, resizePanes(total, DEFAULT_PANE_SIZES, true, "inbox", -50), true);
    assert.equal(inboxDrag.list, before.list);
    assert.equal(inboxDrag.detail, before.detail + 50);
    assert.equal(inboxDrag.inbox, before.inbox - 50);
    const listLeft = resolvePaneWidths(total, resizePanes(total, DEFAULT_PANE_SIZES, true, "list", -50), true);
    assert.equal(listLeft.list, before.list + 50);
    assert.equal(listLeft.detail, before.detail - 50);
    assert.equal(listLeft.inbox, before.inbox);
    const inboxRight = resolvePaneWidths(total, resizePanes(total, DEFAULT_PANE_SIZES, true, "inbox", 50), true);
    assert.equal(inboxRight.list, before.list);
    assert.equal(inboxRight.detail, before.detail - 50);
    assert.equal(inboxRight.inbox, before.inbox + 50);
    for (const boundary of ["list", "inbox"] as const) {
      for (const delta of [-10000, 10000]) {
        const widths = resolvePaneWidths(total, resizePanes(total, DEFAULT_PANE_SIZES, true, boundary, delta), true);
        assert.equal(widths.list + widths.detail + widths.inbox, total);
        for (const pane of ["list", "detail", "inbox"] as const) assert.ok(widths[pane] >= MIN_PANE_WIDTHS[pane]);
        assert.ok(widths.inbox <= MAX_INBOX_WIDTH);
      }
    }
  });

  it("keeps two columns fitted while details are hidden and preserves their split on reopening", () => {
    const total = 1400;
    const hidden = resolvePaneWidths(total, DEFAULT_PANE_SIZES, false);
    assert.equal(hidden.detail, 0);
    assert.equal(hidden.list + hidden.inbox, total);
    const sizes = resizePanes(total, DEFAULT_PANE_SIZES, false, "inbox", -50);
    const resized = resolvePaneWidths(total, sizes, false);
    assert.equal(resized.inbox, hidden.inbox - 50);
    assert.equal(resized.list, hidden.list + 50);
    assert.ok(Math.abs(sizes.list / sizes.detail - DEFAULT_PANE_SIZES.list / DEFAULT_PANE_SIZES.detail) < 1e-10);
    const reopened = resolvePaneWidths(total - 8, sizes, true);
    assert.ok(reopened.detail >= MIN_PANE_WIDTHS.detail);
    assert.equal(reopened.list + reopened.detail + reopened.inbox, total - 8);
    for (const delta of [-10000, 10000]) {
      const widths = resolvePaneWidths(total, resizePanes(total, DEFAULT_PANE_SIZES, false, "inbox", delta), false);
      assert.equal(widths.list + widths.inbox, total);
      assert.equal(widths.detail, 0);
      assert.ok(widths.list >= MIN_PANE_WIDTHS.list);
      assert.ok(widths.inbox >= MIN_PANE_WIDTHS.inbox && widths.inbox <= MAX_INBOX_WIDTH);
    }
  });

  it("remembers normalized preferences and rejects corrupted storage", () => {
    let stored: string | null = null;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: () => stored,
      setItem: (_key: string, value: string) => { stored = value; },
    } });
    assert.deepEqual(loadPaneSizes(), DEFAULT_PANE_SIZES);
    const sizes = resizePanes(1400, DEFAULT_PANE_SIZES, true, "list", 60);
    savePaneSizes(sizes);
    assert.deepEqual(loadPaneSizes(), sizes);
    stored = JSON.stringify({ list: 4, detail: 4, inbox: 2 });
    assert.deepEqual(loadPaneSizes(), { list: 0.4, detail: 0.4, inbox: 0.2 });
    for (const invalid of ["broken", "null", "[]", "{}", '{"list":-1,"detail":1,"inbox":1}', '{"list":"1","detail":1,"inbox":1}', '{"list":1e308,"detail":1e308,"inbox":1e308}']) {
      stored = invalid;
      assert.deepEqual(loadPaneSizes(), DEFAULT_PANE_SIZES);
    }
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("blocked"); } });
    assert.deepEqual(loadPaneSizes(), DEFAULT_PANE_SIZES);
    assert.doesNotThrow(() => savePaneSizes(sizes));
  });
});
