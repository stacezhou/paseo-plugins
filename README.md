# paseo-plugins

A collection of plugins for [Paseo](https://paseo.sh).

## Plugins

| Plugin | Type | Description | Install Source |
| :--- | :--- | :--- | :--- |
| [`paseo-issue`](./paseo-issue) | Client + Server | Goal Health Radar & Decision Workbench for Paseo: multi-level nested goals, DAG risk propagation, cross-host sessions, automatic handoff sub-goals, customizable columns, and unfinished-session recovery. | `github:stacezhou/paseo-plugins:paseo-issue` |
| [Input Experience / 输入框体验优化](./paseo-input-experience) | Client | Reusable Prompt templates with buttons above the composer, configurable insert or send actions, and `Cmd/Ctrl+Enter` to steer queued messages from an empty composer. | `github:stacezhou/paseo-plugins:paseo-input-experience` |
| [`paseo-cursor-usage`](./paseo-cursor-usage) | Server | Displays monthly personal Cursor quota usage using local Cursor CLI (`cursor-agent`) credentials. | `github:stacezhou/paseo-plugins:paseo-cursor-usage` |
| [`paseo-codex-resets`](./paseo-codex-resets) | Client + Server | Shows available Codex reset cards and expiration dates, with a Desktop/Web Usage button to redeem a selected card after confirmation. | `github:stacezhou/paseo-plugins:paseo-codex-resets` |

## Installation

### Paseo CLI

```bash
# Goal Tracker for Paseo
paseo plugin install github:stacezhou/paseo-plugins:paseo-issue

# Input Experience: Prompt templates and Cmd+Enter queue steering
paseo plugin install github:stacezhou/paseo-plugins:paseo-input-experience

# Cursor usage source
paseo plugin install github:stacezhou/paseo-plugins:paseo-cursor-usage

# Codex reset cards, expiration dates, and redemption button
paseo plugin install github:stacezhou/paseo-plugins:paseo-codex-resets
```

### Paseo Desktop / Web UI

Open **Settings → Plugins → Install plugin** and paste any of the install sources from the table above (e.g. `github:stacezhou/paseo-plugins:paseo-input-experience`).

Make sure plugins are globally enabled (**Settings → Plugins → Enable plugins**, or `"pluginsEnabled": true` in `~/.paseo/config.json`).

## License

MIT
