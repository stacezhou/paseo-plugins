import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

// Exercise the contribution tree against a host shim, including effect cleanup
// and useSyncExternalStore notifications when the leading pane unmounts.
function makeHost() {
  const values = { templateAction: "fill", templates: [{ id: "continue", name: "继续", prompt: "继续" }] };
  const registrations: Record<string, any> = {};
  const activePills = new Map<string, unknown>();
  let queryCount = 0;
  let acquired = 0;
  let revision = 1;
  let disposed = 0;
  const removed: string[] = [];
  const agents = [
    { ref: { key: "a" }, id: "a", hostId: "self", workspaceId: "w-a", status: "idle", background: false },
    { ref: { key: "b" }, id: "b", hostId: "other", workspaceId: "w-b", status: "idle", background: false },
    { ref: { key: "c" }, id: "c", hostId: "self", workspaceId: "w-c", status: "closed", background: false },
    { ref: { key: "d" }, id: "d", hostId: "self", workspaceId: "w-d", status: "running", background: true },
  ];
  type Instance = { slots: any[]; cursor: number; effects: Array<() => void>; cleanups: Array<() => void>; notified: boolean };
  let current!: Instance;
  const exports: Record<string, any> = {};
  const jsx = (type: unknown, props: unknown) => ({ type, props });
  const source = ts.transpileModule(readFileSync(new URL("./contributions.jsx", import.meta.url), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
  }).outputText;
  runInNewContext(source, {
    exports,
    require(id: string) {
      if (id === "react/jsx-runtime") return { jsx, jsxs: jsx };
      if (id === "react") return {
        useState(initial: () => unknown) {
          const index = current.cursor++;
          if (!(index in current.slots)) current.slots[index] = initial();
          return [current.slots[index]];
        },
        useCallback(callback: unknown) { return callback; },
        useMemo(compute: () => unknown, deps: unknown[]) {
          const index = current.cursor++;
          const previous = current.slots[index];
          if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
            current.slots[index] = { deps, value: compute() };
          }
          return current.slots[index].value;
        },
        useSyncExternalStore(subscribe: (notify: () => void) => () => void, read: () => unknown) {
          const index = current.cursor++;
          if (!(index in current.slots)) {
            const instance = current;
            current.cleanups.push(subscribe(() => { instance.notified = true; }));
            current.slots[index] = true;
          }
          return read();
        },
        useEffect(effect: () => (() => void) | undefined, deps: unknown[]) {
          const instance = current;
          const index = instance.cursor++;
          const previous = instance.slots[index];
          if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
            if (!previous) instance.cleanups.push(() => instance.slots[index]?.release?.());
            instance.effects.push(() => {
              previous?.release?.();
              instance.slots[index] = { deps, release: effect() };
            });
          }
        },
      };
      if (id === "@getpaseo/plugin/client") return {
        useSettings: () => ({ status: "ready", revision: `r${revision}`, values: JSON.parse(JSON.stringify(values)) }),
        useAgents(query: any) {
          queryCount++;
          return agents.filter((agent) => query.hosts.includes(agent.hostId) && query.where(agent)).map((agent) => agent.ref);
        },
        useAgent: (ref: any) => agents.find((agent) => agent.ref === ref),
      };
      if (id === "./settings.ts") return { inputExperienceSettings: {} };
      if (id === "./settings-screen.jsx") return { InputExperienceSettingsScreen: () => null };
      if (id === "./prompt-templates.ts") return { createPromptTemplateController: () => ({
        acquire(agent: any) { acquired++; activePills.set(agent.id, agent); return () => { activePills.delete(agent.id); }; },
        dispose() { disposed++; activePills.clear(); },
      }) };
      throw new Error(`Unexpected import ${id}`);
    },
  });
  const cleanup = exports.registerPromptTemplates({
    addSettingsScreen(contribution: any) { registrations.settings = contribution; return () => removed.push("settings"); },
    addComposerItem(contribution: any) { registrations.composer = contribution; return () => removed.push("composer"); },
  });
  function pane(platform = "web") {
    const instance: Instance = { slots: [], cursor: 0, effects: [], cleanups: [], notified: false };
    const render = () => {
      current = instance;
      instance.cursor = 0;
      instance.effects = [];
      function visit(node: any): void {
        if (Array.isArray(node)) node.forEach(visit);
        else if (node && typeof node.type === "function") visit(node.type(node.props));
      }
      visit(registrations.composer.Component({ host: { id: "self" }, layout: { platform } }));
      for (const effect of instance.effects) effect();
    };
    render();
    return { instance, render, close: () => { for (const release of instance.cleanups.reverse()) release(); } };
  }
  return {
    registrations, activePills, cleanup, pane, removed,
    saveSettings: () => { revision++; },
    get acquired() { return acquired; }, get queries() { return queryCount; }, get disposed() { return disposed; },
  };
}

describe("input experience contributions", () => {
  it("registers settings and one host observer across panes, with takeover on unmount", () => {
    const host = makeHost();
    assert.equal(host.registrations.settings.title, "输入框体验优化");
    const first = host.pane();
    const second = host.pane();
    assert.equal(host.queries, 1);
    assert.deepEqual([...host.activePills.keys()], ["a"]);
    first.render();
    assert.equal(host.acquired, 1, "composer rerenders must retain existing buttons");
    host.saveSettings();
    first.render();
    assert.equal(host.acquired, 2, "a saved settings revision must refresh buttons");
    first.close();
    assert.equal(host.activePills.size, 0);
    assert.equal(second.instance.notified, true);
    second.render();
    assert.equal(host.queries, 4);
    assert.deepEqual([...host.activePills.keys()], ["a"]);
    second.close();
    host.cleanup();
    assert.equal(host.activePills.size, 0);
    assert.equal(host.disposed, 1);
    assert.deepEqual(host.removed, ["composer", "settings"]);
  });
  it("keeps mobile composers free of desktop-only template registrations", () => {
    const host = makeHost();
    host.pane("ios").close();
    assert.equal(host.queries, 0);
    assert.equal(host.activePills.size, 0);
    host.cleanup();
  });
});
