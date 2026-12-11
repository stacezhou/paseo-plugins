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

export const issueHubSettingsSchema = z.object({
  hubUrl: z.string().trim().default(""),
  password: z.string().default(""),
});

export type IssueHubSettings = z.output<typeof issueHubSettingsSchema>;

export const issueHubHostModeSchema = z.enum(["local", "hub", "federated_hub"]);
export type IssueHubHostMode = z.output<typeof issueHubHostModeSchema>;

export const issueHubHostSettingsSchema = issueHubSettingsSchema.extend({
  mode: issueHubHostModeSchema.optional(),
  allowRemoteControl: z.boolean().default(false),
  relayConnectedHosts: z.boolean().default(false),
});

export type IssueHubHostSettings = z.output<typeof issueHubHostSettingsSchema>;

export function resolveIssueHubHostMode(settings: Partial<IssueHubHostSettings> | null | undefined): IssueHubHostMode {
  if (!settings) return "local";
  if (settings.mode) return settings.mode;
  const hasHubCreds = Boolean(settings.hubUrl?.trim() && settings.password);
  if (!hasHubCreds) return "local";
  return settings.relayConnectedHosts ? "federated_hub" : "hub";
}

export const issueHubDeviceSettings = defineSettings({
  id: "issue-hub",
  scope: "device",
  version: 1,
  schema: issueHubSettingsSchema,
});

export const issueHubHostSettings = defineSettings({
  id: "issue-hub-host",
  scope: "host",
  version: 1,
  schema: issueHubHostSettingsSchema,
});
