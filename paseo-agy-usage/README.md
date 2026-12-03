# paseo-agy-usage

A [Paseo](https://paseo.sh) usage source plugin that displays your Antigravity (`agy`) quota using local Antigravity CLI OAuth credentials.

## Features

- **Minimal sidebar display**: Shows only the Antigravity icon and concise summary windows (`<pct>% 5h` and `<pct>% wk`).
- **Detailed usage modal**: Click the usage bar to view per-family breakdowns (`Gemini · 5h`, `Claude & GPT · 5h`), reset countdowns, plan tier, and account email.
- **Automatic credential discovery & refresh**: Reads Antigravity CLI (`agy`) OAuth credentials from macOS Keychain (`service: gemini`, `account: antigravity`), local credential files, or environment variables (`ANTIGRAVITY_ACCESS_TOKEN`, `AGY_ACCESS_TOKEN`). When an access token expires, triggers a throttled `agy models` refresh before falling back to an expired status prompt.

## Installation

Install directly from GitHub via the Paseo CLI:

```bash
paseo plugin install github:stacezhou/paseo-plugins:paseo-agy-usage
```

Or in the Paseo app, open **Settings → Plugins → Install plugin** and enter:

```text
github:stacezhou/paseo-plugins:paseo-agy-usage
```

Make sure plugins are globally enabled in Paseo (**Settings → Plugins → Enable plugins**, or `"pluginsEnabled": true` in `~/.paseo/config.json`).

## Prerequisites

- Paseo `>=0.18.2`
- Signed in to Antigravity CLI (`agy`)

## How It Works

1. Reads the local Antigravity CLI OAuth token from macOS Keychain (`go-keyring-base64:` JSON), local OAuth files, or environment variables.
2. Calls `https://daily-cloudcode-pa.googleapis.com` (`loadCodeAssist`, `retrieveUserQuotaSummary`, and `retrieveUserQuota`) using the Bearer token.
3. Aggregates 5-hour and weekly quota pools into `summary: true` sidebar windows (`5h`, `wk`) and exposes `Gemini · 5h` and `Claude & GPT · 5h` as detail-only bars in the usage modal.
4. Registers a Paseo usage source (`antigravity-usage`) via `server.registerUsageSource`.

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
