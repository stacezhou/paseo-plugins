import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isModEnterKeydown,
  mergeQueuedMessages,
  shouldInterceptEmptyModEnter,
  steerAllQueuedMessages,
} from "./steer-queued.ts";
import { inspectComposerFromInput } from "./fiber.ts";
import type {
  ComposerContextSnapshot,
  KeydownLikeEvent,
  MessageInputPropsSnapshot,
  QueuedComposerMessage,
  QueueStoreHandle,
} from "./types.ts";

function makeKeyEvent(
  overrides: Partial<KeydownLikeEvent> = {},
): KeydownLikeEvent {
  return {
    key: "Enter",
    metaKey: true,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    isComposing: false,
    keyCode: 13,
    repeat: false,
    target: null,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
    ...overrides,
  };
}

function makeMessageInput(
  overrides: Partial<MessageInputPropsSnapshot> = {},
): MessageInputPropsSnapshot {
  return {
    voiceServerId: "srv-1",
    voiceAgentId: "agent-1",
    isAgentRunning: true,
    defaultSendBehavior: "queue",
    sendShortcut: "mod-enter",
    value: "",
    attachments: [],
    hasExternalContent: false,
    disabled: false,
    isSubmitDisabled: false,
    isSubmitLoading: false,
    readOnly: false,
    ...overrides,
  };
}

function makeQueueStore(
  initial: Record<string, QueuedComposerMessage[]>,
): {
  store: Map<string, QueuedComposerMessage[]>;
  handle: QueueStoreHandle;
} {
  let store = new Map<string, QueuedComposerMessage[]>(
    Object.entries(initial).map(([k, v]) => [k, [...v]]),
  );
  return {
    get store() {
      return store;
    },
    handle: {
      read(agentId: string) {
        return store.get(agentId) ?? [];
      },
      write(updater) {
        store = updater(store);
      },
    },
  };
}

describe("isModEnterKeydown", () => {
  it("matches Cmd+Enter and Ctrl+Enter", () => {
    assert.equal(isModEnterKeydown(makeKeyEvent({ metaKey: true })), true);
    assert.equal(
      isModEnterKeydown(makeKeyEvent({ metaKey: false, ctrlKey: true })),
      true,
    );
  });

  it("rejects plain Enter, Shift/Alt combos, IME composition, and repeat", () => {
    assert.equal(
      isModEnterKeydown(makeKeyEvent({ metaKey: false, ctrlKey: false })),
      false,
    );
    assert.equal(isModEnterKeydown(makeKeyEvent({ shiftKey: true })), false);
    assert.equal(isModEnterKeydown(makeKeyEvent({ altKey: true })), false);
    assert.equal(isModEnterKeydown(makeKeyEvent({ isComposing: true })), false);
    assert.equal(isModEnterKeydown(makeKeyEvent({ keyCode: 229 })), false);
    assert.equal(isModEnterKeydown(makeKeyEvent({ repeat: true })), false);
    assert.equal(isModEnterKeydown(makeKeyEvent({ key: "a" })), false);
  });
});

describe("shouldInterceptEmptyModEnter", () => {
  it("returns true only when sendShortcut=mod-enter, sendBehavior=queue, agent running, and composer empty", () => {
    assert.equal(shouldInterceptEmptyModEnter("", makeMessageInput()), true);
    assert.equal(
      shouldInterceptEmptyModEnter("   \n\t ", makeMessageInput()),
      true,
    );
  });

  it("returns false for other sendShortcut or sendBehavior settings", () => {
    assert.equal(
      shouldInterceptEmptyModEnter("", makeMessageInput({ sendShortcut: "enter" })),
      false,
    );
    assert.equal(
      shouldInterceptEmptyModEnter(
        "",
        makeMessageInput({ defaultSendBehavior: "steer" }),
      ),
      false,
    );
    assert.equal(
      shouldInterceptEmptyModEnter(
        "",
        makeMessageInput({ defaultSendBehavior: "interrupt" }),
      ),
      false,
    );
  });

  it("returns false when composer is non-empty, has attachments, idle, disabled, or readonly", () => {
    assert.equal(shouldInterceptEmptyModEnter("hello", makeMessageInput()), false);
    assert.equal(
      shouldInterceptEmptyModEnter(
        "",
        makeMessageInput({ attachments: [{ kind: "image" }] }),
      ),
      false,
    );
    assert.equal(
      shouldInterceptEmptyModEnter(
        "",
        makeMessageInput({ hasExternalContent: true }),
      ),
      false,
    );
    assert.equal(
      shouldInterceptEmptyModEnter(
        "",
        makeMessageInput({ isAgentRunning: false }),
      ),
      false,
    );
    assert.equal(
      shouldInterceptEmptyModEnter("", makeMessageInput({ disabled: true })),
      false,
    );
    assert.equal(
      shouldInterceptEmptyModEnter("", makeMessageInput({ readOnly: true })),
      false,
    );
  });
});

describe("mergeQueuedMessages", () => {
  it("merges multiple queued messages in FIFO order with blank line separator and keeps attachments", () => {
    const merged = mergeQueuedMessages([
      { id: "m1", text: "  first note  ", attachments: [{ kind: "file", id: "f1" }] },
      { id: "m2", text: "second note", attachments: [{ kind: "image", id: "i1" }] },
      { id: "m3", text: "   ", attachments: [{ kind: "file", id: "f2" }] },
    ]);
    assert.ok(merged);
    assert.equal(merged.text, "first note\n\nsecond note");
    assert.equal(merged.attachments.length, 3);
    assert.deepEqual(
      merged.items.map((x) => x.id),
      ["m1", "m2", "m3"],
    );
  });

  it("returns null for empty queue", () => {
    assert.equal(mergeQueuedMessages([]), null);
  });
});

describe("steerAllQueuedMessages", () => {
  it("atomically dequeues all messages and dispatches them as steer via native dispatcher", async () => {
    const queue = makeQueueStore({
      "agent-1": [
        { id: "m1", text: "first", attachments: [{ kind: "file", id: "a" }] },
        { id: "m2", text: "second", attachments: [{ kind: "image", id: "b" }] },
      ],
      "agent-2": [{ id: "other", text: "keep me", attachments: [] }],
    });

    const dispatched: Array<{
      agentId: string;
      text: string;
      attachments: readonly unknown[];
      behavior: string;
    }> = [];

    const ctx: ComposerContextSnapshot = {
      serverId: "srv-1",
      agentId: "agent-1",
      messageInput: makeMessageInput(),
      queueHandle: queue.handle,
      renderedItems: [],
      dispatchNative: async (agentId, text, attachments, behavior) => {
        dispatched.push({ agentId, text, attachments, behavior });
      },
      clearComposerAttachments: null,
    };

    const result = await steerAllQueuedMessages(ctx, {
      inFlightKeys: new Set(),
    });

    assert.deepEqual(result, { status: "steered", count: 2 });
    assert.equal(queue.handle.read("agent-1").length, 0);
    assert.equal(queue.handle.read("agent-2").length, 1);
    assert.deepEqual(dispatched, [
      {
        agentId: "agent-1",
        text: "first\n\nsecond",
        attachments: [
          { kind: "file", id: "a" },
          { kind: "image", id: "b" },
        ],
        behavior: "steer",
      },
    ]);
  });

  it("restores all queued messages in original order if steer dispatch fails", async () => {
    const queue = makeQueueStore({
      "agent-1": [
        { id: "m1", text: "first", attachments: [] },
        { id: "m2", text: "second", attachments: [] },
      ],
    });

    const ctx: ComposerContextSnapshot = {
      serverId: "srv-1",
      agentId: "agent-1",
      messageInput: makeMessageInput(),
      queueHandle: queue.handle,
      renderedItems: [],
      dispatchNative: async () => {
        throw new Error("host disconnected");
      },
      clearComposerAttachments: null,
    };

    const result = await steerAllQueuedMessages(ctx, {
      inFlightKeys: new Set(),
    });

    assert.equal(result.status, "failed");
    assert.deepEqual(
      queue.handle.read("agent-1").map((m) => m.id),
      ["m1", "m2"],
    );
  });

  it("falls back to official SDK steer send and onEdit dequeue when native hooks are absent", async () => {
    const edited: string[] = [];
    let clearedText: string | null = null;
    let clearedAttachments = false;
    const sdkCalls: Array<{
      serverId: string | null;
      agentId: string;
      text: string;
    }> = [];

    const ctx: ComposerContextSnapshot = {
      serverId: "srv-1",
      agentId: "agent-1",
      messageInput: makeMessageInput({
        onChangeText(text) {
          clearedText = text;
        },
      }),
      queueHandle: null,
      renderedItems: [
        {
          item: { id: "m1", text: "one", attachments: [] },
          onEdit(id) {
            edited.push(id);
          },
          onSendNow() {},
        },
        {
          item: { id: "m2", text: "two", attachments: [] },
          onEdit(id) {
            edited.push(id);
          },
          onSendNow() {},
        },
      ],
      dispatchNative: null,
      clearComposerAttachments() {
        clearedAttachments = true;
      },
    };

    const result = await steerAllQueuedMessages(ctx, {
      inFlightKeys: new Set(),
      sendViaSdk: async (serverId, agentId, text) => {
        sdkCalls.push({ serverId, agentId, text });
      },
    });

    assert.deepEqual(result, { status: "steered", count: 2 });
    assert.deepEqual(edited, ["m1", "m2"]);
    assert.equal(clearedText, "");
    assert.equal(clearedAttachments, true);
    assert.deepEqual(sdkCalls, [
      { serverId: "srv-1", agentId: "agent-1", text: "one\n\ntwo" },
    ]);
  });

  it("uses clearComposerText to clear uncontrolled input after onEdit fallback", async () => {
    const edited: string[] = [];
    let domValue = "";
    let onChangeTextCalled = false;

    const ctx: ComposerContextSnapshot = {
      serverId: "srv-1",
      agentId: "agent-1",
      messageInput: makeMessageInput({
        onChangeText() {
          onChangeTextCalled = true;
        },
      }),
      queueHandle: null,
      renderedItems: [
        {
          item: { id: "m1", text: "queued text", attachments: [] },
          onEdit(id) {
            edited.push(id);
            domValue = "queued text";
          },
          onSendNow() {},
        },
      ],
      dispatchNative: null,
      clearComposerText() {
        domValue = "";
      },
      clearComposerAttachments: null,
    };

    const result = await steerAllQueuedMessages(ctx, {
      inFlightKeys: new Set(),
      sendViaSdk: async () => {},
    });

    assert.deepEqual(result, { status: "steered", count: 1 });
    assert.deepEqual(edited, ["m1"]);
    assert.equal(domValue, "");
    assert.equal(onChangeTextCalled, false);
  });

  it("prevents concurrent duplicate steer sends for the same agent", async () => {
    const inFlightKeys = new Set<string>(["srv-1:agent-1"]);
    const queue = makeQueueStore({
      "agent-1": [{ id: "m1", text: "hello", attachments: [] }],
    });

    const ctx: ComposerContextSnapshot = {
      serverId: "srv-1",
      agentId: "agent-1",
      messageInput: makeMessageInput(),
      queueHandle: queue.handle,
      renderedItems: [],
      dispatchNative: async () => {
        assert.fail("should not dispatch while in flight");
      },
      clearComposerAttachments: null,
    };

    const result = await steerAllQueuedMessages(ctx, { inFlightKeys });
    assert.deepEqual(result, { status: "in_flight" });
    assert.equal(queue.handle.read("agent-1").length, 1);
  });
});

describe("inspectComposerFromInput (React fiber extraction)", () => {
  it("extracts MessageInput, Composer queue hook, rendered items, and native steer dispatcher", () => {
    const queue = makeQueueStore({
      "agent-1": [{ id: "q1", text: "queued text", attachments: [] }],
    });

    const nativeDispatch = async (
      _agentId: string,
      _text: string,
      _attachments: readonly unknown[],
      _activeTurnBehavior: "steer" | "interrupt",
    ) => {
      // Markers matching Paseo's compiled Composer dispatcher
      void "dispatchComposerAgentMessage";
      void "activeTurnBehavior";
    };

    const queuedItemFiber = {
      memoizedProps: {
        item: { id: "q1", text: "queued text", attachments: [] },
        onEdit: () => {},
        onSendNow: () => {},
      },
    };

    const composerFiber: Record<string, unknown> = {
      memoizedProps: {
        agentId: "agent-1",
        serverId: "srv-1",
        onChangeText: () => {},
        onChangeAttachments: () => {},
      },
      memoizedState: {
        memoizedState: [queue.handle, ["srv-1"]],
        next: {
          memoizedState: { current: nativeDispatch },
          next: null,
        },
      },
      child: queuedItemFiber,
    };

    const messageInputFiber = {
      memoizedProps: makeMessageInput(),
      return: composerFiber,
    };

    const textareaFiber = {
      memoizedProps: {},
      return: messageInputFiber,
    };

    const fakeTextarea = {
      __reactFiber$test: textareaFiber,
    } as unknown as HTMLTextAreaElement;

    const snapshot = inspectComposerFromInput(fakeTextarea);
    assert.ok(snapshot);
    assert.equal(snapshot.agentId, "agent-1");
    assert.equal(snapshot.serverId, "srv-1");
    assert.equal(snapshot.queueHandle, queue.handle);
    assert.equal(snapshot.dispatchNative, nativeDispatch);
    assert.equal(snapshot.renderedItems.length, 1);
    assert.equal(snapshot.renderedItems[0]?.item.id, "q1");
  });

  it("extracts queueHandle and dispatchNative beyond 200 hooks and clears text via imperative replaceText", () => {
    const queue = makeQueueStore({
      "agent-1": [{ id: "q1", text: "queued text", attachments: [] }],
    });

    const nativeDispatch = async (
      _agentId: string,
      _text: string,
      _attachments: readonly unknown[],
      _activeTurnBehavior: "steer" | "interrupt",
    ) => {
      void "dispatchComposerAgentMessage";
      void "activeTurnBehavior";
    };

    const replacedTexts: string[] = [];
    const inputHandle = {
      replaceText(text: string) {
        replacedTexts.push(text);
        fakeTextarea.value = text;
      },
      getInputSnapshot() {
        return { text: fakeTextarea.value, selection: { start: 0, end: 0 } };
      },
    };

    // Build a 260-node hook chain before queueHandle and dispatchNative
    let tail: { memoizedState: unknown; next: unknown } = {
      memoizedState: [queue.handle, ["srv-1"]],
      next: {
        memoizedState: { current: nativeDispatch },
        next: null,
      },
    };
    for (let i = 0; i < 260; i += 1) {
      tail = { memoizedState: i, next: tail };
    }

    const composerFiber: Record<string, unknown> = {
      memoizedProps: {
        agentId: "agent-1",
        serverId: "srv-1",
        onChangeText: () => {},
        onChangeAttachments: () => {},
      },
      memoizedState: tail,
      child: null,
    };

    const messageInputFiber = {
      ref: { current: inputHandle },
      memoizedProps: makeMessageInput(),
      return: composerFiber,
    };

    const textareaFiber = {
      memoizedProps: {},
      return: messageInputFiber,
    };

    const fakeTextarea = {
      value: "queued text",
      __reactFiber$test: textareaFiber,
    } as unknown as HTMLTextAreaElement;

    const snapshot = inspectComposerFromInput(fakeTextarea);
    assert.ok(snapshot);
    assert.equal(snapshot.queueHandle, queue.handle);
    assert.equal(snapshot.dispatchNative, nativeDispatch);
    assert.equal(typeof snapshot.clearComposerText, "function");

    snapshot.clearComposerText?.();
    assert.deepEqual(replacedTexts, [""]);
    assert.equal(fakeTextarea.value, "");
  });
});
