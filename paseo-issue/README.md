# Paseo Goal (`paseo-issue`)

**Goal Health Radar & Decision Workbench** for Paseo (**Paseo >= 0.19.1**):

- **Linear-Style Two-Pane Inbox & Signal Radar**: Surfaces blockers needing human attention (`@human` questions, permission approvals, `in_review` items, stalled computations, and stopped sessions) in a left-hand feed paired with the full issue detail pane on desktop (drilling into detail on mobile/narrow viewports).
- **Single-Topbar Issues List & Batch Actions**: Groups issues by status or priority (or leaves them ungrouped) with separate filtering and display controls, renders read-only status rings to prevent accidental completion, animates `Working...` session capsules with provider icons, and supports keyboard/touch multi-selection for batch complete, archive/restore, and delete.
- **Responsive Detail Document Flow & Mobile Layout**: Combines an attention jump pill, borderless editable title, click-to-edit Markdown description, sub-issues, and Activity timeline alongside a toggleable `272px` Properties sidebar on desktop, switching cleanly to 2-line touch cards, horizontal filter chips, a bottom batch bar, and quick property pills on phones.
- **Issue Identifiers, Custom Labels & Relationships**: Every goal receives a monotonic short identifier (`G-1`, `G-2`, …) alongside free-form custom labels (`#紧急`, `#bug`, `#P0`, …) filterable from the topbar and parseable inline when quick-creating goals (`Title #tag1 #tag2`). Bind existing issues as sub-issues from the issue detail page using a searchable picker; parent changes are explicit and checked for cycles. Parent-child relationships and dependencies are managed explicitly in issue details. Workspace sidebar goal badges show icons only, with accessible status labels.
- **Issue Views & Priority**: Inbox and Issues have separate filter and display menus. Filter by status, priority, label, host, Agent provider, hierarchy/dependencies, and due date; group by status or priority, sort by priority/date/title, choose completed-issue visibility, and toggle sub-issues. Inbox additionally supports attention ordering and human/runtime filters. Five fixed priority values are stored per issue: unset (0), urgent (1), high (2), medium (3), low (4); unset sorts last. In Settings → Plugins → Goal Radar → Issue 视图, choose Inbox, Issues, or Inbox when nonempty (otherwise Issues) as the device default.
- **Key Results (KR) & Hourly Deadlines**: Track measurable metric and boolean outcomes in the collapsible `更多 · 验收项与策略` section with independent local `YYYY-MM-DD HH:mm` deadlines, countdowns, and schedule pace without coupling KRs to issue execution status.
- **Comments, `@human` Attention & Activity Timeline**: Each goal persists a per-goal timeline (`timeline/<id>.jsonl`) recording structured lifecycle activities alongside Markdown comments. Agents can flag comments with `needsHuman` / `attentionKind`, and reviewers can reply and wake bound sessions, approve permissions, accept/reject reviews, or dismiss open attentions inline (`goal.comment.resolve`).
- **Multi-Host Fleet Collaboration**: One shared goals page aggregates connected hosts with Goal Radar installed and defaults to **All Host**. Host filtering lives inside the page; only one installation registers the page and sidebar entry, so Paseo does not add another host picker. Each installation still subscribes to its own goals. Update the plugin on every host to use this shared-page registration. Goals keep their owning host for edits and new sub-goals; top-level goals are saved to the filtered host (or the page's host in the all-host view). Cross-host `serverId:agentId` session binding supports remote monitoring, permission approval, and session dispatch. Opening a session preserves Paseo's sidebar host, project, and label filters.
- **Automatic Handoff Adapter**: Captures same-host and cross-host delegated child sessions via Paseo's native `parentAgentId` and `paseo.parent-server-id` / `paseo.parent-agent-id` labels, automatically creating nested sub-goals and chaining sequential handoff dependencies.
- **Unfinished Session Auto-Recovery & Inbox Reminders**: Distinguishes `canceled`, `failed`, `in_review`, and unfinished `completed` turns with configurable per-goal policy (`retry_errors` default, `auto_continue`, `notify_only`), circuit-breaker limits, and reminders inside the plugin Inbox.
- **Background Computation Progress**: Independent observers read existing logs, processes, or custom external progress sources without modifying business code. Goal lists and details show computation progress; live computations keep their bound session visibly active. Missing heartbeats, progress anomalies, failure, cancellation, and completion trigger a reminder if the Agent has not responded after a one-minute grace period. Automatic nudges require separate per-goal user authorization, disabled by default.

## Inbox reminders

Open **Settings → Plugins → Goal Radar → Settings** to toggle **系统提醒（Mac 弹窗 / 手机推送）**. It defaults to **off**, keeping attention items inside the plugin Inbox. When enabled, reminders use Paseo's existing notification permissions and delivery preferences. This covers human questions, permissions, reviews, session interruptions, and background computation reminders. Session recovery and separately authorized computation nudges continue to work.

The setting persists per plugin installation on each host and takes effect on the next reminder without reloading. The switch controls desktop and mobile notifications together; configure other hosts separately.

## Monitoring long-running computations

The plugin defines and consumes a **task JSON protocol**. It does not ship a log parser, collector executable, or source-specific adapter. The Agent inspects the actual progress signal and writes an independent observer for that task. Logs, HTTP job APIs, queue/database state, metrics, and artifacts can all feed the same protocol.

The business process does not need to know about Paseo or generate a special progress file. Monitoring must not require business-code changes, restarting an existing task, or signaling the business process. Source-reading, progress interpretation, estimates, collector lifecycle, and source-specific failure detection belong to the Agent's observer; validation, display, heartbeat monitoring, notifications, and authorized nudges belong to the plugin.

### Agent workflow

1. Bind the current Agent session to its issue with `issue_bind_session` if needed.
2. Inspect the real signal and determine what its counters and terminal outcomes mean. Write a small, separate observer in the task workspace using a suitable language. Keep source paths separate from the output report.
3. Start the observer independently of the Agent turn. Verify that it reads the source without modifying it and produces a valid report. The script's name, location, arguments, and implementation are task-specific, not part of the plugin contract.
4. Call `issue_track_background_job` to register the report (with optional `progressStaleAfterMs` to catch hung/fake-alive runs whose observer keeps refreshing heartbeats without business progress):

```json
{
  "issueId": "G-1",
  "id": "train-run-1",
  "title": "Existing model training",
  "progressPath": "/absolute/path/train-task.json",
  "pid": 12345,
  "staleAfterMs": 600000,
  "progressStaleAfterMs": 1800000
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

In goal details, **后台任务** shows status, progress, recent heartbeat, and follow-up actions. **授权此目标自动催促 Agent** separately authorizes a nudge when an event remains unhandled after a one-minute grace period and the session is online and idle. Existing session recovery policies do not grant that authorization. Event delivery markers persist across restarts. Task completion never marks the whole goal complete. **停止监控** removes plugin tracking without terminating the business process; the Agent manages its independently created observer's lifecycle.

### Native Paseo session heartbeats

Bound sessions also show their existing native Paseo heartbeats, latest observed wake, and turn outcome. An online idle session counts as active while a heartbeat remains in the daemon's background-work inventory and its latest observed heartbeat turn completed normally. The UI labels this wait **心跳等待中**. Waiting does not add Agent execution time, change issue progress, or consume automatic recovery attempts. Failed turns, permission requests, closed sessions, and offline hosts retain their existing handling.

The plugin reads public `backgroundWork.list()` and timeline APIs. The native heartbeat delivery marker is matched to its exact schedule, run, and turn; a completed marker alone is not a successful Agent turn. Turn outcomes recorded by the plugin persist in agent metadata and can be read across hosts and plugin restarts. New heartbeat runs invalidate older outcomes. Deleted heartbeats and failed inventory/timeline reads stop contributing activity; inventory observations expire after 60 seconds without refresh.

Existing heartbeats without a plugin-recorded outcome show an unknown result until their next observed turn finishes. The public SDK does not expose cron, the next scheduled time, or scheduling failures before a prompt is delivered (such as an already-busy Agent); this integration reports observed wake outcomes rather than the private scheduler's complete run history. Timeline recovery is bounded to three pages of 100 entries, expanded to whole turns; missing evidence stays unknown. Native heartbeats are observed, never created or stopped by Issue Tracker.

## Strict Tool Allowlist

Only the 7 Issue Tracker tools on Paseo's built-in `paseo` MCP server are auto-approved:
- `issue_list`, `issue_save`, `issue_comment`, `issue_timeline`, `issue_bind_session`, `issue_track_background_job`, `issue_delete`

`issue_track_background_job` cannot enable automatic nudges (`taskAutoNudge` remains human-only in issue settings).

`issue_save` also accepts `keyResults`. Omit the field to keep existing KRs; supplying it replaces the list, so retain the other entries and their IDs (`[]` removes all). Fields omitted from an existing KR entry keep their values. The server manages `completed` for metrics and `completedAt` for all KRs. For example:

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
paseo plugin install github:stacezhou/paseo-plugins:paseo-issue

npm run typecheck
npm test
npm run smoke
```
