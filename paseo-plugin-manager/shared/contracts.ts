import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

const snapshot = z.object({
  id: z.string(),
  check: z.boolean(),
  running: z.boolean(),
  total: z.number(),
  error: z.string(),
  rows: z.array(z.object({
    label: z.string(), status: z.string(), detail: z.string(),
  })),
});
export type Snapshot = z.infer<typeof snapshot>;
export const statusRpc = defineRpc({
  name: "fleet.status", input: z.object({}), output: snapshot,
});
export const startRpc = defineRpc({
  name: "fleet.start",
  input: z.object({
    id: z.string().trim().min(1).max(180).regex(/^[a-zA-Z0-9@_][a-zA-Z0-9._/@-]*$/),
    check: z.boolean(),
  }).strict(),
  output: snapshot,
});
