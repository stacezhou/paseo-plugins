import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { defaultIssueViewSchema, goalSettings, goalSettingsSchema } from "../shared/settings.ts";

function mountSettings(initial: Record<string, unknown> = {}) {
  const saves: Array<{ values: unknown; revision: string }> = [];
  let reloads = 0;
  let resets = 0;
  const settings = {
    status: "ready",
    values: { defaultIssueView: "inbox_if_nonempty" },
    revision: "revision-1",
    saving: false,
    saveError: null,
    async save(values: unknown, revision: string) {
      saves.push({ values, revision });
      return true;
    },
    async reload() { reloads++; },
    async reset() { resets++; return true; },
    ...initial,
  };
  const element = (type: unknown, props: Record<string, any>) => ({ type, props });
  const ui = Object.fromEntries([
    "SettingsAction", "SettingsCard", "SettingsRow", "SettingsSection", "SettingsSelect",
  ].map((name) => [name, name]));
  const exports: Record<string, any> = {};
  const source = ts.transpileModule(
    readFileSync(new URL("./settings-screen.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  runInNewContext(source, {
    exports,
    require(id: string) {
      if (id === "react/jsx-runtime") return { jsx: element, jsxs: element };
      if (id === "@getpaseo/plugin/client") return { useSettings: () => settings };
      if (id === "@getpaseo/plugin/client/ui") return ui;
      if (id === "../shared/settings") return { defaultIssueViewSchema, goalSettings };
      throw new Error(`Unexpected import ${id}`);
    },
  });
  const nodes: Array<{ type: unknown; props: Record<string, any> }> = [];
  function visit(node: any) {
    if (Array.isArray(node)) node.forEach(visit);
    else if (node && typeof node === "object" && node.props) {
      nodes.push(node);
      visit(node.props.children);
    }
  }
  visit(exports.GoalSettingsScreen({}));
  return {
    saves,
    nodes,
    get reloads() { return reloads; },
    get resets() { return resets; },
    find(type: string) {
      const node = nodes.find((candidate) => candidate.type === type);
      assert.ok(node, `Missing ${type}`);
      return node.props;
    },
  };
}

describe("issue default view settings", () => {
  it("keeps the existing nonempty-Inbox fallback as the default and accepts all three modes", () => {
    assert.deepEqual(goalSettingsSchema.parse({}), { defaultIssueView: "inbox_if_nonempty" });
    for (const mode of ["inbox", "issues", "inbox_if_nonempty"]) {
      assert.equal(goalSettingsSchema.parse({ defaultIssueView: mode }).defaultIssueView, mode);
    }
    assert.equal(goalSettingsSchema.safeParse({ defaultIssueView: "unknown" }).success, false);
  });

  it("saves each selection against the displayed revision and rejects unexpected values", () => {
    const screen = mountSettings();
    const select = screen.find("SettingsSelect");
    for (const mode of ["inbox", "issues", "inbox_if_nonempty"]) select.onValueChange(mode);
    select.onValueChange("unknown");
    assert.deepEqual(JSON.parse(JSON.stringify(screen.saves)), [
      { values: { defaultIssueView: "inbox" }, revision: "revision-1" },
      { values: { defaultIssueView: "issues" }, revision: "revision-1" },
      { values: { defaultIssueView: "inbox_if_nonempty" }, revision: "revision-1" },
    ]);
  });

  it("waits for persisted settings instead of displaying defaults while loading", () => {
    const screen = mountSettings({ status: "loading" });
    assert.equal(screen.nodes.some((node) => node.type === "SettingsSelect"), false);
    assert.equal(screen.find("SettingsRow").label, "正在载入视图设置…");
  });

  it("shows save errors and blocks changes during an in-flight save", () => {
    const screen = mountSettings({ saving: true, saveError: "版本冲突，请重新读取" });
    const select = screen.find("SettingsSelect");
    assert.equal(select.disabled, true);
    assert.equal(select.error, "版本冲突，请重新读取");
    select.onValueChange("inbox");
    assert.equal(screen.saves.length, 0);
  });

  it("offers reload on read failure and explicit reset for invalid persisted data", async () => {
    const failed = mountSettings({ status: "error", error: "无法读取" });
    assert.equal(failed.find("SettingsRow").error, "无法读取");
    await failed.find("SettingsAction").onPress();
    assert.equal(failed.reloads, 1);

    const invalid = mountSettings({ status: "invalid", error: "设置格式错误" });
    const reset = invalid.nodes.find((node) => node.props.actionLabel === "恢复默认");
    assert.ok(reset);
    await reset.props.onPress();
    assert.equal(invalid.resets, 1);
  });
});
