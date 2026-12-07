# Paseo Goal (`paseo-goal`)

**Goal Health Radar & Decision Workbench** for Paseo (**Paseo >= 0.19.1**):

- **Health Radar & Decision Deck**: Answers *"Are goals advancing on schedule, and where do I need to decide?"* via 4 real-time signals (active session momentum, progress vs schedule pace marker, deadline/overdue, and DAG upstream risk propagation), surfacing urgent blockers (`approval`, `in_review`, `overdue`, `session_stopped`, `stalled`) at the top with 1-click actions.
- **Unlimited Multi-Level Nesting & Acyclic Dependencies**: Vertical tree connector rails, subtree drill-down (`聚焦`), cycle-safe reparenting, customizable single-line table columns (`列显示`), inline title/description editing, subtree archiving/restore, and safe leaf/cascade deletion.
- **Multi-Host Fleet Collaboration**: The goals page defaults to all hosts with Goal Radar installed, with an independent per-host filter. Goals keep their owning host for edits and new sub-goals; top-level goals are saved to the filtered host (or the screen's host in the all-host view). Cross-host `serverId:agentId` session binding supports remote monitoring, permission approval, and session dispatch. Opening a session preserves Paseo's sidebar host, project, and label filters.
- **Automatic Handoff Adapter**: Captures same-host and cross-host delegated child sessions via Paseo's native `parentAgentId` and `paseo.parent-server-id` / `paseo.parent-agent-id` labels, automatically creating nested sub-goals and chaining sequential handoff dependencies.
- **Unfinished Session Auto-Recovery & Human Notifications**: Distinguishes `canceled`, `failed`, `in_review`, and unfinished `completed` turns with configurable per-goal policy (`retry_errors` default, `auto_continue`, `notify_only`), circuit-breaker limits, and Paseo native notifications (`server.notifications.send`).

## Strict Tool Allowlist

Only the 4 Goal Tracker tools on Paseo's built-in `paseo` MCP server are auto-approved:
- `goal_list`, `goal_save`, `goal_bind_session`, `goal_delete`

## Install & Verify

```bash
paseo plugin install github:stacezhou/paseo-plugins:paseo-goal

npm run typecheck
npm test
npm run smoke
```
