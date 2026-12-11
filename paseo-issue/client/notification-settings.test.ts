import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

interface Node {
  type: unknown;
  props: Record<string, any>;
}

function mountSettings(initial: Record<string, unknown> = {}) {
  const saves: Array<{ values: unknown; revision: string }> = [];
  let reloads = 0;
  let failSave = false;
  const settings: Record<string, any> = {
    status: "ready",
    values: { systemNotifications: false },
    revision: "r1",
    saving: false,
    saveError: null,
    async save(values: unknown, revision: string) {
      saves.push({ values: JSON.parse(JSON.stringify(values)), revision });
      if (failSave) {
        settings.saveError = "设置已更新，请重新读取";
        return false;
      }
      settings.values = values;
      settings.revision = "r2";
      settings.saveError = null;
      return true;
    },
    async reload() { reloads++; },
    ...initial,
  };
  const element = (type: unknown, props: Node["props"]) => ({ type, props });
  const ui = Object.fromEntries([
    "SettingsAction", "SettingsCard", "SettingsRow", "SettingsSection", "SettingsSwitch",
  ].map((name) => [name, name]));
  const exports: Record<string, any> = {};
  const source = ts.transpileModule(
    readFileSync(new URL("./notification-settings.tsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  runInNewContext(source, {
    exports,
    require(id: string) {
      if (id === "react/jsx-runtime") return { jsx: element, jsxs: element };
      if (id === "@getpaseo/plugin/client") return { useSettings: () => settings };
      if (id === "@getpaseo/plugin/client/ui") return ui;
      if (id === "../shared/settings") return { notificationSettings: {} };
      throw new Error(`Unexpected import ${id}`);
    },
  });
  let nodes: Node[] = [];
  function render() {
    nodes = [];
    function visit(node: any) {
      if (Array.isArray(node)) node.forEach(visit);
      else if (node && typeof node === "object" && node.props) {
        nodes.push(node);
        visit(node.props.children);
      }
    }
    visit(exports.NotificationSettingsScreen());
  }
  function find(label: string) {
    const node = nodes.find((node) => node.props.label === label);
    assert.ok(node, `Missing row ${label}`);
    return node.props;
  }
  render();
  return {
    find, render, settings, saves,
    hasSwitch: () => nodes.some((node) => node.type === "SettingsSwitch"),
    get reloads() { return reloads; },
    set failSave(value: boolean) { failSave = value; },
  };
}

const SWITCH_LABEL = "系统提醒（Mac 弹窗 / 手机推送）";

describe("Inbox notification settings", () => {
  it("defaults to no system reminders and saves each toggle against the displayed revision", () => {
    const screen = mountSettings();
    assert.equal(screen.find(SWITCH_LABEL).value, false);
    screen.find(SWITCH_LABEL).onValueChange(true);
    assert.deepEqual(screen.saves, [{ values: { systemNotifications: true }, revision: "r1" }]);
    screen.render();
    assert.equal(screen.find(SWITCH_LABEL).value, true);
    screen.find(SWITCH_LABEL).onValueChange(false);
    assert.deepEqual(screen.saves[1], { values: { systemNotifications: false }, revision: "r2" });
    screen.render();
    assert.equal(screen.find(SWITCH_LABEL).value, false);
  });

  it("disables the switch while a save is pending", () => {
    assert.equal(mountSettings({ saving: true }).find(SWITCH_LABEL).disabled, true);
  });

  it("waits for loaded values and provides retry for read errors and invalid data", () => {
    const loading = mountSettings({ status: "loading", values: undefined });
    assert.equal(loading.hasSwitch(), false);
    assert.equal(loading.find("正在载入通知设置…").error, null);
    for (const status of ["error", "invalid"]) {
      const screen = mountSettings({ status, values: undefined, error: "无法读取设置" });
      assert.equal(screen.hasSwitch(), false);
      assert.equal(screen.find("无法载入通知设置").error, "无法读取设置");
      screen.find("重新读取通知设置").onPress();
      assert.equal(screen.reloads, 1);
    }
  });

  it("keeps the saved value after a failed save and exposes an error with reload", () => {
    const screen = mountSettings();
    screen.failSave = true;
    screen.find(SWITCH_LABEL).onValueChange(true);
    screen.render();
    assert.equal(screen.find(SWITCH_LABEL).value, false);
    assert.equal(screen.find("设置未保存").error, "设置已更新，请重新读取");
    screen.find("重新读取通知设置").onPress();
    assert.equal(screen.reloads, 1);
  });
});
