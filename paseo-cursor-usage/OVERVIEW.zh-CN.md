在 Paseo 中使用本地 Cursor CLI 登录凭证展示 Cursor 个人月度额度使用情况。

## 工作原理

插件从本机 Cursor CLI（`cursor-agent`）登录存储中发现凭证（优先 macOS Keychain `cursor-access-token`，并兼容 `~/.cursor/auth.json`、`~/.config/cursor/auth.json`、`%APPDATA%/Cursor/auth.json` 及环境变量 `CURSOR_ACCESS_TOKEN`、`CURSOR_AUTH_TOKEN`、`CURSOR_TOKEN`）。插件解析 JWT 中的用户标识构造 `WorkosCursorSessionToken` 会话 Cookie，并请求 `https://cursor.com/api/usage-summary` 获取月度个人额度，同时请求 `https://cursor.com/api/auth/me` 获取账号邮箱标签。

在 Paseo 侧边栏中仅展示 Cursor 图标与个人月度已使用百分比（`<pct>% mo`）。点击展开额度面板后可查看完整的月度消费金额（USD）、剩余额度、方案类型与账期重置时间。

## 使用前提

- Paseo `>=0.18.2`
- 已登录 Cursor CLI（`cursor-agent login`）
