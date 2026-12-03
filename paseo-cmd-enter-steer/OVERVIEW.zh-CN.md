# Cmd+Enter 空消息引导发送排队消息

当 Paseo 设置为 **发送快捷键 = `Cmd+Enter` / `Ctrl+Enter`** 且 **Agent 运行时发送行为 = 「排队」(`queue`)** 时：

- 输入框有内容时按 `Cmd/Ctrl+Enter`：沿用 Paseo 原生逻辑，将消息加入排队队列并清空输入框。
- 输入框为空时再按一次 `Cmd/Ctrl+Enter`：将该运行中 Agent 队列中的所有排队消息合并（保留附件），清空队列后立即以 **`activeTurnBehavior: "steer"`（「引导」）** 发送。

## 说明

- 适用于 Paseo 桌面端（Electron）与 Web 端。
- 发送失败时自动将原排队消息恢复回队列，避免消息丢失。
