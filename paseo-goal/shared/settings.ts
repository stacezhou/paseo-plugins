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
