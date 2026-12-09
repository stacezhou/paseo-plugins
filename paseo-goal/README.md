# Paseo Goal (`paseo-goal`)

**Goal Health Radar & Decision Workbench** for Paseo (**Paseo >= 0.19.1**):

- **Health Radar & Inbox**: Answers *"Are goals advancing on schedule, and where do I need to decide?"* via 4 real-time signals (active session momentum, progress vs schedule pace marker, deadline/overdue, and DAG upstream risk propagation), surfacing urgent blockers (`approval`, `in_review`, `overdue`, `session_stopped`, `stalled`) in a dedicated left-hand Inbox with 1-click actions. Every Inbox item with bound sessions offers a direct link to each session. Desktop uses three independently scrollable columns: Inbox, goal details, and goal list. Drag either divider to resize adjacent columns within usable limits; widths are remembered on this device. Use the arrow keys on a focused divider to fine-tune widths, or double-click it (Enter from the keyboard) to restore defaults. Narrow screens switch between the inbox and goal list, opening details full-screen.
- **Unlimited Multi-Level Nesting & Acyclic Dependencies**: Vertical tree connector rails, subtree drill-down (`聚焦`), cycle-safe reparenting, customizable single-line table columns (`列显示`), inline title/description editing, subtree archiving/restore, and safe leaf/cascade deletion.
- **Key Results (KR)**: Every goal can define measurable outcomes separately from executable sub-goals. Metric KRs automatically check when their current value meets a `>=` or `<=` target and reopen if it regresses; boolean KRs check after human/agent verification. Add, edit, verify, or delete KRs in goal details, with an achieved/total summary in the goal list. Each KR can have its own deadline. KR achievement does not change goal status or the existing execution-progress rollup.
- **Hourly Deadlines**: Goals, nested sub-goals, and KRs accept local `YYYY-MM-DD HH:mm` deadlines (an hour alone, such as `2026-12-07 18`, also works). The editor labels the local timezone and stores explicit UTC instants for cross-host use; countdowns, overdue decisions, and schedule pace use the exact instant, even without running sessions. Date presets preserve the selected time, defaulting to 23:00. Existing date-only deadlines keep their end-of-day meaning.
- **Issue Identifiers, Custom Labels & Dragging**: Every goal receives a monotonic short identifier (`G-1`, `G-2`, …) that can be copied or referenced by Agents and humans. Built-in priorities are replaced by free-form custom labels (`#紧急`, `#bug`, `#P0`, …) shown in the configurable labels column, filterable at the top of the list, editable in goal details, and parseable inline when quick-creating goals (`Title #tag1 #tag2`). On desktop/web, drag A onto B to make A a child of B, or onto `顶层目标` to move A and its subtree to the root. Hold **Ctrl** while dropping A onto B to add **A depends on B** without changing its parent or existing dependencies. Parent/child and dependency relationships stay within one host. Workspace sidebar goal badges show icons only, with accessible status labels.
- **Comments & Activity Timeline**: Each goal has a Linear-style chronological timeline stored per-goal (`timeline/<id>.jsonl`) that records both structured system activities (creation, status/label/deadline/hierarchy/KR changes, session bind/unbind, recovery & computation events, archive/restore) and Markdown comments from humans and Agents. Agents receive recent comments in their bound goal context and use `goal_comment` / `goal_timeline` instead of overwriting `description`. When a goal is `in_review`, reviewers can submit a comment together with returning to `in_progress` or marking `done`.
- **Multi-Host Fleet Collaboration**: One shared goals page aggregates connected hosts with Goal Radar installed and defaults to **All Host**. Host filtering lives inside the page; only one installation registers the page and sidebar entry, so Paseo does not add another host picker. Each installation still subscribes to its own goals. Update the plugin on every host to use this shared-page registration. Goals keep their owning host for edits and new sub-goals; top-level goals are saved to the filtered host (or the page's host in the all-host view). Cross-host `serverId:agentId` session binding supports remote monitoring, permission approval, and session dispatch. Opening a session preserves Paseo's sidebar host, project, and label filters.
- **Automatic Handoff Adapter**: Captures same-host and cross-host delegated child sessions via Paseo's native `parentAgentId` and `paseo.parent-server-id` / `paseo.parent-agent-id` labels, automatically creating nested sub-goals and chaining sequential handoff dependencies.
- **Unfinished Session Auto-Recovery & Human Notifications**: Distinguishes `canceled`, `failed`, `in_review`, and unfinished `completed` turns with configurable per-goal policy (`retry_errors` default, `auto_continue`, `notify_only`), circuit-breaker limits, and Paseo native notifications (`server.notifications.send`).
- **Background Computation Progress**: Independent observers read existing logs, processes, or custom external progress sources without modifying business code. Goal lists and details show computation progress; live computations keep their bound session visibly active. Missing heartbeats, progress anomalies, failure, cancellation, and completion trigger a reminder if the Agent has not responded after a one-minute grace period. Automatic nudges require separate per-goal user authorization, disabled by default.

## Monitoring long-running computations

The plugin defines and consumes a **task JSON protocol**. It does not ship a log parser, collector executable, or source-specific adapter. The Agent inspects the actual progress signal and writes an independent observer for that task. Logs, HTTP job APIs, queue/database state, metrics, and artifacts can all feed the same protocol.

The business process does not need to know about Paseo or generate a special progress file. Monitoring must not require business-code changes, restarting an existing task, or signaling the business process. Source-reading, progress interpretation, estimates, collector lifecycle, and source-specific failure detection belong to the Agent's observer; validation, display, heartbeat monitoring, notifications, and authorized nudges belong to the plugin.

### Agent workflow

1. Bind the current Agent session to its goal with `goal_bind_session` if needed.
2. Inspect the real signal and determine what its counters and terminal outcomes mean. Write a small, separate observer in the task workspace using a suitable language. Keep source paths separate from the output report.
3. Start the observer independently of the Agent turn. Verify that it reads the source without modifying it and produces a valid report. The script's name, location, arguments, and implementation are task-specific, not part of the plugin contract.
4. Call `goal_track_computation` to register the report:

```json
{
  "goalId": "goal-example",
  "id": "train-run-1",
  "title": "Existing model training",
  "progressPath": "/absolute/path/train-task.json",
  "pid": 12345,
  "staleAfterMs": 600000
}
```

`progressPath` is an absolute path on the plugin host. `pid` is optional; when provided, it identifies the **local business process**, not the observer. Omit it when observing a remote job, a queue, or another source without a local business PID. If that PID disappears without a terminal report, the plugin raises an anomaly and waits for the Agent to verify the outcome. A later authoritative terminal report can resolve it. The goal view aggregates reports monitored by each connected host's plugin.

The Agent can then end its turn while the observer continues reporting. When the task ends or needs attention, the Agent checks the evidence and updates the goal separately.

### Task-report format

Write a UTF-8 JSON object to a regular file of **at most 64 KiB**:

```json
{
  "taskId": "train-run-1",
  "status": "running",
  "progress": 42,
  "message": "Observed 420 / 1000 batches processed",
  "startedAt": "2026-12-07T14:00:00+08:00",
  "estimatedCompletionAt": "2026-12-07T18:00:00+08:00"
}
```

| Field | Contract |
| --- | --- |
| `taskId` | Use the registered `id`, 1–80 characters. Every run has a new ID. Legacy reports may omit this field; non-running reports without an ID must not predate registration. |
| `status` | Required: `running`, `stalled`, `completed`, `failed`, or `canceled`. |
| `progress` | A finite number from 0 to 100, or `null` if unknown. Omitted values default to `null`. |
| `message` | Source evidence or explanation, at most 2000 characters. Defaults to an empty string. Identify estimates and their scope. |
| `startedAt` | Optional actual job start, as an ISO timestamp with timezone. If unavailable, the UI uses registration time and labels that fallback. |
| `estimatedCompletionAt` | Optional expected finish, as an ISO timestamp with timezone. An observer-provided estimate takes priority. Otherwise, running tasks with positive progress and elapsed time use start + elapsed / (progress / 100), labeled as a progress-based estimate. The start falls back to registration time when unavailable; unknown or zero progress cannot be estimated. Omit to retain the previous estimate, or send `null` to clear it. |

Both timing fields persist across restarts; omission preserves the last reported value and explicit `null` clears it. Goal details show local start time, elapsed wall time, and expected finish. Elapsed time includes stalls and freezes at the terminal report's heartbeat time. When no reported estimate or usable progress is available, expected finish shows **进度不足，待估算**, overdue estimates show **已超时**, and stalled or terminal tasks hide their old estimate.

`goalId`, `pid`, and `staleAfterMs` are registration parameters, not report fields. The plugin does not prescribe an observer CLI, language, stdout format, or source-log grammar.

### Reporting and outcome semantics

- **Atomic snapshots:** Write the complete JSON to a temporary file in the same directory, then rename it over the report. Do not append JSON lines or write to the business log. The report itself must not be a symlink, pipe, or device.
- **Heartbeat:** The report file's modification time is the heartbeat. Refresh it after successful observations even if the percentage has not changed. The server polls roughly every 12 seconds, including when the goal page is closed. Default staleness is 10 minutes; registration can configure `staleAfterMs` from 30 seconds to 7 days.
- **Unknown progress:** Keep `progress` as `null` when the signal does not establish a percentage. A per-epoch minibatch counter, accuracy percentage, or CPU/GPU utilization is not automatically whole-task progress. Explain the observed phase or estimate in `message`.
- **Progress anomaly:** `stalled` signals an observed, recoverable problem; report `running` when it recovers. The observer determines what constitutes an anomaly for that particular source.
- **Collector outage:** On unreadable signals, timeouts, or parsing failure, retry without advancing the last valid heartbeat. The plugin will detect staleness. Do not infer business failure merely because its observer failed.
- **Terminal outcomes:** Use `completed`, `failed`, or `canceled` only when the source supplies that evidence. A process exit or 100% alone does not establish success. If the observer cannot determine the outcome, let the Agent verify rather than inventing a terminal status. Accepted terminal states are final for that run.

For example, a confirmed successful outcome can end with:

```json
{"taskId":"train-run-1","status":"completed","progress":100,"message":"Authoritative completion confirmed; results ready for Agent review"}
```

In goal details, **后台计算** shows status, progress, recent heartbeat, and follow-up actions. **授权此目标自动催促 Agent** separately authorizes a nudge when an event remains unhandled after a one-minute grace period and the session is online and idle. Existing session recovery policies do not grant that authorization. Event delivery markers persist across restarts. Task completion never marks the whole goal complete. **停止监控** removes plugin tracking without terminating the business process; the Agent manages its independently created observer's lifecycle.

## Strict Tool Allowlist

Only the 6 Goal Tracker tools on Paseo's built-in `paseo` MCP server are auto-approved:
- `goal_list`, `goal_save`, `goal_comment`, `goal_timeline`, `goal_bind_session`, `goal_delete`

`goal_track_computation` follows normal tool permissions and cannot enable automatic nudges.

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
