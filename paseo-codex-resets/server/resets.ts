import { z } from "zod";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import type { ConsumeResetInput, ConsumeResetResult } from "../shared/contracts.ts";
import { inputSchema, type UsageInput } from "../shared/input.ts";
import {
  accountState,
  discover,
  readAuth,
  readResetState,
  requestJson,
  RESET_CREDITS_URL,
  type CredentialLookup,
} from "./usage.ts";

const consumeResponseSchema = z.object({
  code: z.enum(["reset", "nothing_to_reset", "no_credit", "already_redeemed"]),
  windows_reset: z.number().int().nonnegative().optional().default(0),
});

interface Redemption {
  creditId: string;
  attempted: boolean;
  result?: ConsumeResetResult;
  inFlight?: Promise<ConsumeResetResult>;
}

export function createResetService(
  lookup: CredentialLookup = {},
  fetchApi: typeof fetch = fetch,
) {
  const knownInputs = new Map<string, UsageInput>();
  const redemptions = new Map<string, Redemption>();
  const pendingAccounts = new Set<string>();
  const now = lookup.now ?? Date.now;

  async function discoverAccounts(scope: UsageScope) {
    const accounts = await discover(scope, lookup);
    for (const account of accounts) {
      // Only discovery may remember locators. RPC callers can never supply one.
      const input = inputSchema.parse(account.input);
      if (knownInputs.size < 64 || knownInputs.has(input.path)) knownInputs.set(input.path, input);
    }
    return accounts;
  }

  async function currentAccounts() {
    await discoverAccounts({ kind: "global" });
    const accounts = new Map<string, { input: UsageInput; auth: NonNullable<Awaited<ReturnType<typeof readAuth>>> }>();
    for (const input of knownInputs.values()) {
      const auth = await readAuth(input, lookup);
      if (auth && !accounts.has(auth.key)) accounts.set(auth.key, { input, auth });
    }
    return accounts;
  }

  async function list() {
    const accounts = await currentAccounts();
    return {
      accounts: await Promise.all([...accounts.values()].map(({ auth }) => accountState(auth, fetchApi, now()))),
    };
  }

  async function consume(input: ConsumeResetInput): Promise<ConsumeResetResult> {
    const requestKey = `${input.accountKey}:${input.idempotencyKey}`;
    let redemption = redemptions.get(requestKey);
    if (redemption && redemption.creditId !== input.creditId)
      throw new Error("This request ID was already used for another reset card.");
    if (redemption?.result) return redemption.result;
    if (redemption?.inFlight) return redemption.inFlight;
    if (pendingAccounts.has(input.accountKey))
      throw new Error("Another reset is already being used for this account. Wait for it to finish.");
    // Keep request IDs for this installation's lifetime. Never evict a possibly committed POST.
    if (!redemption && redemptions.size >= 256)
      throw new Error("Reset request limit reached. Restart the plugin before making another request.");
    redemption ??= { creditId: input.creditId, attempted: false };
    redemptions.set(requestKey, redemption);
    pendingAccounts.add(input.accountKey);
    const current = redemption;
    const pending = (async () => {
      const account = (await currentAccounts()).get(input.accountKey);
      if (!account) throw new Error("The selected Codex account is no longer signed in. Refresh the card list.");
      const { auth } = account;
      if (!auth.accountId)
        throw new Error("Unable to identify this Codex account. Sign in again with Codex CLI.");
      if (auth.expiresAt !== undefined && auth.expiresAt <= now())
        throw new Error("Codex login has expired. Sign in again with Codex CLI.");
      if (!current.attempted) {
        const state = await readResetState(auth, fetchApi, now());
        const card = state.cards.find((candidate) => candidate.id === input.creditId);
        if (state.availableCount === 0 || !card)
          throw new Error("This reset card is no longer available. Refresh the card list.");
        if (!card.canRedeem) throw new Error(card.reason ?? "This reset card cannot be used.");
      }
      // An ambiguous network failure can only retry this exact card and backend request ID.
      current.attempted = true;
      const response = consumeResponseSchema.safeParse(await requestJson(
        auth,
        `${RESET_CREDITS_URL}/consume`,
        fetchApi,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ redeem_request_id: input.idempotencyKey, credit_id: input.creditId }),
        },
      ));
      if (!response.success) throw new Error("Codex reset-card API returned an unexpected redemption response");
      const result = { code: response.data.code, windowsReset: response.data.windows_reset };
      current.result = result;
      return result;
    })();
    current.inFlight = pending;
    try {
      return await pending;
    } finally {
      delete current.inFlight;
      pendingAccounts.delete(input.accountKey);
    }
  }

  return { discover: discoverAccounts, list, consume };
}
