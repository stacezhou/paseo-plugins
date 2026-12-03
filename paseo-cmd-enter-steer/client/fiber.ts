import type {
  ComposerContextSnapshot,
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
  memoizedProps?: Record<string, unknown> | null;
  memoizedState?: ReactHookNode | null;
}

interface ReactHookNode {
  memoizedState?: unknown;
  next?: ReactHookNode | null;
}

const MAX_ANCESTOR_STEPS = 80;
const MAX_SUBTREE_NODES = 600;
const MAX_HOOK_STEPS = 200;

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

function collectRenderedQueuedItems(
  rootFiber: ReactFiberNode,
): RenderedQueuedItem[] {
  const results: RenderedQueuedItem[] = [];
  const seenIds = new Set<string>();
  const stack: ReactFiberNode[] = [];
  if (rootFiber.child) {
    stack.push(rootFiber.child);
  }

  let visited = 0;
  while (stack.length > 0 && visited < MAX_SUBTREE_NODES) {
    const node = stack.pop()!;
    visited += 1;

    const props = node.memoizedProps;
    if (
      isRecord(props) &&
      isQueuedComposerMessage(props.item) &&
      typeof props.onEdit === "function" &&
      typeof props.onSendNow === "function" &&
      !seenIds.has(props.item.id)
    ) {
      seenIds.add(props.item.id);
      results.push({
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

  return results;
}

function extractComposerHooks(
  composerFiber: ReactFiberNode,
  agentId: string,
  renderedItems: readonly RenderedQueuedItem[],
): {
  queueHandle: QueueStoreHandle | null;
  dispatchNative: NativeSteerDispatcher | null;
} {
  let queueHandle: QueueStoreHandle | null = null;
  let dispatchNative: NativeSteerDispatcher | null = null;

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
    if (
      !dispatchNative &&
      isRecord(state) &&
      "current" in state &&
      isNativeSteerDispatcher(state.current)
    ) {
      dispatchNative = state.current;
    }

    if (queueHandle && dispatchNative) {
      break;
    }

    hook = hook.next ?? null;
  }

  return { queueHandle, dispatchNative };
}

export function inspectComposerFromInput(
  inputElement: HTMLTextAreaElement | HTMLInputElement,
): ComposerContextSnapshot | null {
  const startFiber = getReactFiber(inputElement);
  if (!startFiber) {
    return null;
  }

  let current: ReactFiberNode | null | undefined = startFiber;
  let messageInputFiber: ReactFiberNode | null = null;
  let messageInputProps: MessageInputPropsSnapshot | null = null;
  let composerFiber: ReactFiberNode | null = null;
  let steps = 0;

  while (current && steps < MAX_ANCESTOR_STEPS) {
    steps += 1;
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
    current = current.return;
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

  const renderedItems = composerFiber
    ? collectRenderedQueuedItems(composerFiber)
    : [];

  const { queueHandle, dispatchNative } = composerFiber
    ? extractComposerHooks(composerFiber, agentId, renderedItems)
    : { queueHandle: null, dispatchNative: null };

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
    queueHandle,
    renderedItems,
    dispatchNative,
    clearComposerAttachments: onChangeAttachments
      ? () => onChangeAttachments([])
      : null,
  };
}
