Shows Antigravity (`agy`) quota usage in Paseo using local Antigravity CLI OAuth credentials.

## How it works

This plugin discovers your local Antigravity CLI (`agy`) login from macOS Keychain (`service: gemini`, `account: antigravity`), local OAuth credential files, or environment variables (`ANTIGRAVITY_ACCESS_TOKEN`, `AGY_ACCESS_TOKEN`). It queries Google Cloud Code's Antigravity endpoints (`loadCodeAssist`, `retrieveUserQuotaSummary`, and `retrieveUserQuota`) to fetch 5-hour and weekly quota usage along with per-model-family breakdowns.

In the Paseo sidebar, it displays only the Antigravity icon and your concise summary limits (`<pct>% 5h` and `<pct>% wk`). Opening the usage panel shows the full breakdown for Gemini and Claude/GPT quota pools and their reset times.

## Requirements

- Paseo `>=0.18.2`
- Signed in to Antigravity CLI (`agy`)
