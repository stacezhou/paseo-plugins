import type {
  ComposerContextSnapshot,
  KeydownLikeEvent,
  MessageInputPropsSnapshot,
  QueuedComposerMessage,
} from "./types.ts";

export interface MergedQueuedPayload {
  readonly text: string;
  readonly attachments: readonly unknown[];
  readonly items: readonly QueuedComposerMessage[];
}

export type SteerQueuedResult =
  | { readonly status: "empty" }
  | { readonly status: "in_flight" }
  | { readonly status: "steered"; readonly count: number }
  | { readonly status: "failed"; readonly error: unknown };

export interface SteerExecutionOptions {
  readonly inFlightKeys: Set<string>;
  readonly sendViaSdk?: (
    serverId: string | null,
    agentId: string,
    text: string,
  ) => Promise<void>;
}

/**
 * Matches Paseo's own `mod-enter` shortcut: Cmd+Enter (macOS) or Ctrl+Enter (Win/Linux),
 * excluding Shift, Alt, IME composition, and key auto-repeat.
 */
export function isModEnterKeydown(event: KeydownLikeEvent): boolean {
  if (event.key !== "Enter") {
    return false;
  }
  if (!(event.metaKey || event.ctrlKey)) {
    return false;
  }
  if (event.shiftKey || event.altKey) {
    return false;
  }
  if (event.isComposing || event.keyCode === 229) {
    return false;
  }
  if (event.repeat) {
    return false;
  }
  return true;
}

/**
 * Only intercepts when Paseo is explicitly configured with:
 * - Send shortcut: Cmd/Ctrl+Enter (`mod-enter`)
 * - Send behavior while running: Queue (`queue`)
 * And the composer is currently empty, editable, and attached to a running agent.
 */
export function shouldInterceptEmptyModEnter(
  inputValue: string,
  messageInput: MessageInputPropsSnapshot,
): boolean {
  if (messageInput.sendShortcut !== "mod-enter") {
    return false;
  }
  if (messageInput.defaultSendBehavior !== "queue") {
    return false;
  }
  if (messageInput.isAgentRunning !== true) {
    return false;
  }
  if (
    messageInput.disabled ||
    messageInput.isSubmitDisabled ||
    messageInput.isSubmitLoading ||
    messageInput.readOnly
  ) {
    return false;
  }
  if (inputValue.trim().length > 0) {
    return false;
  }
  if (messageInput.hasExternalContent) {
    return false;
  }
  if (
    Array.isArray(messageInput.attachments) &&
    messageInput.attachments.length > 0
  ) {
    return false;
  }
  return true;
}

export function mergeQueuedMessages(
  items: readonly QueuedComposerMessage[],
): MergedQueuedPayload | null {
  if (items.length === 0) {
    return null;
  }

  const textParts: string[] = [];
  const attachments: unknown[] = [];

  for (const item of items) {
    const trimmed = item.text.trim();
    if (trimmed.length > 0) {
      textParts.push(trimmed);
    }
    if (Array.isArray(item.attachments) && item.attachments.length > 0) {
      attachments.push(...item.attachments);
    }
  }

  const mergedText = textParts.join("\n\n");
  if (mergedText.length === 0 && attachments.length === 0) {
    return null;
  }

  return {
    text: mergedText,
    attachments,
    items: [...items],
  };
}

export function readQueuedMessages(
  ctx: ComposerContextSnapshot,
): readonly QueuedComposerMessage[] {
  if (ctx.queueHandle) {
    try {
      const fromStore = ctx.queueHandle.read(ctx.agentId);
      if (Array.isArray(fromStore) && fromStore.length > 0) {
        return fromStore;
      }
    } catch {
      // Fall back to rendered items below
    }
  }
  return ctx.renderedItems.map((entry) => entry.item);
}

export async function steerAllQueuedMessages(
  ctx: ComposerContextSnapshot,
  options: SteerExecutionOptions,
): Promise<SteerQueuedResult> {
  const flightKey = `${ctx.serverId ?? "default"}:${ctx.agentId}`;
  if (options.inFlightKeys.has(flightKey)) {
    return { status: "in_flight" };
  }

  const queuedItems = readQueuedMessages(ctx);
  const merged = mergeQueuedMessages(queuedItems);
  if (!merged) {
    return { status: "empty" };
  }

  options.inFlightKeys.add(flightKey);

  const consumedIds = new Set(merged.items.map((item) => item.id));
  let dequeuedViaStore = false;

  try {
    if (ctx.queueHandle) {
      ctx.queueHandle.write((prevMap) => {
        const next = new Map(prevMap);
        const remaining = (prevMap.get(ctx.agentId) ?? []).filter(
          (entry) => !consumedIds.has(entry.id),
        );
        next.set(ctx.agentId, remaining);
        return next;
      });
      dequeuedViaStore = true;
    } else {
      // Fallback: remove each item via its native edit callback and clear composer.
      for (const entry of ctx.renderedItems) {
        if (consumedIds.has(entry.item.id)) {
          entry.onEdit(entry.item.id);
        }
      }
      if (ctx.clearComposerText) {
        ctx.clearComposerText();
      } else {
        ctx.messageInput.onChangeText?.("");
      }
      ctx.clearComposerAttachments?.();
    }

    if (ctx.dispatchNative) {
      await ctx.dispatchNative(
        ctx.agentId,
        merged.text,
        merged.attachments,
        "steer",
      );
    } else if (options.sendViaSdk && merged.attachments.length === 0) {
      await options.sendViaSdk(ctx.serverId, ctx.agentId, merged.text);
    } else {
      throw new Error(
        "Unable to dispatch queued message with attachments without native composer dispatcher.",
      );
    }

    return { status: "steered", count: merged.items.length };
  } catch (error) {
    if (dequeuedViaStore && ctx.queueHandle) {
      ctx.queueHandle.write((prevMap) => {
        const next = new Map(prevMap);
        const current = prevMap.get(ctx.agentId) ?? [];
        next.set(ctx.agentId, [...merged.items, ...current]);
        return next;
      });
    }
    return { status: "failed", error };
  } finally {
    options.inFlightKeys.delete(flightKey);
  }
}
