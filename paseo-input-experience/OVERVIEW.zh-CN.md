# 输入框体验优化

为 Paseo 桌面端（Electron）与 Web 端提供 Prompt 快捷模板和排队消息引导发送。插件 ID 为 `paseo-input-experience`，安装源为 `github:stacezhou/paseo-plugins:paseo-input-experience`。

## Prompt 快捷模板

打开 **Settings → Plugins → 输入框体验优化** 的设置按钮，新增模板名称和多行正文、调整顺序、选择点击行为并保存。每个模板会在已有 Agent 的输入框上方显示为原生快捷按钮。

- **填入输入框**（默认）：在当前光标处插入模板，替换选中文字并聚焦，保留其余草稿内容，便于编辑后发送。
- **直接发送**：仅发送模板正文，沿用当前聊天的运行时发送行为；输入框已有草稿和附件不随模板发送，也不会被清空。

模板和点击行为保存在当前设备，按插件安装隔离，不跨设备同步。新建工作区与新 Agent 的草稿输入框暂不显示模板按钮。

## Cmd/Ctrl+Enter 引导排队消息

当 **发送快捷键 = `Cmd+Enter` / `Ctrl+Enter`** 且 **Agent 运行时发送行为 =「排队」(`queue`)** 时：

- 输入框有内容时按 `Cmd/Ctrl+Enter`：沿用原生逻辑，将消息加入排队队列并清空输入框。
- 输入框为空时再按一次：将该运行中 Agent 的所有排队消息按顺序合并（保留附件），清空队列后立即以 **`activeTurnBehavior: "steer"`（「引导」）** 发送。
