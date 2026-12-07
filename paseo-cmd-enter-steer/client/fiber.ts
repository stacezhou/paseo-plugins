import type {
  ComposerContextSnapshot,
  HostAgentQueueModel,
  MessageInputPropsSnapshot,
  NativeSteerDispatcher,
  QueuedComposerMessage,
  QueueStoreHandle,
  RenderedQueuedItem,
} from "./types.ts";

interface ReactFiberNode {
  return?: ReactFiberNode | null;
  child?: ReactFiberNode | null;
  sibling?: ReactFiberNode | null;
  alternate?: ReactFiberNode | null;
  stateNode?: { current?: ReactFiberNode } | null;
  ref?: unknown;
  memoizedProps?: Record<string, unknown> | null;
  memoizedState?: ReactHookNode | null;
}

interface ReactHookNode {
  memoizedState?: unknown;
  next?: ReactHookNode | null;
}

interface MessageInputImperativeHandle {
  replaceText(text: string, selection?: { start: number; end: number }): void;
  getInputSnapshot?: () => unknown;
}

const MAX_ANCESTOR_STEPS = 80;
const MAX_SUBTREE_NODES = 1200;
const MAX_HOOK_STEPS = 2000;
const MAX_ANCESTOR_CANDIDATES = 2000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isQueuedComposerMessage(value: unknown): value is QueuedComposerMessage {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.text === "string" &&
    Array.isArray(value.attachments)
  );
}

function isMessageInputProps(
  props: Record<string, unknown> | null | undefined,
): props is Record<string, unknown> & MessageInputPropsSnapshot {
  if (!isRecord(props)) {
    return false;
  }
  return (
    (props.sendShortcut === "enter" || props.sendShortcut === "mod-enter") &&
    typeof props.defaultSendBehavior === "string" &&
    typeof props.isAgentRunning === "boolean" &&
    typeof props.voiceAgentId === "string" &&
    props.voiceAgentId.length > 0
  );
}

function isComposerFiber(
  fiber: ReactFiberNode,
  agentId: string,
  serverId: string | null,
): boolean {
  const props = fiber.memoizedProps;
  if (!isRecord(props) || fiber.memoizedState == null) {
    return false;
  }
  if (props.agentId !== agentId) {
    return false;
  }
  if (serverId !== null && props.serverId !== serverId) {
    return false;
  }
  return typeof props.onChangeText === "function";
}

function isQueueStoreHandle(value: unknown): value is QueueStoreHandle {
  if (!isRecord(value)) {
    return false;
  }
  const keys = Object.keys(value);
  return (
    keys.length === 2 &&
    typeof value.read === "function" &&
    typeof value.write === "function"
  );
}

function isHostAgentQueueModel(value: unknown): value is HostAgentQueueModel {
  return (
    isRecord(value) &&
    typeof value.getSnapshot === "function" &&
    typeof value.withdraw === "function" &&
    typeof value.promote === "function" &&
    typeof value.subscribe === "function"
  );
}

function isComposerQueueTrackFiber(
  fiber: ReactFiberNode,
  agentId: string,
  serverId: string | null,
): boolean {
  const props = fiber.memoizedProps;
  if (!isRecord(props) || fiber.memoizedState == null) {
    return false;
  }
  if (props.agentId !== agentId) {
    return false;
  }
  if (serverId !== null && props.serverId !== serverId) {
    return false;
  }
  return (
    typeof props.onRestore === "function" ||
    typeof props.onAlreadySending === "function"
  );
}

function extractHostQueueModelFromHooks(
  fiber: ReactFiberNode,
): HostAgentQueueModel | null {
  let hook = fiber.memoizedState ?? null;
  let steps = 0;

  while (hook && steps < MAX_HOOK_STEPS) {
    steps += 1;
    const state = hook.memoizedState;

    // useMemo stores [memoizedValue, deps]
    if (Array.isArray(state) && state.length === 2 && isHostAgentQueueModel(state[0])) {
      return state[0];
    }

    if (isHostAgentQueueModel(state)) {
      return state;
    }

    if (isRecord(state) && "current" in state && isHostAgentQueueModel(state.current)) {
      return state.current;
    }

    hook = hook.next ?? null;
  }

  return null;
}

function isNativeSteerDispatcher(value: unknown): value is NativeSteerDispatcher {
  if (typeof value !== "function" || value.length !== 4) {
    return false;
  }
  try {
    const src = Function.prototype.toString.call(value);
    return (
      src.includes("dispatchComposerAgentMessage") &&
      src.includes("activeTurnBehavior")
    );
  } catch {
    return false;
  }
}

export function getReactFiber(element: Element): ReactFiberNode | null {
  const record = element as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (
      key.startsWith("__reactFiber$") ||
      key.startsWith("__reactInternalInstance$")
    ) {
      const candidate = record[key];
      if (isRecord(candidate)) {
        return candidate as ReactFiberNode;
      }
    }
  }
  return null;
}

function getCommittedAncestorPath(fiber: ReactFiberNode): ReactFiberNode[] {
  // DOM nodes keep their original fiber even after React commits its alternate.
  // Collect both sets of possible ancestors, then follow child links from the
  // committed root. Return links alone can also be stale after a React bailout.
  const ancestors = new Set<ReactFiberNode>();
  const pending = [fiber];
  let committedRoot: ReactFiberNode | null = null;
  while (pending.length > 0 && ancestors.size < MAX_ANCESTOR_CANDIDATES) {
    const node = pending.pop()!;
    if (ancestors.has(node)) {
      continue;
    }
    ancestors.add(node);
    if (node.return) {
      pending.push(node.return);
    } else if (isRecord(node.stateNode?.current)) {
      committedRoot = node.stateNode.current;
    }
    if (node.alternate) {
      pending.push(node.alternate);
    }
  }

  if (!committedRoot) {
    // Older integrations may expose only an ancestor chain, without a root.
    const path: ReactFiberNode[] = [];
    let node: ReactFiberNode | null | undefined = fiber;
    while (node && path.length < MAX_ANCESTOR_STEPS) {
      path.push(node);
      node = node.return;
    }
    return path;
  }

  const stack = [{ node: committedRoot, path: [committedRoot] }];
  let visited = 0;
  while (stack.length > 0 && visited < MAX_SUBTREE_NODES) {
    const { node, path } = stack.pop()!;
    if (node === fiber || node === fiber.alternate) {
      return path.reverse();
    }
    let child = node.child;
    while (child && visited < MAX_SUBTREE_NODES) {
      visited += 1;
      if (ancestors.has(child)) {
        stack.push({ node: child, path: [...path, child] });
      }
      child = child.sibling;
    }
  }
  return [];
}

export function findComposerInputElement(
  target: EventTarget | null,
  doc: Document,
): HTMLTextAreaElement | HTMLInputElement | null {
  const candidates: Array<EventTarget | null> = [target, doc.activeElement];
  for (const candidate of candidates) {
    if (!candidate || typeof candidate !== "object") {
      continue;
    }
    const element = candidate as Element;
    if (typeof element.matches !== "function") {
      continue;
    }
    if (
      (element.tagName === "TEXTAREA" || element.tagName === "INPUT") &&
      (element.matches("[data-composer-input]") ||
        element.closest("[data-composer-input]") !== null)
    ) {
      return element as HTMLTextAreaElement | HTMLInputElement;
    }
  }
  return null;
}

function collectComposerSubtreeQueueInfo(
  rootFiber: ReactFiberNode,
  agentId: string,
  serverId: string | null,
): {
  hostQueueModel: HostAgentQueueModel | null;
  renderedItems: RenderedQueuedItem[];
} {
  let hostQueueModel: HostAgentQueueModel | null = null;
  const renderedItems: RenderedQueuedItem[] = [];
  const seenIds = new Set<string>();
  const stack: ReactFiberNode[] = [];
  if (rootFiber.child) {
    stack.push(rootFiber.child);
  }

  let visited = 0;
  while (stack.length > 0 && visited < MAX_SUBTREE_NODES) {
    const node = stack.pop()!;
    visited += 1;

    if (!hostQueueModel && isComposerQueueTrackFiber(node, agentId, serverId)) {
      hostQueueModel = extractHostQueueModelFromHooks(node);
    }

    const props = node.memoizedProps;
    if (
      isRecord(props) &&
      isQueuedComposerMessage(props.item) &&
      typeof props.onEdit === "function" &&
      typeof props.onSendNow === "function" &&
      !seenIds.has(props.item.id)
    ) {
      seenIds.add(props.item.id);
      renderedItems.push({
        item: props.item,
        onEdit: props.onEdit as (messageId: string) => void,
        onSendNow: props.onSendNow as (messageId: string) => void,
      });
    }

    if (node.sibling) {
      stack.push(node.sibling);
    }
    if (node.child) {
      stack.push(node.child);
    }
  }

  return { hostQueueModel, renderedItems };
}

function isMessageInputImperativeHandle(
  value: unknown,
): value is MessageInputImperativeHandle {
  return (
    isRecord(value) &&
    typeof value.replaceText === "function" &&
    typeof value.getInputSnapshot === "function"
  );
}

function getImperativeHandleFromRef(
  ref: unknown,
): MessageInputImperativeHandle | null {
  if (isRecord(ref) && "current" in ref) {
    if (isMessageInputImperativeHandle(ref.current)) {
      return ref.current;
    }
  }
  return null;
}

function extractComposerHooks(
  composerFiber: ReactFiberNode,
  agentId: string,
  renderedItems: readonly RenderedQueuedItem[],
): {
  queueHandle: QueueStoreHandle | null;
  dispatchNative: NativeSteerDispatcher | null;
  inputHandle: MessageInputImperativeHandle | null;
} {
  let queueHandle: QueueStoreHandle | null = null;
  let dispatchNative: NativeSteerDispatcher | null = null;
  let inputHandle: MessageInputImperativeHandle | null = null;

  let hook = composerFiber.memoizedState ?? null;
  let steps = 0;

  while (hook && steps < MAX_HOOK_STEPS) {
    steps += 1;
    const state = hook.memoizedState;

    // useMemo stores [memoizedValue, deps]
    if (!queueHandle && Array.isArray(state) && state.length === 2) {
      const candidate = state[0];
      if (isQueueStoreHandle(candidate)) {
        try {
          const readResult = candidate.read(agentId);
          if (
            Array.isArray(readResult) &&
            readResult.every(isQueuedComposerMessage) &&
            (renderedItems.length === 0 ||
              readResult[0]?.id === renderedItems[0]?.item.id)
          ) {
            queueHandle = candidate;
          }
        } catch {
          // Ignore non-matching hook shapes
        }
      }
    }

    // useRef stores { current }
    if (isRecord(state) && "current" in state) {
      if (!dispatchNative && isNativeSteerDispatcher(state.current)) {
        dispatchNative = state.current;
      }
      if (!inputHandle && isMessageInputImperativeHandle(state.current)) {
        inputHandle = state.current;
      }
    }

    if (queueHandle && dispatchNative && inputHandle) {
      break;
    }

    hook = hook.next ?? null;
  }

  return { queueHandle, dispatchNative, inputHandle };
}

export function inspectComposerFromInput(
  inputElement: HTMLTextAreaElement | HTMLInputElement,
): ComposerContextSnapshot | null {
  const startFiber = getReactFiber(inputElement);
  if (!startFiber) {
    return null;
  }

  let messageInputFiber: ReactFiberNode | null = null;
  let messageInputProps: MessageInputPropsSnapshot | null = null;
  let composerFiber: ReactFiberNode | null = null;
  let inputHandleFromFiber: MessageInputImperativeHandle | null = null;
  let steps = 0;

  for (const current of getCommittedAncestorPath(startFiber)) {
    steps += 1;
    if (steps > MAX_ANCESTOR_STEPS) {
      break;
    }
    const handleFromRef =
      getImperativeHandleFromRef(current.ref) ??
      getImperativeHandleFromRef(current.memoizedProps?.ref);
    if (handleFromRef) {
      inputHandleFromFiber = handleFromRef;
    }

    if (!messageInputProps && isMessageInputProps(current.memoizedProps)) {
      messageInputFiber = current;
      messageInputProps = current.memoizedProps;
    } else if (messageInputProps && !composerFiber) {
      const agentId = messageInputProps.voiceAgentId!;
      const serverId =
        typeof messageInputProps.voiceServerId === "string"
          ? messageInputProps.voiceServerId
          : null;
      if (isComposerFiber(current, agentId, serverId)) {
        composerFiber = current;
        break;
      }
    }
  }

  if (!messageInputFiber || !messageInputProps || !messageInputProps.voiceAgentId) {
    return null;
  }

  const agentId = messageInputProps.voiceAgentId;
  const serverId =
    typeof messageInputProps.voiceServerId === "string"
      ? messageInputProps.voiceServerId
      : null;

  if (
    composerFiber &&
    isRecord(composerFiber.memoizedProps) &&
    typeof composerFiber.memoizedProps.onSubmitMessage === "function"
  ) {
    // Custom non-agent composer (e.g. draft or specialized form), do not intercept.
    return null;
  }

  const { hostQueueModel, renderedItems } = composerFiber
    ? collectComposerSubtreeQueueInfo(composerFiber, agentId, serverId)
    : { hostQueueModel: null, renderedItems: [] };

  const { queueHandle, dispatchNative, inputHandle: inputHandleFromHooks } =
    composerFiber
      ? extractComposerHooks(composerFiber, agentId, renderedItems)
      : { queueHandle: null, dispatchNative: null, inputHandle: null };

  const inputHandle = inputHandleFromFiber ?? inputHandleFromHooks;

  const composerOnChangeText =
    composerFiber &&
    isRecord(composerFiber.memoizedProps) &&
    typeof composerFiber.memoizedProps.onChangeText === "function"
      ? (composerFiber.memoizedProps.onChangeText as (text: string) => void)
      : null;

  const fallbackOnChangeText =
    messageInputProps.onChangeText ?? composerOnChangeText;

  const clearComposerText = (): void => {
    if (inputHandle) {
      inputHandle.replaceText("");
    } else {
      fallbackOnChangeText?.("");
    }
    if ("value" in inputElement && inputElement.value !== "") {
      inputElement.value = "";
    }
  };

  const onChangeAttachments =
    composerFiber &&
    isRecord(composerFiber.memoizedProps) &&
    typeof composerFiber.memoizedProps.onChangeAttachments === "function"
      ? (composerFiber.memoizedProps.onChangeAttachments as (
          next: unknown[],
        ) => void)
      : null;

  return {
    serverId,
    agentId,
    messageInput: messageInputProps,
    hostQueueModel,
    queueHandle,
    renderedItems,
    dispatchNative,
    clearComposerText,
    clearComposerAttachments: onChangeAttachments
      ? () => onChangeAttachments([])
      : null,
  };
}
