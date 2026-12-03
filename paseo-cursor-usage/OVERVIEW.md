Shows monthly personal Cursor quota usage in Paseo using Cursor CLI credentials.

## How it works

This plugin discovers your local Cursor CLI (`cursor-agent`) login from macOS Keychain, Cursor CLI `auth.json`, or environment variables (`CURSOR_ACCESS_TOKEN`, `CURSOR_AUTH_TOKEN`, `CURSOR_TOKEN`). It builds a `WorkosCursorSessionToken` session cookie from the JWT access token and queries `https://cursor.com/api/usage-summary` (and `https://cursor.com/api/auth/me` for the account email).

In the Paseo sidebar, it displays only the Cursor icon and your monthly personal quota percentage used (`<pct>% mo`). Opening the usage panel shows the full monthly spend breakdown and billing cycle reset time.

## Requirements

- Paseo `>=0.18.2`
- Signed in to Cursor CLI (`cursor-agent login`)
