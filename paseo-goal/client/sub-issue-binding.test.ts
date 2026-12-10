import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalSchema } from "../shared/contracts.ts";
import { goalKey } from "./fleet-store.ts";
import { findBindableSubIssues } from "./sub-issue-binding.ts";

const issue = (id: string, values: Record<string, unknown> = {}) => goalSchema.parse({
  id,
  title: id,
  createdAt: "2026-12-07T00:00:00Z",
  updatedAt: "2026-12-07T00:00:00Z",
  ...values,
});

describe("existing sub-issue binding", () => {
  it("excludes self, existing children, ancestors, archived issues and other hosts", () => {
    const root = issue(goalKey("mac", "root"));
    const parent = issue(goalKey("mac", "parent"), { parentId: root.id });
    const current = issue(goalKey("mac", "current"), { parentId: parent.id });
    const child = issue(goalKey("mac", "child"), { parentId: current.id });
    const archived = issue(goalKey("mac", "archived"), { archivedAt: "2026-12-08T00:00:00Z" });
    const remote = issue(goalKey("linux", "remote"));
    const available = issue(goalKey("mac", "available"));
    const goals = [root, parent, current, child, archived, remote, available];
    assert.deepEqual(findBindableSubIssues(goals, current, "").map((g) => g.id), [available.id]);
  });

  it("supports identifiers, titles, case-insensitive tokens, and moving an existing subtree", () => {
    const current = issue("current");
    const other = issue("other");
    const candidate = issue("candidate", { identifier: "G-42", title: "Fix Inbox ordering", parentId: other.id });
    const nested = issue("nested", { parentId: candidate.id });
    const goals = [current, other, candidate, nested];
    assert.deepEqual(findBindableSubIssues(goals, current, "g-42 INBOX").map((g) => g.id), [candidate.id]);
    assert.equal(findBindableSubIssues(goals, current, "missing").length, 0);
  });

  it("returns no candidates for an archived parent", () => {
    const current = issue("current", { archivedAt: "2026-12-08T00:00:00Z" });
    assert.deepEqual(findBindableSubIssues([current, issue("candidate")], current, ""), []);
  });
});
