export interface QueuedComposerMessage {
  readonly id: string;
  readonly text: string;
  readonly attachments: readonly unknown[];
}

export interface HostAgentQueueSender {
  readonly kind: string;
  readonly [key: string]: unknown;
}

export interface HostAgentQueueItem {
  readonly id: string;
  readonly text: string;
  readonly attachments?: readonly unknown[];
  readonly sender?: HostAgentQueueSender;
  readonly state?: string;
  readonly held?: boolean;
  readonly providerSwitch?: unknown;
}

export interface HostAgentQueueSnapshot {
  readonly status?: string;
  readonly held?: boolean;
  readonly items: readonly HostAgentQueueItem[];
  readonly busy?: ReadonlySet<string>;
}

export type HostQueueWithdrawResult =
  | null
  | { readonly withdrawn: true; readonly item: HostAgentQueueItem }
  | { readonly withdrawn: false; readonly reason: string };

export type HostQueuePromoteResult =
  | null
  | { readonly promoted: true }
  | { readonly promoted: false; readonly reason: string };

export interface HostAgentQueueModel {
  getSnapshot(): HostAgentQueueSnapshot;
  subscribe(listener: () => void): () => void;
  withdraw(
    messageId: string,
    options?: { optimistic?: boolean },
  ): Promise<HostQueueWithdrawResult>;
  promote(
    messageId: string,
    activeTurnBehavior: "steer" | "interrupt",
  ): Promise<HostQueuePromoteResult>;
}

export interface QueueStoreHandle {
  read(agentId: string): readonly QueuedComposerMessage[];
  write(
    updater: (
      prev: Map<string, QueuedComposerMessage[]>,
    ) => Map<string, QueuedComposerMessage[]>,
  ): void;
}

export type NativeSteerDispatcher = (
  agentId: string,
  text: string,
  attachments: readonly unknown[],
  activeTurnBehavior: "steer" | "interrupt",
) => Promise<void>;

export interface RenderedQueuedItem {
  readonly item: QueuedComposerMessage;
  readonly onEdit: (messageId: string) => void;
  readonly onSendNow: (messageId: string) => void;
}

export interface MessageInputPropsSnapshot {
  readonly voiceServerId?: string;
  readonly voiceAgentId?: string;
  readonly isAgentRunning?: boolean;
  readonly defaultSendBehavior?: string;
  readonly sendShortcut?: string;
  readonly value?: string;
  readonly attachments?: readonly unknown[];
  readonly hasExternalContent?: boolean;
  readonly disabled?: boolean;
  readonly isSubmitDisabled?: boolean;
  readonly isSubmitLoading?: boolean;
  readonly readOnly?: boolean;
  readonly onChangeText?: (text: string) => void;
}

export interface ComposerContextSnapshot {
  readonly serverId: string | null;
  readonly agentId: string;
  readonly messageInput: MessageInputPropsSnapshot;
  readonly hostQueueModel?: HostAgentQueueModel | null;
  readonly queueHandle: QueueStoreHandle | null;
  readonly renderedItems: readonly RenderedQueuedItem[];
  readonly dispatchNative: NativeSteerDispatcher | null;
  readonly clearComposerText?: (() => void) | null;
  readonly clearComposerAttachments: (() => void) | null;
}

export interface KeydownLikeEvent {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly repeat?: boolean;
  readonly target: EventTarget | null;
  preventDefault(): void;
  stopPropagation(): void;
  stopImmediatePropagation?(): void;
}
