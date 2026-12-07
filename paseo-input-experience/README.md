# 输入框体验优化

Paseo 桌面端（Electron）与 Web 端的输入框增强插件：保存常用 Prompt 模板，在输入框上方一键填入或发送，并保留原有的 `Cmd/Ctrl+Enter` 排队消息引导功能。

插件 ID、目录名与 npm 包名统一为 `paseo-input-experience`，安装源为 `github:stacezhou/paseo-plugins:paseo-input-experience`。

已安装旧版 `paseo-cmd-enter-steer` 的用户，请先移除旧插件，再使用新安装源安装，避免同时启用两个版本。旧安装的设备设置不会自动迁移。

## Prompt 快捷模板

1. 打开 **Settings → Plugins → 输入框体验优化** 的设置按钮。
2. 新增模板，填写按钮显示的名称和 Prompt 正文（支持多行），按需要调整顺序。
3. 选择统一的模板点击行为，点击保存使配置生效：
   - **填入输入框**（默认）：在当前光标处插入模板，替换选中的文字并聚焦输入框，保留其他已有草稿内容，方便继续编辑后发送。
   - **直接发送**：只发送模板正文，沿用当前聊天的运行时发送行为。输入框已有的草稿和附件不会随模板发送，也不会被清空。
4. 打开已有 Agent 的聊天，输入框上方会按设置顺序显示各模板的原生快捷按钮。

例如，创建名称为「继续」的模板，正文填写「请继续完成剩余工作，并在结束前验证结果。」之后即可点击「继续」按钮重复使用。

模板和点击行为保存在当前设备，按插件安装隔离，不跨设备同步。模板按钮用于已有 Agent 的聊天；新建工作区和新 Agent 的草稿输入框暂不显示。

## Cmd/Ctrl+Enter 引导排队消息

当 Paseo 的发送快捷键设置为 **`Cmd+Enter`（Windows/Linux 为 `Ctrl+Enter`）** 且 Agent 运行时发送行为设置为 **「排队」(`queue`)** 时：

- 输入框**有内容**按 `Cmd/Ctrl+Enter`：沿用 Paseo 原生逻辑，将消息加入排队队列并清空输入框。
- 输入框**为空**再按一次 `Cmd/Ctrl+Enter`：若当前运行中的 Agent 存在排队消息，将队列中的**所有排队消息合并**（按排队顺序以空行拼接，并保留附件），清空队列后立即以 **`activeTurnBehavior: "steer"`（「引导」模式）** 发送。

仅在以下条件全部满足时拦截快捷键：

1. Paseo 桌面端（Electron）或 Web 端，当前焦点在聊天输入框（`[data-composer-input]`）内。
2. Paseo 设置为「发送快捷键 = `Cmd/Ctrl+Enter` (`mod-enter`)」且「运行时发送行为 = 排队 (`queue`)」。
3. Agent 正在运行，输入框内容与附件均为空，且存在至少 1 条排队消息。

## 安装

通过 Paseo CLI 直接从 GitHub 安装：

```bash
paseo plugin install github:stacezhou/paseo-plugins:paseo-input-experience
```

或在 Paseo 应用内打开 **Settings → Plugins → Install plugin**，输入：

```text
github:stacezhou/paseo-plugins:paseo-input-experience
```

请确保 Paseo 已全局启用插件（**Settings → Plugins → Enable plugins**，或 `~/.paseo/config.json` 中 `"pluginsEnabled": true`）。

## 开发与校验

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
