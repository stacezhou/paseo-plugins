import {
  getPaseoClient,
  type PluginClientContext,
} from "@getpaseo/plugin/client";
import type { PluginCleanup } from "@getpaseo/plugin";
import { registerPromptTemplates } from "./client/contributions.jsx";
import {
  findComposerInputElement,
  inspectComposerFromInput,
} from "./client/fiber.ts";
import {
  isModEnterKeydown,
  readQueuedMessages,
  shouldInterceptEmptyModEnter,
  steerAllQueuedMessages,
} from "./client/steer-queued.ts";

interface RegisteredClient {
  readonly client: PluginClientContext;
  readonly resolveHostClient: (
    serverId: string,
  ) => ReturnType<typeof getPaseoClient> | null;
}

interface GlobalSteerManager {
  readonly registrations: Set<RegisteredClient>;
  readonly inFlightKeys: Set<string>;
  readonly onKeyDown: (event: KeyboardEvent) => void;
  attached: boolean;
}

const MANAGER_SYMBOL = Symbol.for("paseo-input-experience.manager.v1");

function sendViaRegisteredSdk(
  manager: GlobalSteerManager,
  serverId: string | null,
  agentId: string,
  text: string,
): Promise<void> {
  if (serverId) {
    for (const reg of manager.registrations) {
      const hostClient = reg.resolveHostClient(serverId);
      if (hostClient) {
        return hostClient.agents.ref(agentId).send(text, {
          activeTurnBehavior: "steer",
        });
      }
    }
  }

  for (const reg of manager.registrations) {
    return reg.client.paseo.agents.ref(agentId).send(text, {
      activeTurnBehavior: "steer",
    });
  }

  return Promise.reject(new Error("No active Paseo client available for steer."));
}

function getOrCreateManager(): GlobalSteerManager {
  const globalRecord = globalThis as Record<symbol, unknown>;
  const existing = globalRecord[MANAGER_SYMBOL] as
    | GlobalSteerManager
    | undefined;
  // Share active installations, but recreate the handler after unload/reload so
  // it closes over the updated plugin code rather than the previous bundle.
  if (existing && existing.registrations.size > 0) {
    return existing;
  }

  const manager: GlobalSteerManager = {
    registrations: new Set(),
    inFlightKeys: existing?.inFlightKeys ?? new Set(),
    attached: false,
    onKeyDown(event: KeyboardEvent) {
      if (typeof document === "undefined") {
        return;
      }
      if (!isModEnterKeydown(event)) {
        return;
      }

      const input = findComposerInputElement(event.target, document);
      if (!input) {
        return;
      }

      const ctx = inspectComposerFromInput(input);
      if (!ctx) {
        return;
      }

      if (!shouldInterceptEmptyModEnter(input.value, ctx.messageInput)) {
        return;
      }

      if (readQueuedMessages(ctx).length === 0) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      void steerAllQueuedMessages(ctx, {
        inFlightKeys: manager.inFlightKeys,
        sendViaSdk: (serverId, agentId, text) =>
          sendViaRegisteredSdk(manager, serverId, agentId, text),
      }).then((result) => {
        if (result.status === "failed") {
          console.error(
            "[paseo-input-experience] Failed to steer queued messages:",
            result.error,
          );
        }
        try {
          input.focus();
        } catch {
          // Ignore focus failures if the composer unmounted
        }
      });
    },
  };

  globalRecord[MANAGER_SYMBOL] = manager;
  return manager;
}

export default function contribute(client: PluginClientContext): PluginCleanup {
  const removeTemplates = registerPromptTemplates(client);
  // Only desktop (Electron) and web runtimes have DOM keyboard events.
  if (
    typeof document === "undefined" ||
    typeof document.addEventListener !== "function"
  ) {
    return removeTemplates;
  }

  const manager = getOrCreateManager();
  const registration: RegisteredClient = {
    client,
    resolveHostClient(serverId: string) {
      try {
        return getPaseoClient(serverId);
      } catch {
        return null;
      }
    },
  };

  manager.registrations.add(registration);
  if (!manager.attached) {
    document.addEventListener("keydown", manager.onKeyDown, true);
    manager.attached = true;
  }

  return () => {
    removeTemplates();
    manager.registrations.delete(registration);
    if (manager.registrations.size === 0 && manager.attached) {
      document.removeEventListener("keydown", manager.onKeyDown, true);
      manager.attached = false;
    }
  };
}
