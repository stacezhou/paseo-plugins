# Paseo Goal

Goal health radar and decision workbench for Paseo:

- **Health Radar & Decision Deck**: Surfaces blockers needing human decisions (permission approval, human review, overdue, stalled, unfinished session stops) and propagates upstream risk across goal dependencies.
- **Multi-Level Nesting, Short Identifiers & Custom Labels**: Unlimited parent-child hierarchy with monotonic short IDs (`G-1`, `G-2`, …), free-form custom labels (replacing built-in priorities) with list filtering and `#tag` quick creation, subtree focus, inline editing, archive/restore, safe delete, and user-selectable table columns + 14-day timeline view.
- **Comments & Activity Timeline**: Per-goal chronological stream of Markdown comments (from humans and bound Agents via `goal_comment` / `goal_timeline`) and structured lifecycle activities, with one-click comment-and-return / comment-and-complete actions during human review.
- **Key Results**: Track measurable outcomes separately from executable sub-goals. Metric KRs auto-check at a `>=` or `<=` target and reopen on regression; boolean KRs check after verification. Each KR can have an independent deadline, without changing goal status or execution progress.
- **Hourly Deadlines**: Set local date/time deadlines with a labelled timezone for goals, sub-goals, and KRs. Exact instants drive countdowns, overdue decisions, and schedule pace across hosts; existing date-only deadlines remain end-of-day deadlines.
- **Multi-Host & Auto-Handoff**: Tracks and controls sessions across connected Paseo hosts, automatically creating nested sub-goals and sequential dependencies when bound sessions hand off child tasks.
- **Session Recovery & Notifications**: Retries transient failures with circuit-breaker guards and sends native Paseo notifications when sessions stop unfinished or await review.
