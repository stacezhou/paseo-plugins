import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  hashAccountKey,
  unavailable,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { ResetAccount, ResetCard } from "../shared/contracts.ts";
import type { UsageInput } from "../shared/input.ts";
import { expirationText } from "../shared/presentation.ts";

export const RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";

export interface CredentialLookup {
  env?: NodeJS.ProcessEnv;
  home?: string;
  readFile?: (path: string) => Promise<string>;
  now?: () => number;
}

const authSchema = z.object({
  tokens: z.object({
    access_token: z.string().trim().min(1),
    account_id: z.string().min(1).optional(),
    id_token: z.string().optional(),
  }),
});

const creditSchema = z.object({
  id: z.string().min(1),
  status: z.string(),
  reset_type: z.string(),
  expires_at: z.iso.datetime({ offset: true }).nullable(),
  title: z.string().nullish(),
  is_supported_by_plan: z.boolean().optional(),
});

const responseSchema = z.object({
  available_count: z.number().int().nonnegative(),
  // A count-only response must not be mistaken for a list with zero cards.
  credits: z.array(creditSchema).nullish(),
});

export interface Auth {
  token: string;
  accountId?: string;
  expiresAt?: number;
  key: string;
  label?: string;
}

export class AuthenticationError extends Error {
  readonly status: number;
  constructor(status: number) {
    super("Codex login was rejected. Sign in again with Codex CLI.");
    this.status = status;
  }
}

function claims(token: string | undefined): Record<string, unknown> {
  try {
    const raw = token?.split(".")[1];
    const value: unknown = raw ? JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) : null;
    return value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export async function readAuth(input: UsageInput, lookup: CredentialLookup = {}): Promise<Auth | null> {
  let raw: unknown;
  try {
    raw = JSON.parse(await (lookup.readFile ?? ((path) => readFile(path, "utf8")))(input.path));
  } catch {
    return null;
  }
  const parsed = authSchema.safeParse(raw);
  if (!parsed.success) return null;
  const tokens = parsed.data.tokens;
  const access = claims(tokens.access_token);
  const id = claims(tokens.id_token);
  const accountId = tokens.account_id
    ?? string(object(access["https://api.openai.com/auth"]).chatgpt_account_id)
    ?? string(access.chatgpt_account_id)
    ?? string(object(id["https://api.openai.com/auth"]).chatgpt_account_id);
  const label = string(object(access["https://api.openai.com/profile"]).email)
    ?? string(access.email)
    ?? string(object(id["https://api.openai.com/profile"]).email)
    ?? string(id.email);
  const expiresAtMs = typeof access.exp === "number" ? access.exp * 1000 : NaN;
  const expiresAt = Number.isFinite(new Date(expiresAtMs).getTime()) ? expiresAtMs : undefined;
  return {
    token: tokens.access_token,
    accountId,
    key: `account-${hashAccountKey(accountId ?? input.path)}`,
    ...(label ? { label } : {}),
    ...(expiresAt !== undefined ? { expiresAt } : {}),
  };
}

function suppressed(env: NodeJS.ProcessEnv, launch: UsageScope["launch"]): boolean {
  if ([env.CODEX_API_KEY, env.CODEX_ACCESS_TOKEN, env.OPENAI_BASE_URL].some((value) => value?.trim()))
    return true;
  if (!launch) return false;
  if (launch.args.length) return true;
  const command = launch.command.trim();
  if (!command) return false;
  const base = command.replaceAll("\\", "/").split("/").pop()?.toLowerCase() ?? "";
  return base.replace(/\.(?:exe|cmd|bat|ps1)$/, "") !== "codex";
}

export function credentialInputs(scope: UsageScope, lookup: CredentialLookup = {}): UsageInput[] {
  if (scope.kind === "session" && scope.provider !== "codex") return [];
  const env = scope.kind === "session"
    ? scope.env
    : { ...(lookup.env ?? process.env), ...scope.launch?.env };
  if (suppressed(env, scope.launch)) return [];
  const home = env.HOME || env.USERPROFILE || lookup.home || homedir();
  const paths = scope.kind === "session"
    ? [join(env.CODEX_HOME || join(home, ".codex"), "auth.json")]
    : [
      ...(env.CODEX_HOME ? [join(env.CODEX_HOME, "auth.json")] : []),
      join(home, ".codex", "auth.json"),
    ];
  return [...new Set(paths)].map((path) => ({ path }));
}

export async function discover(scope: UsageScope, lookup: CredentialLookup = {}): Promise<UsageAccount[]> {
  const accounts: UsageAccount[] = [];
  const keys = new Set<string>();
  for (const input of credentialInputs(scope, lookup)) {
    const auth = await readAuth(input, lookup);
    if (!auth || keys.has(auth.key)) continue;
    keys.add(auth.key);
    accounts.push({
      key: auth.key,
      harness: "Codex",
      provider: "codex",
      input,
    });
  }
  return accounts;
}

export function requestHeaders(auth: Auth): Record<string, string> {
  return {
    Authorization: `Bearer ${auth.token}`,
    Accept: "application/json",
    "User-Agent": "codex-cli",
    ...(auth.accountId ? { "ChatGPT-Account-Id": auth.accountId } : {}),
  };
}

export async function requestJson(
  auth: Auth,
  url: string,
  fetchApi: typeof fetch,
  init: RequestInit = {},
): Promise<unknown> {
  let response: Response;
  try {
    response = await fetchApi(url, {
      ...init,
      headers: { ...requestHeaders(auth), ...init.headers },
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    });
  } catch {
    throw new Error("Codex reset-card request failed. Check your connection and try again.");
  }
  if (response.status === 401 || response.status === 403) throw new AuthenticationError(response.status);
  if (!response.ok) throw new Error(`Codex reset-card API returned ${response.status}`);
  try {
    return await response.json();
  } catch {
    throw new Error("Codex reset-card API returned invalid JSON");
  }
}

export interface ResetState {
  availableCount: number;
  cards: ResetCard[];
  detailsKnown: boolean;
}

export async function readResetState(
  auth: Auth,
  fetchApi: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<ResetState> {
  const parsed = responseSchema.safeParse(await requestJson(auth, RESET_CREDITS_URL, fetchApi));
  if (!parsed.success) throw new Error("Codex reset-card API returned an unexpected response");
  const cards = (parsed.data.credits ?? [])
    .filter((credit) => credit.status === "available")
    .map((credit): ResetCard => {
      const expired = credit.expires_at !== null && Date.parse(credit.expires_at) <= now;
      const supported = credit.reset_type === "codex_rate_limits" && credit.is_supported_by_plan !== false;
      return {
        id: credit.id,
        title: credit.title?.trim() || "Rate-limit reset",
        expiresAt: credit.expires_at === null ? null : new Date(credit.expires_at).toISOString(),
        canRedeem: !expired && supported,
        ...(expired ? { reason: "This reset card has expired." }
          : !supported ? { reason: "This reset card is not supported by the current plan." } : {}),
      };
    })
    .sort((a, b) => (a.expiresAt === null ? Infinity : Date.parse(a.expiresAt))
      - (b.expiresAt === null ? Infinity : Date.parse(b.expiresAt)) || a.id.localeCompare(b.id));
  return {
    availableCount: parsed.data.available_count,
    cards,
    detailsKnown: parsed.data.credits != null,
  };
}

export function resetReport(state: ResetState, now: number): UsageReport {
  const details: UsageDetail[] = state.cards.map((card, index) => ({
    // Keep the exact instant in the opaque ID so desktop/web can render its own local timezone.
    id: `reset_${index}_${card.expiresAt ?? "never"}`,
    ...expirationText(card.expiresAt, now),
  }));
  if (state.detailsKnown && state.availableCount === 0 && !state.cards.length) details.push({
    id: "empty", label: "暂无可用重置卡", value: "",
  });
  if (!state.detailsKnown || state.availableCount > state.cards.length) details.push({
    id: "partial_details",
    label: "卡片详情",
    value: state.detailsKnown
      ? "部分到期信息暂不可用"
      : "到期信息暂不可用",
  });
  return { status: "available", windows: [], balances: [], details };
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  lookup: CredentialLookup = {},
): Promise<UsageReport> {
  const auth = await readAuth(input, lookup);
  if (!auth) throw new Error("Codex login store no longer exists. Sign in with Codex CLI.");
  const now = (lookup.now ?? Date.now)();
  if (auth.expiresAt !== undefined && auth.expiresAt <= now) return unavailable({
    kind: "expired",
    expiresAt: new Date(auth.expiresAt).toISOString(),
    refreshedBy: "codex",
  });
  try {
    return resetReport(await readResetState(auth, fetchApi, now), now);
  } catch (error) {
    if (error instanceof AuthenticationError) return unavailable({
      kind: "rejected", status: error.status, refreshedBy: "codex",
    });
    throw error;
  }
}

export async function accountState(
  auth: Auth,
  fetchApi: typeof fetch,
  now: number,
): Promise<ResetAccount> {
  const account = { key: auth.key, label: auth.label ?? `Codex account ${auth.key.slice(-8)}` };
  if (auth.expiresAt !== undefined && auth.expiresAt <= now) return {
    ...account, availableCount: null, cards: [], error: "Codex login has expired. Sign in again with Codex CLI.",
  };
  try {
    const state = await readResetState(auth, fetchApi, now);
    return {
      ...account,
      availableCount: state.availableCount,
      cards: state.cards.map((card) => auth.accountId ? card : {
        ...card,
        canRedeem: false,
        reason: "Unable to identify this Codex account. Sign in again with Codex CLI.",
      }),
    };
  } catch (error) {
    return { ...account, availableCount: null, cards: [], error: (error as Error).message };
  }
}
