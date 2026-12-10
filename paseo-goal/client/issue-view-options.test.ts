import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalSchema, liveSessionSchema, type Goal } from "../shared/contracts.ts";
import { goalKey } from "./fleet-store.ts";
import {
  compareIssues, DEFAULT_INBOX_VIEW, DEFAULT_ISSUE_VIEW, matchesIssueDisplay,
  matchesIssueProperties, type IssueViewOptions,
} from "./issue-view-options.ts";
import {
  buildInboxItems, computeIssueGroups, computeRangeSelection, filterInboxItems,
  flattenIssueGroup, getDisplayedIssueIds, groupInboxItems, resolveInitialView,
  type InboxItem, type IssueFilters,
} from "./linear-view-model.ts";

const NOW = Date.parse("2026-12-10T12:00:00Z");
const DAY = 86400000;
const iso = (ms: number) => new Date(ms).toISOString();
const NO_FILTERS: IssueFilters = { onlyAttention: false, hostId: null, label: null };
const ALL: IssueViewOptions = { ...DEFAULT_ISSUE_VIEW, completed: "all" };

function goal(id: string, patch: Partial<Goal> = {}): Goal {
  return goalSchema.parse({
    id, title: id, createdAt: iso(NOW - DAY), updatedAt: iso(NOW), ...patch,
  });
}

function item(g: Goal, key: string, kind: InboxItem["kind"] = "question", createdAt = iso(NOW)): InboxItem {
  return {
    key, source: "comment", commentId: key, goal: g, kind, status: "open",
    author: { kind: "human", label: "User" }, snippet: key, createdAt,
  };
}

function groupGoals(goals: Goal[], options = ALL, filters = NO_FILTERS) {
  return computeIssueGroups(goals, "all", filters, new Set(), null, undefined, options, {}, NOW);
}

describe("issue view filters and ordering", () => {
  it("orders all assigned priorities before unset priority in either direction without mutating input", () => {
    const goals = [goal("unset"), goal("low", { priority: 4 }), goal("urgent", { priority: 1 }),
      goal("medium", { priority: 3 }), goal("high", { priority: 2 })];
    const original = goals.map((g) => g.id);
    for (const reversed of [false, true]) {
      const sorted = [...goals].sort((a, b) => compareIssues(a, b, { ...ALL, reversed }));
      assert.deepEqual(sorted.map((g) => g.priority), reversed ? [4, 3, 2, 1, 0] : [1, 2, 3, 4, 0]);
    }
    assert.deepEqual(goals.map((g) => g.id), original);
  });

  it("combines status, priority, provider, host, label, relation, due and attention filters", () => {
    const match = goal(goalKey("host-a", "match"), {
      status: "in_progress", priority: 2, labels: ["Bug", "infra"], parentId: "parent",
      dependencies: ["prerequisite"], dueAt: iso(NOW + DAY),
      sessions: [{
        serverId: "host-a", agentId: "agent", hostLabel: "Host A", role: "primary", provider: "codex",
        boundAt: iso(NOW), workspaceId: null, workspaceName: null, title: "Agent",
      }],
    });
    const variants: Partial<Goal>[] = [
      { status: "todo" }, { priority: 3 }, { labels: ["infra"] }, { sessions: [] },
      { dependencies: [] }, { dueAt: iso(NOW - DAY) }, { dueAt: null },
      { archivedAt: iso(NOW) }, { id: goalKey("host-b", "other-host") },
    ];
    const goals = [match, ...variants.map((patch, i) => goal(goalKey("host-a", `excluded-${i}`), { ...match, id: goalKey("host-a", `excluded-${i}`), ...patch })),
      goal(goalKey("host-a", "no-attention"), { ...match, id: goalKey("host-a", "no-attention") })];
    const filters: IssueFilters = {
      onlyAttention: true, hostId: "host-a", label: " BUG ", statuses: ["in_progress"],
      priorities: [2], provider: "codex", relation: "dependencies", due: "week",
    };
    const openIds = new Set(goals.slice(0, -1).map((g) => g.id));
    const groups = computeIssueGroups(goals, "all", filters, openIds, null, undefined, ALL, {}, NOW);
    assert.deepEqual(getDisplayedIssueIds(groups, {}), [match.id]);
    const inbox = goals.filter((g) => !g.archivedAt && openIds.has(g.id)).map((g, i) => item(g, `event-${i}`));
    assert.deepEqual(filterInboxItems(inbox, filters, DEFAULT_INBOX_VIEW, {}, NOW).map((entry) => entry.goal.id), [match.id]);
  });

  it("matches root, child, dependency and unset date filters independently", () => {
    const root = goal("root");
    const child = goal("child", { parentId: root.id, dependencies: [root.id], dueAt: iso(NOW + DAY) });
    assert.equal(matchesIssueProperties(root, { relation: "root", due: "none" }, {}, NOW), true);
    assert.equal(matchesIssueProperties(child, { relation: "root" }, {}, NOW), false);
    assert.equal(matchesIssueProperties(root, { relation: "child" }, {}, NOW), false);
    assert.equal(matchesIssueProperties(child, { relation: "child" }, {}, NOW), true);
    assert.equal(matchesIssueProperties(root, { relation: "dependencies" }, {}, NOW), false);
    assert.equal(matchesIssueProperties(child, { relation: "dependencies" }, {}, NOW), true);
    assert.equal(matchesIssueProperties(child, { due: "none" }, {}, NOW), false);
    assert.equal(matchesIssueProperties(root, { statuses: [], priorities: [] }, {}, NOW), true);
  });

  it("uses live provider metadata and active descendant sessions for provider filtering", () => {
    const bound = goal("bound", { sessions: [{
      serverId: "host-a", agentId: "parent", hostLabel: "Host A", role: "primary", provider: "old-provider",
      boundAt: iso(NOW), workspaceId: null, workspaceName: null, title: "Parent",
    }] });
    const live = {
      "host-a:parent": liveSessionSchema.parse({
        key: "host-a:parent", serverId: "host-a", agentId: "parent", title: "Parent", provider: "codex", status: "idle",
      }),
      "host-b:child": liveSessionSchema.parse({
        key: "host-b:child", serverId: "host-b", agentId: "child", title: "Child", provider: "claude",
        status: "running", parentSessionKey: "host-a:parent",
      }),
    };
    assert.equal(matchesIssueProperties(bound, { provider: "codex" }, live, NOW), true);
    assert.equal(matchesIssueProperties(bound, { provider: "claude" }, live, NOW), true);
    assert.equal(matchesIssueProperties(bound, { provider: "old-provider" }, live, NOW), false);
    const excluded = { ...bound, excludedSessions: ["host-b:child"] };
    assert.equal(matchesIssueProperties(excluded, { provider: "claude" }, live, NOW), false);
  });

  it("handles exact upcoming and overdue boundaries and excludes completed issues from date urgency filters", () => {
    assert.equal(matchesIssueProperties(goal("overdue", { dueAt: iso(NOW - 1) }), { due: "overdue" }, {}, NOW), true);
    assert.equal(matchesIssueProperties(goal("now", { dueAt: iso(NOW) }), { due: "overdue" }, {}, NOW), false);
    assert.equal(matchesIssueProperties(goal("now", { dueAt: iso(NOW) }), { due: "week" }, {}, NOW), true);
    assert.equal(matchesIssueProperties(goal("boundary", { dueAt: iso(NOW + 7 * DAY) }), { due: "week" }, {}, NOW), true);
    assert.equal(matchesIssueProperties(goal("later", { dueAt: iso(NOW + 7 * DAY + 1) }), { due: "week" }, {}, NOW), false);
    assert.equal(matchesIssueProperties(goal("invalid", { dueAt: "bad date" }), { due: "week" }, {}, NOW), false);
    assert.equal(matchesIssueProperties(goal("done", { dueAt: iso(NOW - DAY), status: "done" }), { due: "overdue" }, {}, NOW), false);
  });

  it("treats legacy date-only deadlines as the end of their local day in filtering and sorting", () => {
    const midday = new Date(2026, 11, 10, 12).getTime();
    const byDay = goal("end-of-day", { dueAt: "2026-12-10" });
    const byHour = goal("afternoon", { dueAt: new Date(2026, 11, 10, 15).toISOString() });
    assert.equal(matchesIssueProperties(byDay, { due: "overdue" }, {}, midday), false);
    assert.equal(matchesIssueProperties(byDay, { due: "week" }, {}, midday), true);
    assert.deepEqual([byDay, byHour].sort((a, b) => compareIssues(a, b, { ...ALL, ordering: "due" })).map((g) => g.id), ["afternoon", "end-of-day"]);
  });

  it("supports all, none and the last seven days of completed issues, including boundary dates", () => {
    const done = [goal("recent", { status: "done", completedAt: iso(NOW - DAY) }),
      goal("boundary", { status: "done", completedAt: iso(NOW - 7 * DAY) }),
      goal("older", { status: "done", completedAt: iso(NOW - 7 * DAY - 1) }),
      goal("unknown", { status: "done" }), goal("future", { status: "done", completedAt: iso(NOW + 1) })];
    const active = goal("active");
    for (const completed of ["all", "none", "week"] as const) {
      const options = { ...ALL, completed };
      const visible = [...done, active].filter((g) => matchesIssueDisplay(g, options, NOW));
      assert.deepEqual(visible.map((g) => g.id), completed === "all" ? [...done.map((g) => g.id), "active"] : completed === "none" ? ["active"] : ["recent", "boundary", "active"]);
      const expectedIds = visible.map((g) => g.id).sort();
      assert.deepEqual(getDisplayedIssueIds(groupGoals([...done, active], options), {}).sort(), expectedIds);
      const events = [...done, active].map((g) => item(g, g.id));
      assert.deepEqual(filterInboxItems(events, NO_FILTERS, options, {}, NOW).map((event) => event.goal.id).sort(), expectedIds);
    }
  });

  it("hides child issues in list and Inbox without hiding their root", () => {
    const root = goal("root");
    const child = goal("child", { parentId: "root" });
    const grandchild = goal("grandchild", { parentId: "child" });
    const options = { ...ALL, showSubIssues: false };
    assert.deepEqual(getDisplayedIssueIds(groupGoals([root, child, grandchild], options), {}), ["root"]);
    assert.deepEqual(filterInboxItems([item(root, "root-event"), item(child, "child-event"), item(grandchild, "grandchild-event")], NO_FILTERS, options, {}, NOW).map((entry) => entry.key), ["root-event"]);
  });

  it("sorts dates and titles in both directions and leaves issues without deadlines last", () => {
    const goals = [goal("b", { title: "Task 10", createdAt: iso(NOW - DAY), updatedAt: iso(NOW - 2 * DAY), dueAt: null }),
      goal("a", { title: "Task 2", createdAt: iso(NOW - 2 * DAY), updatedAt: iso(NOW - DAY), dueAt: iso(NOW + DAY) }),
      goal("c", { title: "Task 20", createdAt: iso(NOW), updatedAt: iso(NOW), dueAt: iso(NOW + 2 * DAY) })];
    const expected: Record<string, string[]> = { created: ["c", "b", "a"], updated: ["c", "a", "b"], title: ["a", "b", "c"], due: ["a", "c", "b"] };
    for (const ordering of ["created", "updated", "title", "due"] as const) {
      for (const reversed of [false, true]) {
        const actual = [...goals].sort((a, b) => compareIssues(a, b, { ...ALL, ordering, reversed })).map((g) => g.id);
        const order = expected[ordering];
        assert.deepEqual(actual, !reversed ? order : ordering === "due" ? ["c", "a", "b"] : [...order].reverse());
      }
    }
  });
});

describe("grouping, hierarchy and Inbox events", () => {
  it("groups issues by status, priority or no grouping with unset priority last", () => {
    const goals = [goal("unset"), goal("done", { status: "done", priority: 4 }),
      goal("review", { status: "in_review", priority: 2 }), goal("running", { status: "in_progress", priority: 1 })];
    assert.deepEqual(groupGoals(goals).map((g) => g.id), ["in_review", "in_progress", "todo", "done"]);
    assert.deepEqual(groupGoals(goals, { ...ALL, grouping: "priority" }).map((g) => g.id), ["priority-1", "priority-2", "priority-4", "priority-0"]);
    const ungrouped = groupGoals(goals, { ...ALL, grouping: "none" });
    assert.equal(ungrouped.length, 1);
    assert.deepEqual(getDisplayedIssueIds(ungrouped, {}), ["running", "review", "done", "unset"]);
  });

  it("renders a three-level hierarchy exactly once and uses the same order for range selection", () => {
    const goals = [goal("grandchild", { parentId: "child", priority: 1 }),
      goal("child", { parentId: "root", priority: 2 }), goal("root", { priority: 3 }),
      goal("sibling", { parentId: "root", priority: 4 }), goal("other")];
    const groups = groupGoals(goals);
    const flat = flattenIssueGroup(groups[0]);
    assert.deepEqual(flat.map(({ goal: g, depth }) => [g.id, depth]), [["root", 0], ["child", 1], ["grandchild", 2], ["sibling", 1], ["other", 0]]);
    const ids = getDisplayedIssueIds(groups, {});
    assert.equal(new Set(ids).size, goals.length);
    assert.deepEqual(ids, flat.map(({ goal: g }) => g.id));
    assert.deepEqual(computeRangeSelection(ids, [], "child", "sibling"), ["child", "grandchild", "sibling"]);
    assert.deepEqual(getDisplayedIssueIds(groups, { todo: true }), []);
  });

  it("keeps children visible when their parent is filtered out or belongs to a different group", () => {
    const goals = [goal("root", { status: "in_progress", priority: 1 }),
      goal("child", { parentId: "root", priority: 2 }), goal("grandchild", { parentId: "child", priority: 3 })];
    for (const grouping of ["status", "priority", "none"] as const) {
      const groups = groupGoals(goals, { ...ALL, grouping });
      const ids = getDisplayedIssueIds(groups, {});
      assert.equal(ids.length, goals.length);
      assert.equal(new Set(ids).size, goals.length);
    }
    const filtered = groupGoals(goals, ALL, { ...NO_FILTERS, statuses: ["todo"] });
    assert.deepEqual(getDisplayedIssueIds(filtered, {}), ["child", "grandchild"]);
  });

  it("preserves each Inbox event across grouping and ordering, even for multiple events on one issue", () => {
    const high = goal("high", { priority: 2, status: "in_progress", createdAt: iso(NOW) });
    const low = goal("low", { priority: 4, status: "todo", createdAt: iso(NOW - DAY) });
    const unset = goal("unset", { status: "in_review", createdAt: iso(NOW - 2 * DAY) });
    const events = [item(unset, "permission", "permission"), item(high, "error", "session_error"),
      item(high, "question", "question"), item(low, "stopped", "session_stopped")];
    assert.deepEqual(filterInboxItems(events, NO_FILTERS, DEFAULT_INBOX_VIEW, {}, NOW).map((entry) => entry.key), ["permission", "error", "question", "stopped"]);
    assert.deepEqual(filterInboxItems(events, NO_FILTERS, { ...DEFAULT_INBOX_VIEW, reversed: true }, {}, NOW).map((entry) => entry.key), ["stopped", "question", "error", "permission"]);
    assert.deepEqual(events.map((entry) => entry.key), ["permission", "error", "question", "stopped"]);
    assert.deepEqual(filterInboxItems(events, NO_FILTERS, { ...DEFAULT_INBOX_VIEW, ordering: "created" }, {}, NOW).map((entry) => entry.key), ["error", "question", "stopped", "permission"]);
    for (const reversed of [false, true]) {
      const sorted = filterInboxItems(events, NO_FILTERS, { ...DEFAULT_INBOX_VIEW, ordering: "priority", reversed }, {}, NOW);
      assert.deepEqual(sorted.map((entry) => entry.key), reversed ? ["stopped", "error", "question", "permission"] : ["error", "question", "stopped", "permission"]);
      for (const grouping of ["none", "status", "priority"] as const) {
        const groups = groupInboxItems(sorted, grouping);
        const keys = groups.flatMap((g) => g.items.map((entry) => entry.key));
        assert.equal(keys.length, events.length);
        assert.deepEqual([...keys].sort(), events.map((entry) => entry.key).sort());
        if (grouping === "priority") assert.equal(groups.at(-1)?.id, "priority-0");
      }
    }
  });

  it("builds Inbox severity order with event recency as the tie-breaker before reversing", () => {
    const g = goal("one", { openAttentions: [
      { commentId: "old", kind: "question", author: { kind: "human", label: "User" }, snippet: "old", createdAt: iso(NOW - DAY) },
      { commentId: "new", kind: "question", author: { kind: "human", label: "User" }, snippet: "new", createdAt: iso(NOW) },
      { commentId: "permission", kind: "permission", author: { kind: "human", label: "User" }, snippet: "permission", createdAt: iso(NOW - 2 * DAY) },
    ] });
    const events = buildInboxItems([g], {});
    assert.deepEqual(events.map((entry) => entry.source === "comment" ? entry.commentId : ""), ["permission", "new", "old"]);
    assert.deepEqual(filterInboxItems(events, NO_FILTERS, { ...DEFAULT_INBOX_VIEW, reversed: true }, {}, NOW).map((entry) => entry.source === "comment" ? entry.commentId : ""), ["old", "new", "permission"]);
  });

  it("retains quick creation when groups are otherwise empty and respects archive scope", () => {
    for (const grouping of ["none", "status", "priority"] as const) {
      const groups = computeIssueGroups([], "all", NO_FILTERS, new Set(), "in_progress", undefined, { ...ALL, grouping });
      assert.equal(groups.length, 1);
      assert.equal(groups[0].status, "in_progress");
      assert.deepEqual(getDisplayedIssueIds(groups, {}), []);
    }
    const active = goal("active");
    const archived = goal("archived", { archivedAt: iso(NOW) });
    const groups = computeIssueGroups([active, archived], "archived", NO_FILTERS, new Set(), null, undefined, ALL);
    assert.deepEqual(getDisplayedIssueIds(groups, {}), ["archived"]);
  });

  it("honors all three initial view preferences and always gives direct issue links precedence", () => {
    assert.equal(resolveInitialView(0, false, "inbox"), "inbox");
    assert.equal(resolveInitialView(4, false, "inbox"), "inbox");
    assert.equal(resolveInitialView(0, false, "issues"), "issues");
    assert.equal(resolveInitialView(4, false, "issues"), "issues");
    assert.equal(resolveInitialView(0, false, "inbox_if_nonempty"), "issues");
    assert.equal(resolveInitialView(4, false, "inbox_if_nonempty"), "inbox");
    for (const preference of ["inbox", "issues", "inbox_if_nonempty"] as const) {
      for (const count of [0, 4]) assert.equal(resolveInitialView(count, true, preference), "issues");
    }
  });
});
