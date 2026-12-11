import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const defaultIssueViewSchema = z.enum(["inbox", "issues", "inbox_if_nonempty"]);
export type DefaultIssueView = z.output<typeof defaultIssueViewSchema>;

export const goalSettingsSchema = z.object({
  defaultIssueView: defaultIssueViewSchema.default("inbox_if_nonempty"),
});

export const goalSettings = defineSettings({
  id: "issue-display",
  scope: "device",
  version: 1,
  schema: goalSettingsSchema,
});

export const notificationSettingsSchema = z.object({
  systemNotifications: z.boolean().default(false),
});

export const notificationSettings = defineSettings({
  id: "inbox-notifications",
  scope: "host",
  version: 1,
  schema: notificationSettingsSchema,
});

export const issueHubHostModeSchema = z.enum(["local", "federated_hub"]);
export type IssueHubHostMode = z.output<typeof issueHubHostModeSchema>;

// Gracefully downgrade any legacy persisted `"hub"` mode to `"federated_hub"`.
const persistedHostModeSchema = z.preprocess(
  (raw) => (raw === "hub" ? "federated_hub" : raw),
  issueHubHostModeSchema.optional(),
);

export const issueHubHostSettingsSchema = z.object({
  mode: persistedHostModeSchema,
});

export type IssueHubHostSettings = z.output<typeof issueHubHostSettingsSchema>;

export function resolveIssueHubHostMode(settings: Partial<IssueHubHostSettings> | null | undefined): IssueHubHostMode {
  if (!settings?.mode) return "federated_hub";
  return settings.mode === "local" ? "local" : "federated_hub";
}

export const issueHubHostSettings = defineSettings({
  id: "issue-hub-host",
  scope: "host",
  version: 1,
  schema: issueHubHostSettingsSchema,
});
