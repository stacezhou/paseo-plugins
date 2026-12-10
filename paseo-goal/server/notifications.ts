import type { PluginSettings } from "@getpaseo/plugin/server";
import type { notificationSettingsSchema } from "../shared/settings.ts";
import type { GoalNotifier } from "./tracker.ts";

/** Apply the saved system reminder preference at the shared notification boundary. */
export function createGoalNotifier(
  transport: GoalNotifier,
  settings: Pick<PluginSettings<typeof notificationSettingsSchema>, "read">,
): GoalNotifier {
  return {
    async send(input) {
      const current = await settings.read();
      if (current.status !== "ready") throw new Error(current.error);
      if (!current.values.systemNotifications) {
        // Intentionally handled without transport, so computations do not retry
        // muted reminders or report an unavailable notification service.
        return { status: "suppressed", reason: "inbox_only" };
      }
      return transport.send(input);
    },
  };
}
