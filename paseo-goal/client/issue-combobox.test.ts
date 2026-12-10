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
          useRpc: () => env.rpcGetSnapshot ?? (async () => makeSnapshot("host-a", "Host A", [])),
        };
      }
      if (id === "@getpaseo/plugin/client/ui") {
        return { Combobox: "Combobox" };
      }
      if (id === "../shared/binding-metadata") return bindingMetadata;
      if (id === "../shared/contracts") return { getSnapshot: { name: "goal.snapshot" } };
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

  it("renders ComposerIssueField only for draft agents (or new-workspace fallback) and writes agent metadata", async () => {
    const store = new fleetStoreModule.FleetStore();
    const reg = store.register("host-a", "MacBook", null);
    reg.update(
      makeSnapshot("host-a", "MacBook", [
        { id: "goal-7", identifier: "G-7", title: "优化对话框体验", status: "todo" },
      ]),
    );

    let agentMetadata: Record<string, unknown> = {};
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
        agentMetadata = { ...agentMetadata, ...patch };
        for (const [k, v] of Object.entries(agentMetadata)) {
          if (v === null) delete agentMetadata[k];
        }
      },
    });

    const { ComposerIssueField: RunningField } = loadIssueCombobox({
      composer: makeComposer("agent"),
      fleetStore: store,
      sharedSnapshot: null,
    });
    assert.equal(RunningField({ host: { id: "host-a", label: "MacBook" } }), null);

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

    const { ComposerIssueField: DraftField } = loadIssueCombobox({
      composer: makeComposer("draft"),
      fleetStore: store,
      sharedSnapshot: null,
    });
    const draftEl = DraftField({ host: { id: "host-a", label: "MacBook" } });
    assert.equal(draftEl.type, "Combobox");
    const items = await draftEl.props.search({ query: "G-7" });
    assert.equal(items.length, 1);
    await draftEl.props.onSelect({ item: items[0] });

    const parsed = bindingMetadata.parseAgentGoalBinding(agentMetadata);
    assert.deepEqual(parsed, {
      goalId: "goal-7",
      hubServerId: "host-a",
      label: "G-7 优化对话框体验",
      pendingBind: true,
    });

    const selectedDraftEl = DraftField({ host: { id: "host-a", label: "MacBook" } });
    assert.deepEqual(selectedDraftEl.props.value, {
      id: "host-a:goal-7",
      label: "G-7 优化对话框体验",
    });

    const withClear = await selectedDraftEl.props.search({ query: "" });
    assert.equal(withClear[0].clear, true);
    await selectedDraftEl.props.onSelect({ item: withClear[0] });
    assert.equal(bindingMetadata.parseAgentGoalBinding(agentMetadata), null);
  });
});
