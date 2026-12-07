# Paseo Mission Control (`paseo-mission` v4)

Minimalist control plane for Paseo (**Paseo >= 0.19.1**) unified around **2 entities (`Goal` + `Resource`)**, **4 unified primitives (`inspect` / `acquire` / `write` / `release`)**, and **pluggable `ResourceDriver` adapters**.

## Architecture

- **`Goal` (Durable Intent Anchor)**: Tracks desired outcome, priority, flat DAG dependencies, desired resource bindings, status (`queued` / `active` / `blocked` / `review` / `done` / `canceled`), and archiving (`archivedAt`). Works for both Git coding goals and pure non-Git goals.
- **`Resource` + `ResourceDriver` Plugin**: Every capability is mounted as a Resource backed by a driver:
  - `generic`: Zero-assumption item ledger with `shared` (read/concurrent, consumes no quota) and `exclusive` (RWLock) access modes and optional env injection.
  - `git-branch`: **Creating a new branch and committing on the task branch are completely free** (`acquire(shared, persistent)` auto-approved -> isolated Paseo worktree). **Only merging into the target branch (e.g. `main`) is a `write` operation** (`previewWrite` with commits/diffStat/`git merge-tree` conflict detection -> Squash / Merge / External).
  - `agent-session`: Consumes merged `GrantContext` (`workspaceId`, `cwd`, `env`, `promptHints`) to launch/resume/relay native Paseo sessions, and owns automatic session nudge & stall watchdog (`maxNudges`, `stallTimeoutMinutes`) on active handles.
  - **Custom External Drivers**: Drop `*.mjs` files exporting `default { type, label, description, defaultPolicy, onAcquire, onRelease, previewWrite, applyWrite, ... }` into `~/.paseo/mission/drivers/`.
- **Soft Enforcement**: `acquire` (manual approval), `write` (optional `sourceHandleId`), and `release` (idempotent, no strict owner check) intentionally avoid hard locks so humans and agents stay unblocked.
- **Persistent State**: Stored in `~/.paseo/mission/` (`settings.json`, `goals.json`, `resources.json`, `operations.json`).

## Strict Tool Allowlist

Only the 9 v4 `paseo-mission` tools on Paseo's built-in `paseo` MCP server are auto-approved (when enabled in settings):
- Primitives: `resource_inspect`, `resource_save`, `resource_acquire`, `resource_write`, `resource_decide`, `resource_release`
- Goals: `goal_inspect`, `goal_create`, `goal_signal`

## Install & Verify

```bash
paseo plugin install /agt/paseo-plugins/paseo-mission
paseo plugin reload paseo-mission

npm run typecheck
npm test
npm run smoke
```
