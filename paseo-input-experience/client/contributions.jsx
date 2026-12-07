import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useAgent, useAgents, useSettings } from "@getpaseo/plugin/client";
import { inputExperienceSettings } from "./settings.ts";
import { createPromptTemplateController } from "./prompt-templates.ts";
import { InputExperienceSettingsScreen } from "./settings-screen.jsx";

export function registerPromptTemplates(client) {
  const controller = createPromptTemplateController(client);
  const owners = new Map();

  function AgentTemplates({ agentRef, values }) {
    const agent = useAgent(agentRef);
    useEffect(() => {
      if (!agent) return;
      return controller.acquire(agent, values);
    }, [agentRef.key, agent?.workspaceId, agent?.status, values]);
    return null;
  }

  function HostTemplates({ host }) {
    const settings = useSettings(inputExperienceSettings);
    const revision = settings.status === "ready" ? settings.revision : null;
    // useSettings parses a fresh object each render. Only a saved revision
    // should replace buttons; typing in the composer must keep them mounted.
    const values = useMemo(() => settings.status === "ready" ? settings.values : null, [revision]);
    const agents = useAgents({ hosts: [host.id], where: (agent) => !agent.background && agent.status !== "closed" });
    if (!values || values.templates.length === 0) return null;
    return agents.map((agentRef) => <AgentTemplates key={agentRef.key} agentRef={agentRef} values={values} />);
  }

  // Only one pane observes host-wide settings and agents. Another takes over
  // when that pane closes, without multiplying agent subscriptions per pane.
  function TemplateOwner(props) {
    const [token] = useState(() => Symbol());
    const subscribe = useCallback((notify) => {
      owners.set(token, notify);
      for (const listener of owners.values()) listener();
      return () => {
        owners.delete(token);
        for (const listener of owners.values()) listener();
      };
    }, [token]);
    const isOwner = useSyncExternalStore(subscribe, () => owners.keys().next().value === token, () => false);
    return isOwner ? <HostTemplates {...props} /> : null;
  }

  function PromptTemplates(props) {
    return props.layout.platform === "web" ? <TemplateOwner {...props} /> : null;
  }

  const removeSettings = client.addSettingsScreen({
    id: "input-experience",
    title: "输入框体验优化",
    icon: "TextCursorInput",
    Component: InputExperienceSettingsScreen,
  });
  const removeTemplates = client.addComposerItem({ id: "prompt-templates", Component: PromptTemplates });
  return () => {
    removeTemplates();
    owners.clear();
    controller.dispose();
    removeSettings();
  };
}
