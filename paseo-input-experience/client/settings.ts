import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const InputExperienceSettingsSchema = z.object({
  templateAction: z.enum(["fill", "send"]).default("fill"),
  templates: z.array(z.object({
    id: z.string().min(1),
    name: z.string().trim().min(1),
    prompt: z.string().refine((text) => text.trim().length > 0),
  })).default([]),
}).refine(
  ({ templates }) => new Set(templates.map(({ id }) => id)).size === templates.length,
  { message: "模板 ID 不能重复" },
);

export type InputExperienceSettings = z.output<typeof InputExperienceSettingsSchema>;
export type PromptTemplate = InputExperienceSettings["templates"][number];

export const inputExperienceSettings = defineSettings({
  id: "input-experience",
  scope: "device",
  version: 1,
  schema: InputExperienceSettingsSchema,
});
