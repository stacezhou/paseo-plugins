# paseo-plugins

A collection of plugins for [Paseo](https://paseo.sh).

## Plugins

| Plugin | Type | Description | Install Source |
| :--- | :--- | :--- | :--- |
| [`paseo-mission`](./paseo-mission) | Client + Server | Unified Goal + Resource control plane for Paseo with 4 primitives (`inspect` / `acquire` / `write` / `release`), pluggable `ResourceDriver`s (`git-branch`, `agent-session`, `generic`, external drivers), AI-native session creation, and card/list views. | `github:stacezhou/paseo-plugins:paseo-mission` |
| [`paseo-cmd-enter-steer`](./paseo-cmd-enter-steer) | Client | When `Cmd/Ctrl+Enter` is configured to send & queue, pressing `Cmd/Ctrl+Enter` on an empty composer merges all queued messages and sends them immediately as **steer** (引导). | `github:stacezhou/paseo-plugins:paseo-cmd-enter-steer` |
| [`paseo-cursor-usage`](./paseo-cursor-usage) | Server | Displays monthly personal Cursor quota usage using local Cursor CLI (`cursor-agent`) credentials. | `github:stacezhou/paseo-plugins:paseo-cursor-usage` |
| [`paseo-codex-resets`](./paseo-codex-resets) | Client + Server | Shows available Codex reset cards and expiration dates, with a Desktop/Web Usage button to redeem a selected card after confirmation. | `github:stacezhou/paseo-plugins:paseo-codex-resets` |

## Installation

### Paseo CLI

```bash
# Goal + Resource control plane (Mission Control)
paseo plugin install github:stacezhou/paseo-plugins:paseo-mission

# Cmd+Enter empty composer -> steer queued messages
paseo plugin install github:stacezhou/paseo-plugins:paseo-cmd-enter-steer

# Cursor usage source
paseo plugin install github:stacezhou/paseo-plugins:paseo-cursor-usage

# Codex reset cards, expiration dates, and redemption button
paseo plugin install github:stacezhou/paseo-plugins:paseo-codex-resets
```

### Paseo Desktop / Web UI

Open **Settings → Plugins → Install plugin** and paste any of the install sources from the table above (e.g. `github:stacezhou/paseo-plugins:paseo-cmd-enter-steer`).

Make sure plugins are globally enabled (**Settings → Plugins → Enable plugins**, or `"pluginsEnabled": true` in `~/.paseo/config.json`).

## License

MIT
