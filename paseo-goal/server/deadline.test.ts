import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { goalInputSchema, goalPatchSchema, goalSchema } from "../shared/contracts.ts";
import { addDaysDeadline, deadlineEndMs, formatDeadlineAt, formatDeadlineInput, isValidDeadline, parseDeadlineInput } from "../shared/deadline.ts";
import { evaluateGoalRadar, formatDueShort } from "../shared/health.ts";
import { MemoryGoalStore } from "./store.ts";
import { GoalTrackerEngine } from "./tracker.ts";

function inTimezone(timezone: string, test: () => void) {
  const previous = process.env.TZ;
  process.env.TZ = timezone;
  try { test(); } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
}

describe("Hourly deadlines", () => {
  it("converts local date/hour input to a portable instant and renders it in each viewer's timezone", () => {
    inTimezone("Asia/Shanghai", () => {
      assert.equal(parseDeadlineInput("2026-12-07 18"), "2026-12-07T10:00:00.000Z");
      assert.equal(parseDeadlineInput("2026-12-07 18:30"), "2026-12-07T10:30:00.000Z");
      assert.equal(formatDeadlineInput("2026-12-07T18:30:00+08:00"), "2026-12-07 18:30");
      assert.equal(formatDeadlineAt("2026-12-07T10:30:00Z"), "2026-12-07 18:30");
      assert.equal(parseDeadlineInput("  "), null);
    });
    inTimezone("UTC", () => {
      assert.equal(deadlineEndMs("2026-12-07T18:30:00+08:00"), Date.parse("2026-12-07T10:30:00Z"));
      assert.equal(formatDeadlineInput("2026-12-07T18:30:00+08:00"), "2026-12-07 10:30");
    });
  });

  it("rejects invalid dates, times and unzoned API timestamps", () => {
    for (const invalid of ["2026-02-30", "2026-13-01", "2026-12-07T18:00", "2026-12-07 18:00", "2026-12-07T24:00Z", "2026-12-07T18:60Z", "2026-12-07T18:00:60Z", "2026-12-07T18:00:00+24:00", "garbage"]) {
      assert.equal(isValidDeadline(invalid), false, invalid);
      assert.equal(goalInputSchema.safeParse({ title: "Goal", dueAt: invalid }).success, false, invalid);
      assert.equal(goalPatchSchema.safeParse({ id: "goal", dueAt: invalid }).success, false, invalid);
      if (invalid !== "2026-12-07T18:00" && invalid !== "2026-12-07 18:00") assert.equal(deadlineEndMs(invalid), null);
    }
    for (const invalid of ["2026-02-30 18:00", "2026-12-07 24:00", "2026-12-07 18:60", "2026-12-07", "next week"]) {
      assert.throws(() => parseDeadlineInput(invalid), /截止日期|时间/);
    }
    assert.equal(isValidDeadline("2028-02-29T18:00:00+08:00"), true);
    assert.equal(isValidDeadline("2026-12-07T10:00Z"), true);
    assert.equal(goalPatchSchema.safeParse({ id: "goal", dueAt: null }).success, true);
  });

  it("retains end-of-day semantics for existing date-only deadlines", () => {
    inTimezone("Asia/Shanghai", () => {
      assert.equal(deadlineEndMs("2026-12-07"), new Date(2026, 11, 7, 23, 59, 59, 999).getTime());
      assert.equal(formatDeadlineAt("2026-12-07"), "2026-12-07 当日结束");
      assert.equal(formatDueShort("2026-12-07", "todo", new Date(2026, 11, 7, 18).getTime()).overdue, false);
      assert.equal(formatDueShort("2026-12-07", "todo", new Date(2026, 11, 8).getTime()).overdue, true);
      assert.equal(deadlineEndMs("2026-12-07T18:00"), new Date(2026, 11, 7, 18).getTime());
      assert.equal(formatDeadlineInput("2026-12-07T18:30"), "2026-12-07 18:30");
    });
  });

  it("marks the exact deadline overdue on the same day and uses hours/minutes in radar decisions", () => {
    const dueAt = "2026-12-07T18:00:00+08:00";
    const due = Date.parse(dueAt);
    assert.equal(formatDueShort(dueAt, "todo", due - 2 * 3600_000).label, "剩 2小时");
    assert.equal(formatDueShort(dueAt, "todo", due - 30 * 60_000).label, "剩 30分钟");
    assert.equal(formatDueShort(dueAt, "todo", due - 1).overdue, false);
    assert.equal(formatDueShort(dueAt, "todo", due).overdue, true);
    assert.equal(formatDueShort(dueAt, "todo", due + 30 * 60_000).label, "逾期 30分钟");
    assert.equal(formatDueShort(dueAt, "todo", due + 2 * 3600_000).label, "逾期 2小时");
    assert.equal(formatDueShort(dueAt, "done", due + 3600_000).overdue, false);
    assert.equal(formatDueShort(dueAt, "done", due + 3600_000).dueSoon, false);
    const goal = goalSchema.parse({ id: "goal", title: "Goal", dueAt, createdAt: "2026-12-07T00:00:00Z", updatedAt: "2026-12-07T00:00:00Z" });
    const info = evaluateGoalRadar([goal], {}, due + 2 * 3600_000).get("goal")!;
    assert.equal(info.decision?.kind, "overdue");
    assert.match(info.decision?.tag ?? "", /2小时/);
    assert.doesNotMatch(info.decision?.why ?? "", /0 ?天/);
  });

  it("computes schedule pace for goals shorter than one day", () => {
    const goal = goalSchema.parse({ id: "goal", title: "Two-hour target", startAt: "2026-12-07T08:00:00Z", dueAt: "2026-12-07T10:00:00Z", createdAt: "2026-12-07T08:00:00Z", updatedAt: "2026-12-07T08:00:00Z" });
    assert.equal(evaluateGoalRadar([goal], {}, Date.parse("2026-12-07T09:00:00Z")).get("goal")?.timePct, 50);
    assert.equal(evaluateGoalRadar([goal], {}, Date.parse("2026-12-07T10:00:00Z")).get("goal")?.timePct, 100);
  });

  it("preserves the selected local hour when moving dates, including daylight-saving changes", () => {
    inTimezone("Asia/Shanghai", () => {
      const now = new Date(2026, 11, 7, 10).getTime();
      assert.equal(formatDeadlineInput(addDaysDeadline(2, now, "2026-12-06T18:30:00+08:00")), "2026-12-09 18:30");
      assert.equal(formatDeadlineInput(addDaysDeadline(1, now)), "2026-12-08 23:00");
    });
    inTimezone("America/New_York", () => {
      assert.throws(() => parseDeadlineInput("2026-03-08 02:00"), /不存在/);
      const now = new Date(2026, 2, 7, 10).getTime();
      assert.equal(formatDeadlineInput(addDaysDeadline(1, now, "2026-03-07T18:00:00-05:00")), "2026-03-08 18:00");
    });
  });

  it("persists and clears hour-level goal deadlines through create, patch, save and restart", async () => {
    const store = new MemoryGoalStore();
    const tracker = new GoalTrackerEngine({ store });
    await tracker.initialize();
    await tracker.saveGoal({ id: "goal", title: "Goal", description: "", dueAt: "2026-12-07T18:00:00+08:00" });
    await tracker.patchGoal({ id: "goal", dueAt: "2026-12-08T09:00:00Z" });
    await tracker.saveGoal({ id: "goal", title: "Edited", description: "" });
    const reopened = new GoalTrackerEngine({ store });
    await reopened.initialize();
    assert.equal(reopened.snapshot().goals[0].dueAt, "2026-12-08T09:00:00Z");
    await reopened.patchGoal({ id: "goal", dueAt: null });
    assert.equal(reopened.snapshot().goals[0].dueAt, null);
    await reopened.dispose();
    await tracker.dispose();
  });
});
