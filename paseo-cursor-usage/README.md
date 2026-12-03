# paseo-cursor-usage

A [Paseo](https://paseo.sh) usage source plugin that displays your monthly personal Cursor quota using local Cursor CLI (`cursor-agent`) credentials.

## Features

- **Minimal sidebar display**: Shows only the Cursor icon and monthly personal quota percentage used (`<pct>% mo`).
- **Detailed usage modal**: Click the usage bar to inspect monthly USD spend (`used / remaining / limit`), plan tier, account email, and billing cycle reset countdown.
- **Enterprise & Individual plan support**: Reads `individualUsage.overall` (Enterprise/Team personal cap) as well as `individualUsage.plan` and `individualUsage.onDemand` (Pro / Pro+ / Ultra).
- **Automatic credential discovery**: Supports macOS Keychain (`cursor-access-token`), Cursor CLI `auth.json`, and environment variables (`CURSOR_ACCESS_TOKEN`, `CURSOR_AUTH_TOKEN`, `CURSOR_TOKEN`).

## Installation

Install directly from GitHub via the Paseo CLI:

```bash
paseo plugin install github:stacezhou/paseo-plugins:paseo-cursor-usage
```

Or in the Paseo app, open **Settings → Plugins → Install plugin** and enter:

```text
github:stacezhou/paseo-plugins:paseo-cursor-usage
```

Make sure plugins are globally enabled in Paseo (**Settings → Plugins → Enable plugins**, or `"pluginsEnabled": true` in `~/.paseo/config.json`).

## Prerequisites

- Paseo `>=0.18.2`
- Signed in to Cursor CLI (`cursor-agent login`)

## How It Works

1. Discovers the local Cursor CLI JWT access token (Keychain on macOS, `auth.json` on Linux/Windows/file-store mode, or environment variables).
2. Extracts the user ID from the JWT `sub` claim to construct the `WorkosCursorSessionToken` cookie.
3. Queries `https://cursor.com/api/usage-summary` (and `https://cursor.com/api/auth/me` for the account email label).
4. Registers a Paseo usage source (`cursor-usage`) via `server.registerUsageSource` with a single `summary: true` window (`shortLabel: "mo"`).

## Development

```bash
npm install
npm run typecheck
npm test
```

## License

MIT
