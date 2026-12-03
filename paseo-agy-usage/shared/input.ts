import { z } from "zod";

export const inputSchema = z
  .object({
    store: z.enum(["env", "keychain", "file"]),
    locator: z.string().min(1),
  })
  .strict();

export type UsageInput = z.infer<typeof inputSchema>;
