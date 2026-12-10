import { useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import {
  useComposer,
  useNewWorkspace,
  useRpc,
  type PluginComposerItemProps,
  type PluginNewWorkspaceItemProps,
} from "@getpaseo/plugin/client";
import { Combobox } from "@getpaseo/plugin/client/ui";
import {
  buildAgentGoalBindingPatch,
  buildWorkspacePendingBindingPatch,
  parseAgentGoalBinding,
  parseWorkspacePendingBinding,
  type GoalBindingSelection,
} from "../shared/binding-metadata";
import { getSnapshot, type TrackerSnapshot } from "../shared/contracts";
import { fleetStore } from "./fleet-store";
import { setTrackerSnapshot, useSharedTrackerSnapshot } from "./goal-store";
import {
  buildIssueComboboxItems,
  collectGoalCandidates,
  resolveSelectedIssueValue,
  type IssueComboboxItem,
} from "./issue-picker";

function useIssueComboboxController(options: {
  currentHostId: string | null;
  binding: GoalBindingSelection | null;
}) {
  const { currentHostId, binding } = options;
  const rpcGetSnapshot = useRpc(getSnapshot);
  const hosts = useSyncExternalStore(fleetStore.subscribe, fleetStore.read, fleetStore.read);
  const sharedSnapshot = useSharedTrackerSnapshot();
  const sharedSnapshotRef = useRef<TrackerSnapshot | null>(sharedSnapshot);
  sharedSnapshotRef.current = sharedSnapshot;

  const candidates = useMemo(
    () => collectGoalCandidates(hosts, sharedSnapshot, currentHostId),
    [hosts, sharedSnapshot, currentHostId],
  );

  const value = useMemo(
    () => resolveSelectedIssueValue(binding, candidates, currentHostId),
    [binding, candidates, currentHostId],
  );

  const hasSelection = binding !== null;

  const search = useCallback(
    async ({ query }: { query: string }): Promise<readonly IssueComboboxItem[]> => {
      const liveHosts = fleetStore.read();
      let fallbackSnapshot = sharedSnapshotRef.current;
      const hasAnySnapshot = liveHosts.some((h) => h.snapshot !== null) || fallbackSnapshot !== null;
      if (!hasAnySnapshot) {
        const fetched = await rpcGetSnapshot({});
        setTrackerSnapshot(fetched);
        fallbackSnapshot = fetched;
      }
      const liveCandidates = collectGoalCandidates(liveHosts, fallbackSnapshot, currentHostId);
      return buildIssueComboboxItems({
        candidates: liveCandidates,
        query,
        currentHostId,
        hasSelection,
      });
    },
    [rpcGetSnapshot, currentHostId, hasSelection],
  );

  return { value, search };
}

/**
 * Field in the New workspace setup row (next to Project / Host / Worktree Base).
 * Stores the chosen Issue in workspace metadata so the first created agent automatically binds to it.
 */
export function NewWorkspaceIssueField({ host }: PluginNewWorkspaceItemProps) {
  const newWorkspace = useNewWorkspace();
  const currentHostId = newWorkspace.host.id || host?.id || null;
  const binding = useMemo(
    () => parseWorkspacePendingBinding(newWorkspace.metadata),
    [newWorkspace.metadata],
  );

  const { value, search } = useIssueComboboxController({ currentHostId, binding });

  const onSelect = useCallback(
    async ({ item }: { item: IssueComboboxItem }) => {
      if (item.clear) {
        await newWorkspace.setMetadata(buildWorkspacePendingBindingPatch(null));
        return;
      }
      await newWorkspace.setMetadata(
        buildWorkspacePendingBindingPatch({
          goalId: item.goalId,
          hubServerId: item.hubServerId,
          label: item.goalLabel,
        }),
      );
    },
    [newWorkspace],
  );

  return (
    <Combobox
      title="绑定 Issue"
      icon="Target"
      value={value}
      search={search}
      onSelect={onSelect}
    />
  );
}

/**
 * Composer control for creating a new draft agent inside an existing workspace
 * (and fallback for New workspace when addNewWorkspaceItem is unavailable).
 */
export function ComposerIssueField({
  host,
  includeNewWorkspace = false,
}: PluginComposerItemProps & { includeNewWorkspace?: boolean }) {
  const composer = useComposer();
  const sharedSnapshot = useSharedTrackerSnapshot();
  const currentHostId = host?.id || sharedSnapshot?.selfHostId || null;
  const binding = useMemo(
    () => parseAgentGoalBinding(composer.agent.metadata),
    [composer.agent.metadata],
  );

  const { value, search } = useIssueComboboxController({ currentHostId, binding });

  const onSelect = useCallback(
    async ({ item }: { item: IssueComboboxItem }) => {
      if (item.clear) {
        await composer.setMetadata(buildAgentGoalBindingPatch(null));
        return;
      }
      await composer.setMetadata(
        buildAgentGoalBindingPatch({
          goalId: item.goalId,
          hubServerId: item.hubServerId,
          label: item.goalLabel,
        }),
      );
    },
    [composer],
  );

  const visible =
    composer.context === "draft" ||
    (includeNewWorkspace && composer.context === "new-workspace");
  if (!visible) return null;

  return (
    <Combobox
      title="绑定 Issue"
      icon="Target"
      value={value}
      search={search}
      onSelect={onSelect}
    />
  );
}
