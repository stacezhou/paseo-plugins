在 Paseo 中使用本地 Antigravity CLI（`agy`）OAuth 凭证展示 Antigravity 额度使用情况。

## 工作原理

插件从本机 Antigravity CLI（`agy`）登录存储中发现 OAuth 凭证（macOS Keychain `service: gemini` / `account: antigravity`，同时兼容本地 OAuth 凭证文件与环境变量 `ANTIGRAVITY_ACCESS_TOKEN`、`AGY_ACCESS_TOKEN`）。插件请求 Google Cloud Code 的 Antigravity 接口（`loadCodeAssist`、`retrieveUserQuotaSummary` 与 `retrieveUserQuota`）获取 5 小时与每周额度及按模型家族拆分的重置时间。当本地 Access Token 过期时，会按冷却节流调用一次 `agy models` 触发续期后重试。

在 Paseo 侧边栏中仅展示 Antigravity 图标与简明汇总窗口（`<pct>% 5h`、`<pct>% wk`）。点击展开额度面板后可查看 Gemini 与 Claude & GPT 各自的 5 小时额度进度与重置倒计时。

## 使用前提

- Paseo `>=0.18.2`
- 已登录 Antigravity CLI（`agy`）
