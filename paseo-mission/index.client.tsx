import { Text, View } from "react-native";
import type { PluginClientContext, PluginScreenProps, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { subscribeMission } from "./shared/contracts";
import { GoalsScreen } from "./client/goals-screen";
import { clearMissionSnapshot, setMissionSnapshot, useSharedMissionSnapshot } from "./client/mission-store";
import { ResourcesScreen } from "./client/resources-screen";
import { MissionWorkspaceBadge } from "./client/workspace-badge";

function CountTag({ count, color, bg }: { count: number; color: string; bg: string }) {
  if (count <= 0) return null;
  return (
    <View style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color, fontSize: 11, fontWeight: "700" }}>{count}</Text>
    </View>
  );
}

function GoalsSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const snapshot = useSharedMissionSnapshot();
  const attention = (snapshot?.goals ?? []).filter((g) => !g.archivedAt && (g.status === "blocked" || g.status === "review")).length;
  return (
    <SidebarRow
      icon="Target"
      label="目标"
      active={currentScreen?.screenId === "goals"}
      onPress={() => openScreen({ screenId: "goals" })}
      trailing={attention > 0 ? <CountTag count={attention} color={theme.colors.statusWarning} bg={theme.colors.surface2} /> : undefined}
    />
  );
}

function ResourcesSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const snapshot = useSharedMissionSnapshot();
  const pending = (snapshot?.operations ?? []).filter((o) => o.status === "pending").length;
  return (
    <SidebarRow
      icon="BookMarked"
      label="资源"
      active={currentScreen?.screenId === "resources"}
      onPress={() => openScreen({ screenId: "resources" })}
      trailing={pending > 0 ? <CountTag count={pending} color={theme.colors.statusWarning} bg={theme.colors.surface2} /> : undefined}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const subscription = client.subscribe(subscribeMission, {}, (snapshot) => {
    setMissionSnapshot(snapshot);
  });

  const ResourcesPage = (props: PluginScreenProps) => (
    <ResourcesScreen
      {...props}
      onOpenGoal={(goalId) => client.openScreen({ screenId: "goals", params: { goalId } })}
    />
  );

  const removeGoalsScreen = client.addScreen({ id: "goals", title: "目标", Component: GoalsScreen });
  const removeResourcesScreen = client.addScreen({ id: "resources", title: "资源", Component: ResourcesPage });
  const removeGoalsSidebar = client.addSidebarHeaderItem({ id: "goals", title: "目标", Component: GoalsSidebarItem });
  const removeResourcesSidebar = client.addSidebarHeaderItem({ id: "resources", title: "资源", Component: ResourcesSidebarItem });

  const removeBadge = client.addWorkspaceRowBadgeItem({
    id: "mission-status",
    title: "目标状态",
    icon: "Target",
    Component: MissionWorkspaceBadge,
  });

  return () => {
    removeBadge();
    removeResourcesSidebar();
    removeGoalsSidebar();
    removeResourcesScreen();
    removeGoalsScreen();
    subscription();
    clearMissionSnapshot();
  };
}
