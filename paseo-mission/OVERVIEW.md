# Mission Control

Unified **Goal + Resource** control plane for Paseo built on 4 primitives (`inspect`, `acquire`, `write`, `release`) and pluggable `ResourceDriver` plugins:

- **Goals**: Durable flat-DAG intent anchors with archiving, `quickGit` / `quickSession` shortcuts, and full support for non-Git goals.
- **Resources & Drivers**:
  - `git-branch`: Free branch creation & task-branch commits (`acquire` shared/persistent); merging back into target branches (`main`, etc.) uses `write` with `git merge-tree` conflict preview.
  - `agent-session`: Native Paseo session allocation, same-worktree relay, and automatic nudge/stall watchdog on active handles.
  - `generic` & external `~/.paseo/mission/drivers/*.mjs`: Flexible `shared` (zero-quota concurrent) and `exclusive` resources with soft enforcement.
