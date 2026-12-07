import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";

interface Node {
  type: unknown;
  props: Record<string, any>;
}

function mountSettings(initial?: Record<string, unknown>) {
  const slots: unknown[] = [];
  let cursor = 0;
  let changed = false;
  let effects: Array<() => void> = [];
  let nodes: Node[] = [];
  const saves: Array<{ values: unknown; revision: string }> = [];
  let reloads = 0;
  let saveResult = true;
  let stored = {
    templateAction: "fill",
    templates: [{ id: "first", name: "继续", prompt: "继续执行\n完成校验" }],
  };
  const settings: Record<string, any> = {
    status: "ready",
    values: stored,
    revision: "r1",
    saving: false,
    saveError: null,
    async save(values: typeof stored, revision: string) {
      saves.push({ values: JSON.parse(JSON.stringify(values)), revision });
      if (!saveResult) {
        settings.saveError = "写入失败，请重试";
        return false;
      }
      stored = values;
      settings.values = stored;
      settings.revision = "r2";
      settings.saveError = null;
      return true;
    },
    async reload() {
      reloads++;
      settings.values = stored;
    },
    ...initial,
  };
  const react = {
    useState(initialValue: unknown) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initialValue === "function" ? initialValue() : initialValue;
      return [slots[index], (next: unknown) => {
        const value = typeof next === "function" ? next(slots[index]) : next;
        if (!Object.is(value, slots[index])) changed = true;
        slots[index] = value;
      }];
    },
    useEffect(effect: () => void, deps: unknown[]) {
      const index = cursor++;
      const previous = slots[index] as unknown[] | undefined;
      if (!previous || deps.some((dependency, i) => !Object.is(dependency, previous[i]))) effects.push(effect);
      slots[index] = deps;
    },
  };
  const element = (type: unknown, props: Node["props"]) => ({ type, props });
  const ui = Object.fromEntries([
    "SettingsAction", "SettingsCard", "SettingsRow", "SettingsSection", "SettingsSelect", "TextInput",
  ].map((name) => [name, name]));
  const exports: Record<string, any> = {};
  const source = ts.transpileModule(
    readFileSync(new URL("./settings-screen.jsx", import.meta.url), "utf8"),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  runInNewContext(source, {
    exports,
    require(id: string) {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return { jsx: element, jsxs: element };
      if (id === "react-native") return { View: "View", Text: "Text", Pressable: "Pressable" };
      if (id === "@getpaseo/plugin/client") return { useSettings: () => settings };
      if (id === "@getpaseo/plugin/client/ui") return ui;
      if (id === "./settings.ts") return { inputExperienceSettings: {} };
      throw new Error(`Unexpected import ${id}`);
    },
  });
  function render() {
    for (let pass = 0; pass < 12; pass++) {
      cursor = 0;
      changed = false;
      effects = [];
      nodes = [];
      const tree = exports.InputExperienceSettingsScreen({ theme: { colors: {} } });
      function visit(node: any) {
        if (Array.isArray(node)) node.forEach(visit);
        else if (node && typeof node === "object" && node.props) {
          if (typeof node.type === "function") visit(node.type(node.props));
          else {
            nodes.push(node);
            visit(node.props.children);
          }
        }
      }
      visit(tree);
      effects.forEach((effect) => effect());
      if (!changed) return;
    }
    assert.fail("settings effects did not settle");
  }
  function find(prop: string, value: unknown) {
    const node = nodes.find((node) => node.props[prop] === value);
    assert.ok(node, `Missing ${prop}=${value}`);
    return node.props;
  }
  render();
  return {
    render,
    find,
    settings,
    saves,
    get reloads() { return reloads; },
    set saveResult(value: boolean) { saveResult = value; },
    save: () => nodes.find((node) => node.props.actionLabel === "保存")!.props,
    input(index: number, field: "名称" | "Prompt 内容") {
      return find("accessibilityLabel", `模板 ${index} ${field}`);
    },
  };
}

describe("prompt template settings screen", () => {
  it("adds multiline templates and saves the complete document against the displayed revision", async () => {
    const screen = mountSettings();
    assert.equal(screen.save().disabled, true);
    screen.find("actionLabel", "添加模板").onPress();
    screen.render();
    assert.equal(screen.save().disabled, true);
    screen.input(2, "名称").onChangeText("检查");
    screen.input(2, "Prompt 内容").onChangeText("检查修改\n运行测试");
    screen.find("label", "点击模板按钮时").onValueChange("send");
    screen.render();
    assert.equal(screen.save().disabled, false);
    await screen.save().onPress();
    screen.render();
    assert.equal(screen.saves.length, 1);
    assert.equal(screen.saves[0].revision, "r1");
    const values = screen.saves[0].values as { templateAction: string; templates: Array<{ name: string; prompt: string }> };
    assert.equal(values.templateAction, "send");
    assert.equal(values.templates[1].name, "检查");
    assert.equal(values.templates[1].prompt, "检查修改\n运行测试");
    assert.equal(screen.find("label", "设置已保存").disabled, true);
  });

  it("requires nonblank template names and prompts before saving", () => {
    const screen = mountSettings();
    screen.input(1, "名称").onChangeText("  ");
    screen.render();
    assert.equal(screen.save().disabled, true);
    screen.input(1, "名称").onChangeText("继续");
    screen.input(1, "Prompt 内容").onChangeText("\n  ");
    screen.render();
    assert.equal(screen.save().disabled, true);
  });

  it("reorders and removes templates without changing their contents", async () => {
    const screen = mountSettings();
    screen.find("actionLabel", "添加模板").onPress();
    screen.render();
    screen.input(2, "名称").onChangeText("检查");
    screen.input(2, "Prompt 内容").onChangeText("检查修改");
    screen.render();
    screen.find("accessibilityLabel", "上移模板 2").onPress();
    screen.render();
    assert.equal(screen.input(1, "名称").value, "检查");
    assert.equal(screen.input(2, "名称").value, "继续");
    assert.equal(screen.find("accessibilityLabel", "上移模板 1").disabled, true);
    assert.equal(screen.find("accessibilityLabel", "下移模板 2").disabled, true);
    screen.find("accessibilityLabel", "删除模板 1").onPress();
    screen.render();
    assert.equal(screen.input(1, "Prompt 内容").value, "继续执行\n完成校验");
    await screen.save().onPress();
    assert.equal((screen.saves[0].values as { templates: unknown[] }).templates.length, 1);
  });

  it("preserves unsaved edits and displays a failed save for retry", async () => {
    const screen = mountSettings();
    screen.saveResult = false;
    screen.input(1, "Prompt 内容").onChangeText("新的内容");
    screen.render();
    await screen.save().onPress();
    screen.render();
    assert.equal(screen.input(1, "Prompt 内容").value, "新的内容");
    assert.equal(screen.find("label", "设置未保存").error, "写入失败，请重试");
    assert.equal(screen.save().disabled, false);
    screen.saveResult = true;
    await screen.save().onPress();
    screen.render();
    assert.equal(screen.saves.length, 2);
    assert.equal(screen.find("label", "设置已保存").disabled, true);
  });

  it("preserves edits on external revision changes and offers an explicit discard/reload", async () => {
    const screen = mountSettings();
    screen.input(1, "名称").onChangeText("本地修改");
    screen.render();
    screen.settings.revision = "external-revision";
    screen.settings.values = {
      templateAction: "send",
      templates: [{ id: "remote", name: "远端修改", prompt: "远端 Prompt" }],
    };
    screen.render();
    assert.equal(screen.input(1, "名称").value, "本地修改");
    assert.equal(screen.save().disabled, true);
    assert.match(screen.find("label", "设置未保存").error, /其他页面更新/);
    // Keep reload's source consistent with a host returning the external document.
    const remote = screen.settings.values;
    screen.settings.reload = async () => { screen.settings.values = remote; };
    await screen.find("actionLabel", "重新载入").onPress();
    screen.render();
    assert.equal(screen.input(1, "名称").value, "远端修改");
    assert.equal(screen.find("label", "点击模板按钮时").value, "send");
    assert.equal(screen.save().disabled, true);
  });

  it("shows loading and recoverable settings errors", async () => {
    const screen = mountSettings({ status: "loading" });
    screen.find("label", "正在载入模板设置…");
    screen.settings.status = "error";
    screen.settings.error = "设备存储不可用";
    screen.render();
    assert.equal(screen.find("label", "无法载入模板设置").error, "设备存储不可用");
    await screen.find("actionLabel", "重试").onPress();
    assert.equal(screen.reloads, 1);
  });
});
