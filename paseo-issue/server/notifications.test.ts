import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { notificationSettings, notificationSettingsSchema } from "../shared/settings.ts";
import { createGoalNotifier } from "./notifications.ts";
import { MemoryGoalStore } from "./store.ts";
import { GoalTrackerEngine, type GoalNotifier } from "./tracker.ts";

describe("optional system reminders", () => {
  function fixture() {
    let values = notificationSettingsSchema.parse({});
    const sent: Parameters<GoalNotifier["send"]>[0][] = [];
    const notifier = createGoalNotifier({
      send: async (input) => { sent.push(input); return { status: "sent", notificationId: "n1" }; },
    }, {
      read: async () => ({ status: "ready", values, revision: "r1" }),
    });
    return { notifier, sent, setEnabled: (systemNotifications: boolean) => { values = { systemNotifications }; } };
  }

  it("defaults host settings to off and suppresses transport", async () => {
    assert.equal(notificationSettings.scope, "host");
    assert.deepEqual(notificationSettingsSchema.parse({}), { systemNotifications: false });
    assert.equal(notificationSettingsSchema.safeParse({ systemNotifications: "true" }).success, false);
    const f = fixture();
    assert.deepEqual(await f.notifier.send({ title: "Question", body: "Need input" }), {
      status: "suppressed", reason: "inbox_only",
    });
    assert.equal(f.sent.length, 0);
  });

  it("applies toggle changes to the next reminder and preserves notification routing", async () => {
    const f = fixture();
    const input = { title: "Question", body: "Need input", key: "q1", open: { type: "screen" as const, screenId: "goals", params: { goalId: "g1" } } };
    f.setEnabled(true);
    assert.deepEqual(await f.notifier.send(input), { status: "sent", notificationId: "n1" });
    assert.deepEqual(f.sent, [input]);
    f.setEnabled(false);
    await f.notifier.send(input);
    assert.equal(f.sent.length, 1);
  });

  it("preserves rate limits and delivery failures for computation retries", async () => {
    const settings = { read: async () => ({ status: "ready" as const, revision: "r1", values: { systemNotifications: true } }) };
    const input = { title: "Computation", body: "Failed" };
    const limited = createGoalNotifier({ send: async () => ({ status: "rate_limited" }) }, settings);
    assert.deepEqual(await limited.send(input), { status: "rate_limited" });
    const failed = createGoalNotifier({ send: async () => { throw new Error("offline"); } }, settings);
    await assert.rejects(failed.send(input), /offline/);
  });

  it("does not send or consume delivery when settings cannot be read", async () => {
    let sends = 0;
    const transport = { send: async () => { sends++; } };
    const invalid = createGoalNotifier(transport, { read: async () => ({ status: "invalid", revision: "r1", error: "bad settings" }) });
    await assert.rejects(invalid.send({ title: "Question", body: "Need input" }), /bad settings/);
    const unavailable = createGoalNotifier(transport, { read: async () => { throw new Error("read failed"); } });
    await assert.rejects(unavailable.send({ title: "Question", body: "Need input" }), /read failed/);
    assert.equal(sends, 0);
  });

  it("keeps Agent questions and review attention in the plugin Inbox", async () => {
    const f = fixture();
    const tracker = new GoalTrackerEngine({ store: new MemoryGoalStore(), notifier: f.notifier });
    await tracker.initialize();
    try {
      await tracker.saveGoal({ id: "g1", title: "Goal", description: "", status: "in_progress" });
      const actor = { kind: "agent" as const, label: "Agent" };
      await tracker.addComment({ goalId: "g1", body: "Which option?", needsHuman: true, attentionKind: "question", actor });
      const timeline = await tracker.listTimeline("g1");
      assert.ok(timeline.entries.some((entry) => entry.kind === "comment" && entry.attention?.status === "open" && entry.body === "Which option?"));
      assert.equal(tracker.snapshot().goals[0].openAttentions[0]?.kind, "question");
      await tracker.patchGoal({ id: "g1", status: "in_review" });
      assert.equal(tracker.snapshot().goals[0].status, "in_review");
      assert.equal(tracker.snapshot().error, null);
      assert.equal(f.sent.length, 0);
      f.setEnabled(true);
      await tracker.addComment({ goalId: "g1", body: "Another question", needsHuman: true, attentionKind: "question", actor });
      assert.equal(f.sent.length, 1);
    } finally {
      await tracker.dispose();
    }
  });
});
