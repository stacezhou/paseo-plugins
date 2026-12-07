import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  isModEnterKeydown,
  mergeQueuedMessages,
  readQueuedMessages,
  shouldInterceptEmptyModEnter,
  steerAllQueuedMessages,
} from "./steer-queued.ts";
import { inspectComposerFromInput } from "./fiber.ts";
import type {
  ComposerContextSnapshot,
  HostAgentQueueItem,
  HostAgentQueueModel,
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

function makeHostQueueModel(
  initialItems: HostAgentQueueItem[],
  busyIds: string[] = [],
): {
  items: HostAgentQueueItem[];
  promoted: Array<{ messageId: string; behavior: "steer" | "interrupt" }>;
  withdrawn: Array<{ messageId: string; optimistic?: boolean }>;
  model: HostAgentQueueModel;
} {
  let items = [...initialItems];
  const busy = new Set<string>(busyIds);
  const promoted: Array<{ messageId: string; behavior: "steer" | "interrupt" }> = [];
  const withdrawn: Array<{ messageId: string; optimistic?: boolean }> = [];

  return {
    get items() {
      return items;
    },
    promoted,
    withdrawn,
    model: {
      getSnapshot() {
        return {
          status: "ready",
          held: false,
          items,
          busy,
        };
      },
      subscribe() {
        return () => {};
      },
      async withdraw(messageId, options) {
        withdrawn.push({ messageId, optimistic: options?.optimistic });
        const idx = items.findIndex((item) => item.id === messageId);
        if (idx === -1) {
          return { withdrawn: false, reason: "already_dispatching" };
        }
        const [removed] = items.splice(idx, 1);
        return { withdrawn: true, item: removed! };
      },
      async promote(messageId, activeTurnBehavior) {
        promoted.push({ messageId, behavior: activeTurnBehavior });
        const idx = items.findIndex((item) => item.id === messageId);
        if (idx === -1) {
          return { promoted: false, reason: "already_dispatching" };
        }
        items.splice(idx, 1);
        return { promoted: true };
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

  it("promotes a single queued item natively via Paseo 0.19+ hostQueueModel", async () => {
    const hostQueue = makeHostQueueModel([
      {
        id: "hq-1",
        text: "single queued message",
        attachments: [{ type: "uploaded_file", id: "u1" }],
        sender: { kind: "user" },
        state: "queued",
      },
    ]);

    const ctx: ComposerContextSnapshot = {
      serverId: "srv-1",
      agentId: "agent-1",
      messageInput: makeMessageInput(),
      hostQueueModel: hostQueue.model,
      queueHandle: null,
      renderedItems: [],
      dispatchNative: async () => {
        assert.fail("single host queue item should use native promote");
      },
      clearComposerAttachments: null,
    };

    assert.equal(readQueuedMessages(ctx).length, 1);
    const result = await steerAllQueuedMessages(ctx, {
      inFlightKeys: new Set(),
    });

    assert.deepEqual(result, { status: "steered", count: 1 });
    assert.deepEqual(hostQueue.promoted, [
      { messageId: "hq-1", behavior: "steer" },
    ]);
    assert.equal(hostQueue.withdrawn.length, 0);
    assert.equal(hostQueue.items.length, 0);
  });

  it("withdraws, wraps attachments, merges, and steers multiple user items via hostQueueModel", async () => {
    const hostQueue = makeHostQueueModel(
      [
        {
          id: "hq-busy",
          text: "already sending",
          sender: { kind: "user" },
          state: "dispatching",
        },
        {
          id: "hq-1",
          text: "first queued",
          attachments: [{ type: "uploaded_file", id: "att-1" }],
          sender: { kind: "user" },
          state: "queued",
        },
        {
          id: "hq-2",
          text: "second queued",
          attachments: [{ type: "uploaded_file", id: "att-2" }],
          sender: { kind: "user" },
          state: "queued",
        },
      ],
      [],
    );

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
      hostQueueModel: hostQueue.model,
      queueHandle: null,
      renderedItems: [],
      dispatchNative: async (agentId, text, attachments, behavior) => {
        dispatched.push({ agentId, text, attachments, behavior });
      },
      clearComposerAttachments: null,
    };

    assert.deepEqual(
      readQueuedMessages(ctx).map((m) => m.id),
      ["hq-1", "hq-2"],
    );

    const result = await steerAllQueuedMessages(ctx, {
      inFlightKeys: new Set(),
    });

    assert.deepEqual(result, { status: "steered", count: 2 });
    assert.deepEqual(hostQueue.withdrawn, [
      { messageId: "hq-1", optimistic: true },
      { messageId: "hq-2", optimistic: true },
    ]);
    assert.deepEqual(dispatched, [
      {
        agentId: "agent-1",
        text: "first queued\n\nsecond queued",
        attachments: [
          { kind: "agent_attachment", attachment: { type: "uploaded_file", id: "att-1" } },
          { kind: "agent_attachment", attachment: { type: "uploaded_file", id: "att-2" } },
        ],
        behavior: "steer",
      },
    ]);
  });

  it("restores withdrawn text to composer if steer dispatch fails on hostQueueModel", async () => {
    const hostQueue = makeHostQueueModel([
      { id: "hq-1", text: "first", sender: { kind: "user" }, state: "queued" },
      { id: "hq-2", text: "second", sender: { kind: "user" }, state: "queued" },
    ]);

    let restoredText: string | null = null;
    const ctx: ComposerContextSnapshot = {
      serverId: "srv-1",
      agentId: "agent-1",
      messageInput: makeMessageInput({
        onChangeText(text) {
          restoredText = text;
        },
      }),
      hostQueueModel: hostQueue.model,
      queueHandle: null,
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
    assert.equal(restoredText, "first\n\nsecond");
  });
});

describe("inspectComposerFromInput (React fiber extraction)", () => {
  function makeAlternatingComposer() {
    type Fiber = {
      return?: Fiber;
      child?: Fiber;
      sibling?: Fiber;
      alternate?: Fiber;
      stateNode?: { current: Fiber };
      memoizedProps: Record<string, unknown>;
      memoizedState?: { memoizedState: unknown; next: null };
    };
    const hostQueue = makeHostQueueModel([
      { id: "current-queued", text: "new queued message", state: "queued" },
    ]);
    const oldRoot: Fiber = { memoizedProps: {} };
    const newRoot: Fiber = { memoizedProps: {} };
    const root = { current: newRoot };
    oldRoot.stateNode = newRoot.stateNode = root;
    oldRoot.alternate = newRoot;
    newRoot.alternate = oldRoot;

    const oldComposer: Fiber = {
      return: oldRoot,
      memoizedProps: { agentId: "agent-1", serverId: "srv-1", onChangeText() {} },
      memoizedState: { memoizedState: null, next: null },
    };
    const newComposer: Fiber = {
      ...oldComposer,
      return: newRoot,
      alternate: oldComposer,
    };
    oldComposer.alternate = newComposer;
    oldRoot.child = oldComposer;
    newRoot.child = newComposer;

    const oldMessageInput: Fiber = {
      return: oldComposer,
      memoizedProps: { ...makeMessageInput({ isAgentRunning: false }) },
    };
    const newMessageInput: Fiber = {
      return: newComposer,
      memoizedProps: { ...makeMessageInput() },
      alternate: oldMessageInput,
    };
    oldMessageInput.alternate = newMessageInput;
    oldComposer.child = oldMessageInput;
    newComposer.child = newMessageInput;
    // The queue track only exists in the committed render.
    const queueTrack: Fiber = {
      return: newComposer,
      memoizedProps: { agentId: "agent-1", serverId: "srv-1", onRestore() {} },
      memoizedState: { memoizedState: [hostQueue.model, []], next: null },
    };
    newMessageInput.sibling = queueTrack;

    const oldInput: Fiber = { return: oldMessageInput, memoizedProps: {} };
    const newInput: Fiber = {
      return: newMessageInput,
      memoizedProps: {},
      alternate: oldInput,
    };
    oldInput.alternate = newInput;
    oldMessageInput.child = oldInput;
    newMessageInput.child = newInput;
    const input = {
      value: "",
      __reactFiber$test: oldInput,
    } as unknown as HTMLTextAreaElement;
    return {
      input, root, oldRoot, newRoot, oldInput, newInput,
      oldMessageInput, newMessageInput, hostQueue,
    };
  }

  it("reads running state and the newly mounted queue from the committed alternate", async () => {
    const { input, hostQueue } = makeAlternatingComposer();
    const snapshot = inspectComposerFromInput(input);
    assert.ok(snapshot);
    assert.equal(shouldInterceptEmptyModEnter(input.value, snapshot.messageInput), true);
    assert.equal(snapshot.hostQueueModel, hostQueue.model);
    assert.deepEqual(readQueuedMessages(snapshot).map((item) => item.id), ["current-queued"]);
    assert.deepEqual(await steerAllQueuedMessages(snapshot, { inFlightKeys: new Set() }), {
      status: "steered", count: 1,
    });
    assert.deepEqual(hostQueue.promoted, [{ messageId: "current-queued", behavior: "steer" }]);
  });

  it("follows root commits in both directions without using work-in-progress state", () => {
    const { input, root, oldRoot, newRoot, hostQueue } = makeAlternatingComposer();
    for (const current of [oldRoot, newRoot, oldRoot, newRoot]) {
      root.current = current;
      const snapshot = inspectComposerFromInput(input);
      assert.ok(snapshot);
      assert.equal(snapshot.messageInput.isAgentRunning, current === newRoot);
      assert.equal(snapshot.hostQueueModel, current === newRoot ? hostQueue.model : null);
    }
  });

  it("uses committed parent links when a bailed-out input still returns to the old parent", () => {
    const { input, oldInput, newMessageInput, hostQueue } = makeAlternatingComposer();
    // React may reuse a child without updating its return pointer.
    delete oldInput.alternate;
    newMessageInput.child = oldInput;
    const snapshot = inspectComposerFromInput(input);
    assert.ok(snapshot);
    assert.equal(snapshot.messageInput.isAgentRunning, true);
    assert.equal(snapshot.hostQueueModel, hostQueue.model);
  });

  it("ignores an input removed from the committed tree", () => {
    const { input, newMessageInput } = makeAlternatingComposer();
    delete newMessageInput.child;
    assert.equal(inspectComposerFromInput(input), null);
  });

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

  it("extracts Paseo 0.19+ ComposerQueueTrack hostQueueModel and dispatchNative", () => {
    const hostQueue = makeHostQueueModel([
      { id: "hq-1", text: "queued on host", sender: { kind: "user" }, state: "queued" },
    ]);

    const nativeDispatch = async (
      _agentId: string,
      _text: string,
      _attachments: readonly unknown[],
      _activeTurnBehavior: "steer" | "interrupt",
    ) => {
      void "dispatchComposerAgentMessage";
      void "activeTurnBehavior";
    };

    const composerQueueTrackFiber = {
      memoizedProps: {
        serverId: "srv-1",
        agentId: "agent-1",
        sendBehavior: "queue",
        onRestore: () => {},
        onAlreadySending: () => {},
        onError: () => {},
      },
      memoizedState: {
        // React Compiler memo cache hook followed by useActivatedStore's useMemo
        memoizedState: new Array(52),
        next: {
          memoizedState: [hostQueue.model, ['["srv-1","agent-1"]']],
          next: null,
        },
      },
    };

    const wrapperViewFiber = {
      memoizedProps: {},
      child: composerQueueTrackFiber,
    };

    const composerFiber: Record<string, unknown> = {
      memoizedProps: {
        agentId: "agent-1",
        serverId: "srv-1",
        onChangeText: () => {},
        onChangeAttachments: () => {},
      },
      memoizedState: {
        memoizedState: { current: nativeDispatch },
        next: null,
      },
      child: wrapperViewFiber,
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
    assert.equal(snapshot.hostQueueModel, hostQueue.model);
    assert.equal(snapshot.queueHandle, null);
    assert.equal(snapshot.dispatchNative, nativeDispatch);
    assert.deepEqual(
      readQueuedMessages(snapshot).map((m) => m.id),
      ["hq-1"],
    );
  });
});
