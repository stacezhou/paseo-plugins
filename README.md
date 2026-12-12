# paseo-plugins

A collection of plugins for [Paseo](https://paseo.sh).

## Plugins

| Plugin | Type | Description | Install Source |
| :--- | :--- | :--- | :--- |
| [Plugin Manager / 跨主机插件升级](./paseo-plugin-manager/OVERVIEW.md) | Client + Server | Check and update one installed plugin across registered hosts from plugin settings. | `github:stacezhou/paseo-plugins:paseo-plugin-manager` |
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

## Update a plugin across hosts

For the settings UI, install the manager on A only (Paseo 0.21.1 or later).

```bash
paseo plugin install github:stacezhou/paseo-plugins:paseo-plugin-manager
```

Open **设置 → 插件 → 跨主机插件升级**, enter the plugin ID, then select **检查更新** to preview
or **一键升级全部** to update immediately. A's daemon needs `paseo` and `npm` on PATH. Registered hosts use the saved route through A automatically.
During installation and updates, the build downloads the locked packages from
`registry.npmjs.org` without changing global npm settings.
The optional address map lives at `$PASEO_HOME/paseo-plugin-manager/targets.json`
(default home `~/.paseo`). Results persist in memory until the next run or reload.

### Command line

Run on host A with Node.js 20+ and the Paseo CLI (tested with 0.21.1).
Check the destinations with `paseo host ls --json`. Only hosts registered
with A's daemon are included. Set `PASEO_HOME` if A uses a custom home.

```bash
npm ci --prefix paseo-plugin-manager --omit=dev --ignore-scripts --replace-registry-host=never
node scripts/update-plugin.mjs paseo-issue --check
node scripts/update-plugin.mjs paseo-issue
```

The last command accepts updates without prompting. Each online host uses
its own configured source for the given plugin ID. Review those sources first.
The script checks each server ID, processes up to four hosts at once, and
skips A, duplicates, offline or disabled hosts, and missing or local-directory
plugins. Failures are reported per host and set a nonzero exit code.

SSH, Relay, TCP and WebSocket destinations use their registered server IDs through A.
For password-protected daemons, the manager authenticates to A using its local
credential after checking the running daemon identity and listener. A handles
remote authentication with the saved connection. If you need to
override a route, supply a reachable endpoint such as a local forwarded port
with `--targets targets.json`. Overrides use direct CLI connections and skip
the saved route. They do not filter the host list. Use server IDs from `paseo host ls --json`.

```json
{
  "srv_example": "tcp://127.0.0.1:7779"
}
```

## License

MIT
