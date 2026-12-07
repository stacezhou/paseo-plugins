import type { PluginClientContext, PluginButtonRegistration } from "@getpaseo/plugin/client";
import { inspectComposerFromInput } from "./fiber.ts";
import type { InputExperienceSettings, PromptTemplate } from "./settings.ts";

interface TemplateAgent {
  id: string;
  hostId: string;
  workspaceId: string;
  status: string;
}

function readComposerState(agent: TemplateAgent) {
  if (typeof document === "undefined") return null;
  for (const input of document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(
    "textarea[data-composer-input], input[data-composer-input], [data-composer-input] textarea, [data-composer-input] input",
  )) {
    const snapshot = inspectComposerFromInput(input);
    if (snapshot?.agentId === agent.id && snapshot.serverId === agent.hostId) {
      return snapshot.messageInput;
    }
  }
  return null;
}

export async function applyPromptTemplate(
  client: Pick<PluginClientContext, "composers" | "paseo">,
  agent: TemplateAgent,
  template: PromptTemplate,
  action: InputExperienceSettings["templateAction"],
): Promise<void> {
  const composer = client.composers({ agentId: agent.id })[0];
  if (!composer || composer.context !== "agent") {
    throw new Error("此会话的输入框暂不可用，请重新打开会话后重试。");
  }
  const state = readComposerState(agent);
  if (state?.disabled || state?.readOnly || state?.isSubmitLoading) {
    throw new Error("输入框暂不可用，请稍后重试。");
  }
  if (action === "fill") {
    composer.insertText(template.prompt);
    // Insertion succeeded even when focus is unavailable (e.g. the tab closed).
    await composer.focus().catch(() => {});
    return;
  }
  const behavior = state?.defaultSendBehavior;
  if (behavior !== "queue" && behavior !== "steer" && behavior !== "interrupt") {
    throw new Error("无法读取此输入框的发送设置，请重新打开会话后重试。");
  }
  // Send only the template; the user's draft and attachments stay in the composer.
  await client.paseo.agents.ref(agent.id).send(template.prompt, {
    activeTurnBehavior: behavior,
  });
}

/** Several visible composers can mount the same host contribution. Share pills. */
export function createPromptTemplateController(client: PluginClientContext) {
  let nextAgentId = 0;
  const entries = new Map<string, {
    id: number;
    owners: Map<symbol, { agent: TemplateAgent; settings: InputExperienceSettings }>;
    pills: PluginButtonRegistration[];
  }>();
  const sending = new Set<string>();

  function render(key: string) {
    const entry = entries.get(key)!;
    for (const pill of entry.pills) pill.remove();
    entry.pills = [];
    const current = [...entry.owners.values()].at(-1);
    if (!current) return;
    const { agent, settings } = current;
    for (const [index, template] of settings.templates.entries()) {
      entry.pills.push(client.addComposerPill({
        id: `prompt-template-${entry.id}-${index}`,
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        button: {
          title: `${settings.templateAction === "send" ? "发送" : "填入"}：${template.name}`,
          label: template.name,
          icon: settings.templateAction === "send" ? "Send" : "TextCursorInput",
          disabled: agent.status === "closed" || agent.status === "initializing",
          behavior: {
            kind: "action",
            async onPress() {
              if (sending.has(key)) return;
              sending.add(key);
              try {
                await applyPromptTemplate(client, agent, template, settings.templateAction);
              } finally {
                sending.delete(key);
              }
            },
          },
        },
      }));
    }
  }

  return {
    acquire(agent: TemplateAgent, settings: InputExperienceSettings) {
      const key = `${agent.hostId}:${agent.id}`;
      let entry = entries.get(key);
      if (!entry) {
        entry = { id: nextAgentId++, owners: new Map(), pills: [] };
        entries.set(key, entry);
      }
      const token = Symbol();
      const previous = [...entry.owners.values()].at(-1);
      entry.owners.set(token, { agent, settings });
      if (!previous || previous.settings !== settings || previous.agent.status !== agent.status ||
        previous.agent.workspaceId !== agent.workspaceId) render(key);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (!entry.owners.delete(token)) return;
        if (entry.owners.size === 0) {
          for (const pill of entry.pills) pill.remove();
          entries.delete(key);
        }
      };
    },
    dispose() {
      for (const entry of entries.values()) {
        for (const pill of entry.pills) pill.remove();
        entry.owners.clear();
      }
      entries.clear();
    },
  };
}
