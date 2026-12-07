import type { PluginHostNavigationActions } from "@getpaseo/plugin/client";

export function openGoalSession(navigation: PluginHostNavigationActions | undefined, serverId: string, agentId: string): void {
  navigation?.openAgent({ agentId, serverId: serverId && serverId !== "local" ? serverId : undefined });
}
