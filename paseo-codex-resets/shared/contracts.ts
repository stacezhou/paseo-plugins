import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const resetCardSchema = z.object({
  id: z.string(),
  title: z.string(),
  expiresAt: z.string().nullable(),
  canRedeem: z.boolean(),
  reason: z.string().optional(),
});

export const resetAccountSchema = z.object({
  key: z.string(),
  label: z.string(),
  availableCount: z.number().int().nonnegative().nullable(),
  cards: z.array(resetCardSchema),
  error: z.string().optional(),
});

export const listResetsRpc = defineRpc({
  name: "codex-resets.list",
  input: z.object({}).strict(),
  output: z.object({ accounts: z.array(resetAccountSchema) }),
});

export const consumeResetRpc = defineRpc({
  name: "codex-resets.consume",
  input: z.object({
    accountKey: z.string().min(1),
    creditId: z.string().min(1),
    idempotencyKey: z.uuid(),
  }).strict(),
  output: z.object({
    code: z.enum(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
    windowsReset: z.number().int().nonnegative(),
  }),
});

export type ResetCard = z.infer<typeof resetCardSchema>;
export type ResetAccount = z.infer<typeof resetAccountSchema>;
export type ConsumeResetInput = z.infer<typeof consumeResetRpc.input>;
export type ConsumeResetResult = z.infer<typeof consumeResetRpc.output>;
