import { useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import {
  type PluginAgentPanelProps,
  type PluginClientContext,
  type PluginComposerItemProps,
  type PluginSidebarItemProps,
  type PluginScreenProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { evaluateGoalRadar } from "./shared/health";
import { AgentGoalPanel } from "./client/agent-goal-panel";
import { clearTrackerSnapshot, setTrackerSnapshot } from "./client/goal-store";
import { ResourceHostProvider, connectResourceTracker, useResourceStore } from "./client/resource-store";
import { GoalsScreen } from "./client/goals-screen";
import { ResourcesScreen } from "./client/resources-screen";
import { buildPalette } from "./client/theme";
import { GoalWorkspaceBadge } from "./client/workspace-badge";
import { fleetStore, mergeFleet } from "./client/fleet-store";
import { fleetScreen } from "./client/fleet-screen";
import { connectFleetTracker } from "./client/fleet-connection";
import { ComposerIssueField, NewWorkspaceIssueField } from "./client/issue-combobox";
import { IssueComposerPill } from "./client/composer-pill";
import { GoalSettingsScreen } from "./client/settings-screen";
import { NotificationSettingsScreen } from "./client/notification-settings";
import { IssueHubSettingsScreen } from "./client/hub-settings";

function CountTag({ count, color, bg }: { count: number; color: string; bg: string }) {
  if (count <= 0) return null;
  return (
    <View style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color, fontSize: 11, fontWeight: "700" }}>{count}</Text>
    </View>
  );
}

import { getGoalOpenAttentions } from "./client/linear-view-model";

function GoalsSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const hosts = useSyncExternalStore(fleetStore.subscribe, fleetStore.read, fleetStore.read);
  const snapshot = mergeFleet(hosts, null);
  const radar = snapshot ? evaluateGoalRadar(snapshot.goals, snapshot.liveSessions) : null;
  let attentionGoalCount = 0;
  let runningCount = 0;
  if (snapshot && radar) {
    for (const g of snapshot.goals) {
      if (g.archivedAt) continue;
      if (getGoalOpenAttentions(g, snapshot.liveSessions, radar).length > 0) {
        attentionGoalCount += 1;
      }
    }
    for (const info of radar.values()) {
      if (info.subtreeRunning > 0) runningCount += 1;
    }
  }

  const trailing =
    attentionGoalCount > 0 ? (
      <CountTag count={attentionGoalCount} color={theme.colors.statusDanger} bg={theme.colors.surface2} />
    ) : runningCount > 0 ? (
      <CountTag count={runningCount} color={theme.colors.statusSuccess} bg={theme.colors.surface2} />
    ) : undefined;

  return (
    <SidebarRow
      icon="Target"
      label="目标"
      active={currentScreen?.screenId === "goals"}
      onPress={() => openScreen({ screenId: "goals" })}
      trailing={trailing}
    />
  );
}

function ResourcesSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const { snapshot } = useResourceStore();
  let openProposals = 0;
  let hasCritical = false;
  let queuedCount = 0;

  if (snapshot) {
    for (const p of snapshot.proposals ?? []) {
      if (p.status === "open") {
        openProposals += 1;
        if (p.severity === "critical") hasCritical = true;
      }
    }
    for (const queue of Object.values(snapshot.queueOrder ?? {})) {
      queuedCount += queue.length;
    }
  }

  const trailing =
    openProposals > 0 ? (
      <CountTag
        count={openProposals}
        color={hasCritical ? theme.colors.statusDanger : theme.colors.statusWarning}
        bg={theme.colors.surface2}
      />
    ) : queuedCount > 0 ? (
      <CountTag count={queuedCount} color={theme.colors.statusWarning} bg={theme.colors.surface2} />
    ) : undefined;

  return (
    <SidebarRow
      icon="Cpu"
      label="资源"
      active={currentScreen?.screenId === "resources"}
      onPress={() => openScreen({ screenId: "resources" })}
      trailing={trailing}
    />
  );
}

function ResourcesStandaloneScreen(props: PluginScreenProps) {
  const hosts = useSyncExternalStore(fleetStore.subscribe, fleetStore.read, fleetStore.read);
  const snapshot = mergeFleet(hosts, null);
  const colors = props.theme.colors;
  const palette = buildPalette(colors);
  return (
    <ResourceHostProvider hostId={props.host.id}>
      <View style={{ flex: 1, backgroundColor: palette.canvas }}>
        <ResourcesScreen
          goals={snapshot?.goals ?? []}
          liveSessions={snapshot?.liveSessions ?? {}}
          selfHostId={snapshot?.selfHostId ?? props.host.id}
          colors={colors}
          palette={palette}
        />
      </View>
    </ResourceHostProvider>
  );
}

export default function contribute(client: PluginClientContext) {
  const disconnectTracker = connectFleetTracker(client, fleetStore, setTrackerSnapshot);
  const disconnectResources = connectResourceTracker(client);
  const removeSettings = client.addSettingsScreen({
    id: "issue-display",
    title: "Issue 视图",
    icon: "SlidersHorizontal",
    Component: GoalSettingsScreen,
  });
  const removeNotificationSettings = client.addSettingsScreen({
    id: "inbox-notifications",
    title: "Inbox 通知",
    icon: "Bell",
    Component: NotificationSettingsScreen,
  });
  const removeHubSettings = client.addSettingsScreen({
    id: "issue-hub",
    title: "主机模式",
    icon: "Cloud",
    Component: IssueHubSettingsScreen,
  });

  const BoundAgentPanel = (props: PluginAgentPanelProps) => (
    <AgentGoalPanel
      {...props}
      onOpenGoal={(goalId) => fleetScreen.open({ screenId: "goals", params: { goalId, goalHostId: props.host.id } })}
    />
  );

  const BoundGoalsScreen = (props: PluginScreenProps) => (
    <ResourceHostProvider hostId={props.host.id}>
      <GoalsScreen {...props} />
    </ResourceHostProvider>
  );

  const removeFleetScreen = fleetScreen.register(() => {
    const removeScreen = client.addScreen({ id: "goals", title: "目标", Component: BoundGoalsScreen });
    const removeSidebar = client.addSidebarHeaderItem({ id: "goals", title: "目标", Component: GoalsSidebarItem });
    const removeResourcesScreen = client.addScreen({ id: "resources", title: "资源", Component: ResourcesStandaloneScreen });
    const removeResourcesSidebar = client.addSidebarHeaderItem({ id: "resources", title: "资源", Component: ResourcesSidebarItem });
    return () => {
      removeResourcesSidebar();
      removeResourcesScreen();
      removeSidebar();
      removeScreen();
    };
  }, (input) => client.openScreen(input));
  const removeAgentPanel = client.addAgentPanel({
    id: "goal-tracker",
    title: "关联目标",
    icon: "Target",
    Component: BoundAgentPanel,
  });
  const removeBadge = client.addWorkspaceRowBadgeItem({
    id: "goal-status",
    title: "目标状态",
    icon: "Target",
    Component: GoalWorkspaceBadge,
  });
  const hasNewWorkspaceItem = typeof client.addNewWorkspaceItem === "function";
  const removeNewWorkspaceIssue = hasNewWorkspaceItem
    ? client.addNewWorkspaceItem({ id: "bind-issue", Component: NewWorkspaceIssueField })
    : () => {};
  const BoundComposerIssueField = (props: PluginComposerItemProps) => (
    <ComposerIssueField {...props} includeNewWorkspace={!hasNewWorkspaceItem} />
  );
  const removeComposerIssue = typeof client.addComposerItem === "function"
    ? client.addComposerItem({ id: "bind-issue", Component: BoundComposerIssueField })
    : () => {};
  const removeComposerPill = typeof client.addComposerPillItem === "function"
    ? client.addComposerPillItem({ id: "issue-computation", title: "后台任务", Component: IssueComposerPill })
    : () => {};

  return () => {
    removeHubSettings();
    removeNotificationSettings();
    disconnectResources();
    disconnectTracker();
    removeComposerPill();
    removeComposerIssue();
    removeNewWorkspaceIssue();
    removeBadge();
    removeAgentPanel();
    removeFleetScreen();
    removeSettings();
    clearTrackerSnapshot();
  };
}
