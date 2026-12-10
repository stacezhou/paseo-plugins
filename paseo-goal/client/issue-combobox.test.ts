import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as bindingMetadata from "../shared/binding-metadata.ts";
import { goalSchema, trackerSnapshotSchema, type Goal, type TrackerSnapshot } from "../shared/contracts.ts";
import * as fleetStoreModule from "./fleet-store.ts";
import * as issuePicker from "./issue-picker.ts";

function makeSnapshot(
  hostId: string,
  hostLabel: string,
  goals: Array<Partial<Goal> & { id: string; title: string }>,
): TrackerSnapshot {
  return trackerSnapshotSchema.parse({
    selfHostId: hostId,
    selfHostLabel: hostLabel,
    hosts: [{ serverId: hostId, label: hostLabel, self: true, status: "online" }],
    goals: goals.map((g) =>
      goalSchema.parse({
        createdAt: "2026-12-01T00:00:00Z",
        updatedAt: "2026-12-01T00:00:00Z",
        ...g,
      }),
    ),
    liveSessions: {},
  });
}

function loadIssueCombobox(env: {
  composer?: Record<string, unknown>;
  newWorkspace?: Record<string, unknown>;
  rpcGetSnapshot?: () => Promise<TrackerSnapshot>;
  rpcRefreshSessions?: () => Promise<TrackerSnapshot>;
  fleetStore: fleetStoreModule.FleetStore;
  sharedSnapshot: TrackerSnapshot | null;
}) {
  const require = createRequire(import.meta.url);
  let sharedSnap = env.sharedSnapshot;
  const react = {
    useCallback: <T,>(fn: T) => fn,
    useMemo: <T,>(compute: () => T) => compute(),
    useRef: <T,>(initial: T) => ({ current: initial }),
    useSyncExternalStore: <T,>(_sub: unknown, get: () => T) => get(),
  };

  const module = { exports: {} as Record<string, any> };
  const source = ts.transpileModule(
    readFileSync(new URL("./issue-combobox.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;

  runInNewContext(source, {
    exports: module.exports,
    module,
    require: (id: string) => {
      if (id === "react") return react;
      if (id === "@getpaseo/plugin/client") {
        return {
          useComposer: () => env.composer,
          useNewWorkspace: () => env.newWorkspace,
          useRpc: (contract: { name?: string }) => {
            if (contract?.name === "goal.sessions.refresh") {
              return env.rpcRefreshSessions ?? (async () => makeSnapshot("host-a", "Host A", []));
            }
            return env.rpcGetSnapshot ?? (async () => makeSnapshot("host-a", "Host A", []));
          },
        };
      }
      if (id === "@getpaseo/plugin/client/ui") {
        return { Combobox: "Combobox" };
      }
      if (id === "../shared/binding-metadata") return bindingMetadata;
      if (id === "../shared/contracts") {
        return {
          getSnapshot: { name: "goal.snapshot" },
          refreshSessions: { name: "goal.sessions.refresh" },
        };
      }
      if (id === "./fleet-store") return { ...fleetStoreModule, fleetStore: env.fleetStore };
      if (id === "./goal-store") {
        return {
          setTrackerSnapshot: (next: TrackerSnapshot | null) => {
            sharedSnap = next;
          },
          useSharedTrackerSnapshot: () => sharedSnap,
        };
      }
      if (id === "./issue-picker") return issuePicker;
      return require(id);
    },
  });

  return {
    NewWorkspaceIssueField: module.exports.NewWorkspaceIssueField,
    ComposerIssueField: module.exports.ComposerIssueField,
    getSharedSnapshot: () => sharedSnap,
  };
}

describe("issue combobox picker", () => {
  it("sorts active issues first, hides archived, includes done on search, and shows host labels across hosts", () => {
    const store = new fleetStoreModule.FleetStore();
    const regA = store.register("host-a", "MacBook", null);
    regA.update(
      makeSnapshot("host-a", "MacBook", [
        { id: "g-todo", identifier: "G-1", title: "补单测", status: "todo", updatedAt: "2026-12-08T10:00:00Z" },
        {
          id: "g-prog",
          identifier: "G-2",
          title: "修复登录态失效",
          status: "in_progress",
          progress: 40,
          labels: ["auth", "urgent", "extra"],
          updatedAt: "2026-12-09T10:00:00Z",
        },
        { id: "g-done", identifier: "G-3", title: "已完成旧需求", status: "done", updatedAt: "2026-12-10T10:00:00Z" },
        {
          id: "g-arch",
          identifier: "G-4",
          title: "已归档需求",
          status: "todo",
          archivedAt: "2026-12-09T00:00:00Z",
          updatedAt: "2026-12-10T12:00:00Z",
        },
      ]),
    );
    const regB = store.register("host-b", "GPU Server", null);
    regB.update(
      makeSnapshot("host-b", "GPU Server", [
        {
          id: "g-remote",
          identifier: "G-9",
          title: "训练脚本调优",
          status: "in_progress",
          updatedAt: "2026-12-10T09:00:00Z",
        },
      ]),
    );

    const candidates = issuePicker.collectGoalCandidates(store.read(), null, "host-a");
    const defaultItems = issuePicker.buildIssueComboboxItems({
      candidates,
      query: "",
      currentHostId: "host-a",
      hasSelection: false,
    });

    assert.deepEqual(
      defaultItems.map((item) => item.id),
      ["host-a:g-prog", "host-b:g-remote", "host-a:g-todo"],
    );
    assert.equal(defaultItems[0].label, "G-2 修复登录态失效");
    assert.equal(defaultItems[0].description, "推进中 · 40% · #auth #urgent");
    assert.equal(defaultItems[1].description, "推进中 · GPU Server");

    // Searching finds done issues and supports identifier/label matching, while still hiding archived.
    const searchDone = issuePicker.buildIssueComboboxItems({
      candidates,
      query: "G-3",
      currentHostId: "host-a",
      hasSelection: true,
    });
    assert.deepEqual(
      searchDone.map((item) => item.id),
      ["host-a:g-done"],
    );

    // When an issue is selected and query is empty, prepends clear option.
    const withClear = issuePicker.buildIssueComboboxItems({
      candidates,
      query: "",
      currentHostId: "host-a",
      hasSelection: true,
    });
    assert.equal(withClear[0].id, issuePicker.CLEAR_ISSUE_ITEM_ID);
    assert.equal(withClear[0].clear, true);
  });

  it("wires NewWorkspaceIssueField to workspace metadata with RPC fallback and clear support", async () => {
    const store = new fleetStoreModule.FleetStore();
    let workspaceMetadata: Record<string, unknown> = {};
    let rpcCalls = 0;

    const newWorkspace = {
      host: { id: "host-a", label: "MacBook" },
      project: { id: "proj-1", name: "paseo-plugins" },
      isolation: "worktree",
      baseRef: { type: "branch", name: "main" },
      branch: null,
      get metadata() {
        return workspaceMetadata;
      },
      async setMetadata(patch: Record<string, unknown>) {
        workspaceMetadata = { ...workspaceMetadata, ...patch };
        for (const [k, v] of Object.entries(workspaceMetadata)) {
          if (v === null) delete workspaceMetadata[k];
        }
      },
    };

    const { NewWorkspaceIssueField } = loadIssueCombobox({
      newWorkspace,
      fleetStore: store,
      sharedSnapshot: null,
      rpcGetSnapshot: async () => {
        rpcCalls += 1;
        return makeSnapshot("host-a", "MacBook", [
          { id: "goal-42", identifier: "G-42", title: "支持新建会话绑定 Issue", status: "in_progress" },
        ]);
      },
    });

    const initialEl = NewWorkspaceIssueField({ host: { id: "host-a", label: "MacBook" } });
    assert.equal(initialEl.type, "Combobox");
    assert.equal(initialEl.props.title, "绑定 Issue");
    assert.equal(initialEl.props.icon, "Target");
    assert.equal(initialEl.props.value, null);

    const results = await initialEl.props.search({ query: "" });
    assert.equal(rpcCalls, 1);
    assert.equal(results.length, 1);
    assert.equal(results[0].label, "G-42 支持新建会话绑定 Issue");

    await initialEl.props.onSelect({ item: results[0] });
    const parsed = bindingMetadata.parseWorkspacePendingBinding(workspaceMetadata);
    assert.ok(parsed);
    assert.equal(parsed.goalId, "goal-42");
    assert.equal(parsed.hubServerId, "host-a");
    assert.equal(parsed.label, "G-42 支持新建会话绑定 Issue");
    assert.ok(parsed.nonce.length > 0);

    const selectedEl = NewWorkspaceIssueField({ host: { id: "host-a", label: "MacBook" } });
    assert.deepEqual(selectedEl.props.value, {
      id: "host-a:goal-42",
      label: "G-42 支持新建会话绑定 Issue",
    });

    const nextResults = await selectedEl.props.search({ query: "" });
    assert.equal(nextResults[0].clear, true);
    await selectedEl.props.onSelect({ item: nextResults[0] });
    assert.equal(bindingMetadata.parseWorkspacePendingBinding(workspaceMetadata), null);
  });

  it("renders ComposerIssueField for both draft and running agents, and syncs live switches and unbinds", async () => {
    const store = new fleetStoreModule.FleetStore();
    const refreshCalls: string[] = [];
    const snapA = makeSnapshot("host-a", "MacBook", [
      { id: "goal-7", identifier: "G-7", title: "优化对话框体验", status: "todo", updatedAt: "2026-12-10T09:00:00Z" },
      { id: "goal-8", identifier: "G-8", title: "支持随时切换绑定", status: "in_progress", updatedAt: "2026-12-10T10:00:00Z" },
    ]);
    const snapB = makeSnapshot("host-b", "GPU Server", [
      { id: "goal-9", identifier: "G-9", title: "远端训练任务", status: "in_progress", updatedAt: "2026-12-10T11:00:00Z" },
    ]);
    const regA = store.register("host-a", "MacBook", {
      rpc: async () => {
        refreshCalls.push("host-a");
        return snapA;
      },
    } as any);
    regA.update(snapA);
    const regB = store.register("host-b", "GPU Server", {
      rpc: async () => {
        refreshCalls.push("host-b");
        return snapB;
      },
    } as any);
    regB.update(snapB);

    let agentMetadata: Record<string, unknown> = {};
    let metadataWrites = 0;
    const makeComposer = (context: "agent" | "draft" | "new-workspace") => ({
      context,
      agent: {
        provider: "codex",
        model: null,
        mode: null,
        thinking: null,
        options: {},
        get metadata() {
          return agentMetadata;
        },
      },
      async setMetadata(patch: Record<string, unknown>) {
        metadataWrites += 1;
        agentMetadata = { ...agentMetadata, ...patch };
        for (const [k, v] of Object.entries(agentMetadata)) {
          if (v === null) delete agentMetadata[k];
        }
      },
    });

    // Hidden on new-workspace by default because NewWorkspaceIssueField owns that screen.
    const { ComposerIssueField: NewWsHiddenField } = loadIssueCombobox({
      composer: makeComposer("new-workspace"),
      fleetStore: store,
      sharedSnapshot: null,
    });
    assert.equal(NewWsHiddenField({ host: { id: "host-a", label: "MacBook" } }), null);
    assert.equal(
      NewWsHiddenField({ host: { id: "host-a", label: "MacBook" }, includeNewWorkspace: true }).type,
      "Combobox",
    );

    // Draft composer writes agent metadata without calling refreshSessions yet.
    const { ComposerIssueField: DraftField } = loadIssueCombobox({
      composer: makeComposer("draft"),
      fleetStore: store,
      sharedSnapshot: null,
    });
    const draftEl = DraftField({ host: { id: "host-a", label: "MacBook" } });
    assert.equal(draftEl.type, "Combobox");
    const draftItems = await draftEl.props.search({ query: "G-7" });
    assert.equal(draftItems.length, 1);
    await draftEl.props.onSelect({ item: draftItems[0] });
    assert.equal(refreshCalls.length, 0);

    const parsedDraft = bindingMetadata.parseAgentGoalBinding(agentMetadata);
    assert.ok(parsedDraft);
    assert.equal(parsedDraft.goalId, "goal-7");
    assert.equal(parsedDraft.hubServerId, "host-a");
    assert.equal(parsedDraft.pendingBind, true);
    assert.equal(parsedDraft.pendingIntent?.action, "bind");

    // Running agent continuously shows the bound Issue and supports no-op re-select, switch, and unbind.
    const { ComposerIssueField: RunningField } = loadIssueCombobox({
      composer: makeComposer("agent"),
      fleetStore: store,
      sharedSnapshot: null,
    });
    const runningEl = RunningField({ host: { id: "host-a", label: "MacBook" } });
    assert.equal(runningEl.type, "Combobox");
    assert.deepEqual(runningEl.props.value, {
      id: "host-a:goal-7",
      label: "G-7 优化对话框体验",
    });

    // Re-selecting the same issue is a no-op.
    const writesBeforeNoop = metadataWrites;
    await runningEl.props.onSelect({ item: draftItems[0] });
    assert.equal(metadataWrites, writesBeforeNoop);
    assert.equal(refreshCalls.length, 0);

    // Switching from host-a:goal-7 to host-b:goal-9 refreshes previous hub FIRST, then target hub SECOND.
    const remoteItems = await runningEl.props.search({ query: "G-9" });
    assert.equal(remoteItems.length, 1);
    await runningEl.props.onSelect({ item: remoteItems[0] });
    const switchedIntent = bindingMetadata.parseAgentPendingBindingIntent(agentMetadata);
    assert.ok(switchedIntent);
    assert.equal(switchedIntent.action, "bind");
    assert.equal(switchedIntent.goalId, "goal-9");
    assert.equal(switchedIntent.hubServerId, "host-b");
    assert.equal(switchedIntent.previousGoalId, "goal-7");
    assert.equal(switchedIntent.previousHubServerId, "host-a");
    assert.deepEqual(refreshCalls, ["host-a", "host-b"]);

    // Running agent displays the switched issue immediately.
    const afterSwitchEl = RunningField({ host: { id: "host-a", label: "MacBook" } });
    assert.deepEqual(afterSwitchEl.props.value, {
      id: "host-b:goal-9",
      label: "G-9 远端训练任务",
    });

    // Clearing on a running agent writes an unbind intent and refreshes the owning hub.
    refreshCalls.length = 0;
    const clearList = await afterSwitchEl.props.search({ query: "" });
    assert.equal(clearList[0].clear, true);
    await afterSwitchEl.props.onSelect({ item: clearList[0] });
    assert.equal(bindingMetadata.parseAgentGoalBinding(agentMetadata), null);
    const unbindIntent = bindingMetadata.parseAgentPendingBindingIntent(agentMetadata);
    assert.ok(unbindIntent);
    assert.equal(unbindIntent.action, "unbind");
    assert.equal(unbindIntent.previousGoalId, "goal-9");
    assert.equal(unbindIntent.previousHubServerId, "host-b");
    assert.deepEqual(refreshCalls, ["host-b", "host-a"]);
  });
});
