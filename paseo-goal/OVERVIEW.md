# Paseo Goal

Goal health radar and decision workbench for Paseo:

- **Linear-Style Inbox & Decision Deck**: Uses a two-pane Inbox on desktop (compact mobile drill-down on phones) to surface `@human` agent comments, permission approvals, human reviews, and stalled/stopped sessions paired with the synchronized issue detail pane.
- **Issues List, Live Working Capsules & Batch Actions**: Single-topbar Issues list with status/priority/no grouping and an archived scope with read-only status rings, monotonic short IDs (`G-1`, `G-2`, …), free-form custom labels, animated `Working...` bound-session capsules, explicit searchable sub-issue binding and detail-page dependency controls, multi-select batch completion/archive/deletion, and mobile two-line cards with quick property pills.
- **View Preferences & Priority**: Separate Inbox/Issues filter and display menus support statuses, five fixed priorities, labels, hosts, providers, relations, deadlines, grouping, ordering, completed-issue visibility, and sub-issue visibility. Select the default view per device in plugin settings: Inbox, Issues, or Inbox when nonempty.
- **Comments, Attention Requests & Activity Timeline**: Per-goal chronological stream of Markdown comments (from humans and bound Agents via `issue_comment` / `issue_timeline`) and structured lifecycle activities, supporting `@human` attention flags with inline approve/accept/reject/reply-and-wake actions and `goal.comment.resolve`.
- **Key Results**: Track measurable outcomes separately from executable sub-goals. Metric KRs auto-check at a `>=` or `<=` target and reopen on regression; boolean KRs check after verification. Each KR can have an independent deadline, without changing goal status or execution progress.
- **Hourly Deadlines**: Set local date/time deadlines with a labelled timezone for goals, sub-goals, and KRs. Exact instants drive countdowns, overdue decisions, and schedule pace across hosts; existing date-only deadlines remain end-of-day deadlines.
- **Multi-Host & Auto-Handoff**: Tracks and controls sessions across connected Paseo hosts, automatically creating nested sub-goals and sequential dependencies when bound sessions hand off child tasks.
- **Session Recovery & Notifications**: Retries transient failures with circuit-breaker guards and sends native Paseo notifications when sessions stop unfinished or await review.
