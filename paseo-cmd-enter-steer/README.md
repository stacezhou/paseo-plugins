# paseo-cmd-enter-steer

Paseo 客户端插件：当 Paseo 的发送快捷键设置为 **`Cmd+Enter`（Windows/Linux 为 `Ctrl+Enter`）** 且 Agent 运行时发送行为设置为 **「排队」(`queue`)** 时：

- 输入框**有内容**按 `Cmd+Enter`：走 Paseo 原生逻辑，将消息加入排队队列并清空输入框。
- 输入框**为空**再按一次 `Cmd+Enter`：若当前运行中的 Agent 存在排队消息，将队列中的**所有排队消息合并**（按排队顺序以空行拼接，并保留附件），原子清空队列后立即以 **`activeTurnBehavior: "steer"`（「引导」模式）** 发送。

## 安装

通过 Paseo CLI 直接从 GitHub 安装：

```bash
paseo plugin install github:stacezhou/paseo-plugins:paseo-cmd-enter-steer
```

或在 Paseo 应用内打开 **Settings → Plugins → Install plugin**，输入：

```text
github:stacezhou/paseo-plugins:paseo-cmd-enter-steer
```

请确保 Paseo 已全局启用插件（**Settings → Plugins → Enable plugins**，或 `~/.paseo/config.json` 中 `"pluginsEnabled": true`）。

## 生效条件

仅在以下条件全部满足时拦截 `Cmd/Ctrl+Enter`：

1. Paseo 桌面端（Electron）或 Web 端。
2. 当前焦点在聊天输入框（`[data-composer-input]`）内。
3. Paseo 设置为「发送快捷键 = `Cmd/Ctrl+Enter` (`mod-enter`)」且「运行时发送行为 = 排队 (`queue`)」。
4. Agent 正在运行，输入框内容与附件均为空，且存在至少 1 条排队消息。

## 开发与校验

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
