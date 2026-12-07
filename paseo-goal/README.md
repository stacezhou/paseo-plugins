# Paseo Goal (`paseo-goal`)

**Goal Health Radar & Decision Workbench** for Paseo (**Paseo >= 0.19.1**):

- **Health Radar & Inbox**: Answers *"Are goals advancing on schedule, and where do I need to decide?"* via 4 real-time signals (active session momentum, progress vs schedule pace marker, deadline/overdue, and DAG upstream risk propagation), surfacing urgent blockers (`approval`, `in_review`, `overdue`, `session_stopped`, `stalled`) in a dedicated right-hand Inbox with 1-click actions. Every Inbox item with bound sessions offers a direct link to each session. Desktop uses three independently scrollable columns: goal list, goal details, and Inbox. Drag either divider to resize adjacent columns within usable limits; widths are remembered on this device. Use the arrow keys on a focused divider to fine-tune widths, or double-click it (Enter from the keyboard) to restore defaults. Narrow screens switch between the inbox and goal list, opening details full-screen.
- **Unlimited Multi-Level Nesting & Acyclic Dependencies**: Vertical tree connector rails, subtree drill-down (`聚焦`), cycle-safe reparenting, customizable single-line table columns (`列显示`), inline title/description editing, subtree archiving/restore, and safe leaf/cascade deletion.
- **Key Results (KR)**: Every goal can define measurable outcomes separately from executable sub-goals. Metric KRs automatically check when their current value meets a `>=` or `<=` target and reopen if it regresses; boolean KRs check after human/agent verification. Add, edit, verify, or delete KRs in goal details, with an achieved/total summary in the goal list. Each KR can have its own deadline. KR achievement does not change goal status or the existing execution-progress rollup.
- **Hourly Deadlines**: Goals, nested sub-goals, and KRs accept local `YYYY-MM-DD HH:mm` deadlines (an hour alone, such as `2026-12-07 18`, also works). The editor labels the local timezone and stores explicit UTC instants for cross-host use; countdowns, overdue decisions, and schedule pace use the exact instant, even without running sessions. Date presets preserve the selected time, defaulting to 23:00. Existing date-only deadlines keep their end-of-day meaning.
- **Priorities & Dragging**: Goals have P0/P1/P2/P3 priority (P0 highest, P2 default), shown in the configurable priority column and editable in goal details. On desktop/web, drag A onto B to make A a child of B, or onto `顶层目标` to move A and its subtree to the root. Hold **Ctrl** while dropping A onto B to add **A depends on B** without changing its parent or existing dependencies. Parent/child and dependency relationships stay within one host. Workspace sidebar goal badges show icons only, with accessible status labels.
- **Multi-Host Fleet Collaboration**: One shared goals page aggregates connected hosts with Goal Radar installed and defaults to **All Host**. Host filtering lives inside the page; only one installation registers the page and sidebar entry, so Paseo does not add another host picker. Each installation still subscribes to its own goals. Update the plugin on every host to use this shared-page registration. Goals keep their owning host for edits and new sub-goals; top-level goals are saved to the filtered host (or the page's host in the all-host view). Cross-host `serverId:agentId` session binding supports remote monitoring, permission approval, and session dispatch. Opening a session preserves Paseo's sidebar host, project, and label filters.
- **Automatic Handoff Adapter**: Captures same-host and cross-host delegated child sessions via Paseo's native `parentAgentId` and `paseo.parent-server-id` / `paseo.parent-agent-id` labels, automatically creating nested sub-goals and chaining sequential handoff dependencies.
- **Unfinished Session Auto-Recovery & Human Notifications**: Distinguishes `canceled`, `failed`, `in_review`, and unfinished `completed` turns with configurable per-goal policy (`retry_errors` default, `auto_continue`, `notify_only`), circuit-breaker limits, and Paseo native notifications (`server.notifications.send`).

## Strict Tool Allowlist

Only the 4 Goal Tracker tools on Paseo's built-in `paseo` MCP server are auto-approved:
- `goal_list`, `goal_save`, `goal_bind_session`, `goal_delete`

`goal_save` also accepts `keyResults`. Omit the field to keep existing KRs; supplying it replaces the list, so retain the other entries and their IDs (`[]` removes all). Fields omitted from an existing KR entry keep their values. The server manages `completed` for metrics and `completedAt` for all KRs. For example:

```json
{
  "id": "performance",
  "title": "Improve system performance",
  "dueAt": "2026-12-09T18:00:00+08:00",
  "keyResults": [
    {
      "id": "latency",
      "title": "Core API P95 latency at most 200ms",
      "kind": "metric",
      "currentValue": 500,
      "targetValue": 200,
      "comparison": "lte",
      "unit": "ms",
      "dueAt": "2026-12-08T14:00:00+08:00"
    },
    { "id": "acceptance", "title": "Performance results accepted", "kind": "boolean", "completed": false }
  ]
}
```

After measuring a current value of 200ms, update the metric to auto-check it. Mark the boolean KR complete only after verification. API timestamps require an explicit timezone; legacy `YYYY-MM-DD` deadlines remain supported. Stored timestamps from older versions without a timezone are interpreted in the owning host's timezone on load.

## Install & Verify

```bash
paseo plugin install github:stacezhou/paseo-plugins:paseo-goal

npm run typecheck
npm test
npm run smoke
```
