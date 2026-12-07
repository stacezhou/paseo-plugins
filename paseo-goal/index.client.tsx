import { Text, View } from "react-native";
import type { PluginAgentPanelProps, PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { subscribeTracker } from "./shared/contracts";
import { evaluateGoalRadar } from "./shared/health";
import { AgentGoalPanel } from "./client/agent-goal-panel";
import { clearTrackerSnapshot, setTrackerSnapshot, useSharedTrackerSnapshot } from "./client/goal-store";
import { GoalsScreen } from "./client/goals-screen";
import { GoalWorkspaceBadge } from "./client/workspace-badge";

function CountTag({ count, color, bg }: { count: number; color: string; bg: string }) {
  if (count <= 0) return null;
  return (
    <View style={{ minWidth: 18, height: 18, paddingHorizontal: 5, borderRadius: 9, backgroundColor: bg, alignItems: "center", justifyContent: "center" }}>
      <Text style={{ color, fontSize: 11, fontWeight: "700" }}>{count}</Text>
    </View>
  );
}

function GoalsSidebarItem({ currentScreen, openScreen, theme }: PluginSidebarItemProps) {
  const snapshot = useSharedTrackerSnapshot();
  const radar = snapshot ? evaluateGoalRadar(snapshot.goals, snapshot.liveSessions) : null;
  let blockerCount = 0;
  let runningCount = 0;
  if (radar) {
    for (const info of radar.values()) {
      if (info.level === "blocker") blockerCount += 1;
      else if (info.level === "on_track" && info.subtreeRunning > 0) runningCount += 1;
    }
  }

  const trailing =
    blockerCount > 0 ? (
      <CountTag count={blockerCount} color={theme.colors.statusDanger} bg={theme.colors.surface2} />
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

export default function contribute(client: PluginClientContext) {
  const subscription = client.subscribe(subscribeTracker, {}, (snapshot) => {
    setTrackerSnapshot(snapshot);
  });

  const BoundAgentPanel = (props: PluginAgentPanelProps) => (
    <AgentGoalPanel
      {...props}
      onOpenGoal={(goalId) => client.openScreen({ screenId: "goals", params: { goalId } })}
    />
  );

  const removeScreen = client.addScreen({ id: "goals", title: "目标推进雷达", Component: GoalsScreen });
  const removeSidebar = client.addSidebarHeaderItem({ id: "goals", title: "目标", Component: GoalsSidebarItem });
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

  return () => {
    removeBadge();
    removeAgentPanel();
    removeSidebar();
    removeScreen();
    subscription();
    clearTrackerSnapshot();
  };
}
