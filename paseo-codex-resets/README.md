# paseo-codex-resets

A [Paseo](https://paseo.sh) plugin that shows a compact list of Codex **rate-limit reset cards** with local expiration dates and time remaining. Adds a single **使用重置卡** (Use reset card) button to its card on the **Usage / 使用情况** page in Paseo Desktop and Web.

These are banked rate-limit resets, not purchased pay-as-you-go credit balances.

## Installation

From this checkout:

```bash
paseo plugin install /absolute/path/to/paseo-plugins/paseo-codex-resets
```

Install directly from GitHub:

```bash
paseo plugin install github:stacezhou/paseo-plugins:paseo-codex-resets
```

Enable plugins in **Settings → Plugins**. Requires Paseo `>=0.18.2` and a Codex ChatGPT login stored in `auth.json` (`codex login`). Supports `CODEX_HOME` and session-specific profiles. API-key/custom-endpoint/wrapper launches do not borrow a default ChatGPT login.

## Use

1. Open **Usage / 使用情况** and find **Codex 重置卡**. It appears alongside the built-in Codex card.
2. Review the expiration dates and time remaining. Counts, account names, and repeated card titles are omitted. Desktop/Web formats dates in the viewing client’s local timezone; other clients use the host’s timezone.
3. Press **使用重置卡** to review the earliest-expiring redeemable card. Non-expiring cards are used last. The confirmation shows its local expiration time and host.
4. Press **确认使用 1 张** to redeem that specific card. The plugin then refreshes the reset list and visible Codex usage cards on that host.

The command center entry **Codex 重置卡** also opens the confirmation. No reset is redeemed by querying, loading the page, refreshing or opening the confirmation step. Only the final confirmation sends a redemption request. Repeated clicks and uncertain network retries reuse an idempotent request for the selected card.

## Compatibility and credentials

- The public usage-source API cannot append to the built-in Codex report. This plugin registers a separate source and uses detail rows for expiration dates; it does not invent a usage percentage for the sidebar.
- Paseo 0.18.2 has no public Usage action slot. The Desktop/Web button uses a bounded adapter for the Usage card's DOM/React context and verifies the exact host and account again on click. If that context changes or is ambiguous, no action is performed. The command center is an alternative entry point. Native mobile action buttons are not supported.
- Reads local Codex `auth.json`; does not modify login files or refresh tokens. Re-login with Codex CLI if the token expires. Codex Keychain-only storage and other harness credential stores are not supported.
- Credentials stay on the host. Requests target only `https://chatgpt.com/backend-api/wham/rate-limit-reset-credits` and its `/consume` endpoint, with redirects disabled. The client receives card metadata, never tokens or credential paths.
- These backend endpoints are used by the [official Codex client](https://github.com/openai/codex/blob/main/codex-rs/backend-client/src/client/rate_limit_resets.rs), but are not a versioned public API. Future changes may require an update.
- The server's available count is authoritative; detail rows may be incomplete. Expired cards, unsupported reset types, and cards unsupported by the current plan cannot be selected for redemption.

## Development

```bash
npm ci
npm run typecheck
npm test
```

All redemption tests use mocked requests. **Never test redemption against a real account**: that would consume an actual reset card. A real read-only GET can verify discovery and display; do not press the final confirmation during manual verification.

## License

MIT
