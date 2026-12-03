import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { UsageInput } from "../shared/input";

const CLOUDCODE_BASE_URL = "https://daily-cloudcode-pa.googleapis.com";
const DEFAULT_PROJECT = "aicode-consumers";
const ANTIGRAVITY_USER_AGENT = "antigravity/1.5.21 darwin/arm64";

// Antigravity CLI (`agy`) stores its OAuth credentials in macOS Keychain
// using go-keyring (`go-keyring-base64:<base64 JSON>`).
const AGY_KEYCHAIN_SERVICE = "gemini";
const AGY_KEYCHAIN_ACCOUNT = "antigravity";
const AGY_KEYCHAIN_PREFIX = "go-keyring-base64:";
const KEYCHAIN_TIMEOUT_MS = 2_000;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
const REFRESH_COOLDOWN_MS = 300_000;
const REFRESH_CLI_TIMEOUT_MS = 10_000;

const FIVE_HOURS_SECONDS = 5 * 3600;
const WEEKLY_SECONDS = 7 * 86400;

const execFileAsync = promisify(execFile);
const lastRefreshAttemptAt = new Map<string, number>();

export type SecurityCommandRunner = (args: string[]) => Promise<string | null>;
export type KeychainReader = (service: string, account: string) => Promise<string | null>;
export type AgyTokenRefresher = (env?: NodeJS.ProcessEnv) => Promise<boolean>;

export interface AgyCredentialLookup {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  readKeychain?: KeychainReader;
  refreshCliToken?: AgyTokenRefresher;
  now?: () => number;
}

export interface AgyCredentials {
  accessToken: string;
  refreshToken?: string;
  expiresAtMs?: number;
  email?: string;
}

const ApiNumberSchema = z.coerce.number().finite();

const StoredOAuthSchema = z.object({
  token: z
    .object({
      access_token: z.string().min(1).optional(),
      refresh_token: z.string().min(1).optional(),
      expiry: z.union([z.string(), z.number()]).optional(),
    })
    .optional(),
  access_token: z.string().min(1).optional(),
  refresh_token: z.string().min(1).optional(),
  expiry: z.union([z.string(), z.number()]).optional(),
  expiry_date: z.number().finite().optional(),
  id_token_email: z.string().min(1).optional(),
  email: z.string().min(1).optional(),
});

const TierSchema = z.object({
  id: z.string().optional(),
  name: z.string().optional(),
});

const LoadCodeAssistResponseSchema = z.object({
  cloudaicompanionProject: z.string().min(1).optional(),
  currentTier: TierSchema.nullish(),
  paidTier: TierSchema.nullish(),
});

const QuotaSummaryBucketSchema = z.object({
  bucketId: z.string().optional(),
  displayName: z.string().optional(),
  description: z.string().optional(),
  window: z.string().optional(),
  remainingFraction: ApiNumberSchema.optional(),
  disabled: z.boolean().optional(),
  resetTime: z.string().nullish(),
});

const QuotaSummaryGroupSchema = z.object({
  displayName: z.string().optional(),
  description: z.string().optional(),
  buckets: z.array(QuotaSummaryBucketSchema).optional(),
});

const RetrieveUserQuotaSummaryResponseSchema = z.object({
  buckets: z.array(QuotaSummaryBucketSchema).optional(),
  groups: z.array(QuotaSummaryGroupSchema).optional(),
});

const ModelQuotaBucketSchema = z.object({
  modelId: z.string().min(1),
  tokenType: z.string().optional(),
  remainingFraction: ApiNumberSchema.optional(),
  resetTime: z.string().nullish(),
});

const RetrieveUserQuotaResponseSchema = z.object({
  buckets: z.array(ModelQuotaBucketSchema).optional(),
});

async function runSecurityCommand(args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("security", args, {
      timeout: KEYCHAIN_TIMEOUT_MS,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export function readAgyKeychainRaw(
  service: string = AGY_KEYCHAIN_SERVICE,
  account: string = AGY_KEYCHAIN_ACCOUNT,
  run: SecurityCommandRunner = runSecurityCommand,
): Promise<string | null> {
  return run(["find-generic-password", "-s", service, "-a", account, "-w"]);
}

function parseTimestampMs(value: string | number | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.abs(value) < 10_000_000_000 ? value * 1000 : value;
  }
  const raw = String(value).trim();
  if (!raw) return undefined;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function toIsoStringOrNull(value: string | null | undefined): string | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Decode Antigravity's stored credential payload from macOS Keychain
 * (`go-keyring-base64:<base64>`, hex-encoded string, or plain JSON).
 */
export function parseAgyCredentialPayload(raw: string | null | undefined): AgyCredentials | null {
  let text = raw?.trim();
  if (!text) return null;

  // macOS `security -w` returns hex when the stored blob contains non-printable bytes.
  if (/^[0-9a-fA-F]+$/.test(text) && text.length % 2 === 0 && text.length > 32) {
    try {
      const decoded = Buffer.from(text, "hex").toString("utf8").trim();
      if (decoded.startsWith(AGY_KEYCHAIN_PREFIX) || decoded.startsWith("{")) {
        text = decoded;
      }
    } catch {
      // Keep original text.
    }
  }

  if (text.startsWith(AGY_KEYCHAIN_PREFIX)) {
    try {
      text = Buffer.from(text.slice(AGY_KEYCHAIN_PREFIX.length), "base64").toString("utf8").trim();
    } catch {
      return null;
    }
  }

  if (!text.startsWith("{")) {
    // Plain bearer token (e.g., from an environment variable).
    return { accessToken: text };
  }

  try {
    const parsed = StoredOAuthSchema.safeParse(JSON.parse(text));
    if (!parsed.success) return null;
    const data = parsed.data;
    const accessToken = data.token?.access_token ?? data.access_token;
    if (!accessToken) return null;
    const refreshToken = data.token?.refresh_token ?? data.refresh_token;
    const expiresAtMs =
      parseTimestampMs(data.token?.expiry) ??
      parseTimestampMs(data.expiry) ??
      parseTimestampMs(data.expiry_date);
    const email = data.id_token_email ?? data.email;
    return {
      accessToken,
      ...(refreshToken ? { refreshToken } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      ...(email ? { email } : {}),
    };
  } catch {
    return null;
  }
}

async function readCredentialsFromFile(path: string): Promise<AgyCredentials | null> {
  if (!existsSync(path)) return null;
  try {
    return parseAgyCredentialPayload(await readFile(path, "utf8"));
  } catch {
    return null;
  }
}

export async function readCredentials(
  input: UsageInput,
  lookup: AgyCredentialLookup = {},
): Promise<AgyCredentials | null> {
  const env = lookup.env ?? process.env;
  switch (input.store) {
    case "env":
      return parseAgyCredentialPayload(env[input.locator]);
    case "file":
      return readCredentialsFromFile(input.locator);
    case "keychain": {
      if (!lookup.readKeychain && (lookup.platform ?? process.platform) !== "darwin") {
        return null;
      }
      const [service, account] = parseKeychainLocator(input.locator);
      const reader = lookup.readKeychain ?? readAgyKeychainRaw;
      return parseAgyCredentialPayload(await reader(service, account));
    }
  }
}

function parseKeychainLocator(locator: string): readonly [string, string] {
  const separator = locator.indexOf(":");
  if (separator === -1) return [locator, AGY_KEYCHAIN_ACCOUNT];
  return [locator.slice(0, separator), locator.slice(separator + 1)];
}

async function defaultRefreshCliToken(env?: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    await execFileAsync("agy", ["models"], {
      env: env ?? process.env,
      timeout: REFRESH_CLI_TIMEOUT_MS,
      maxBuffer: 64 * 1024,
    });
    return true;
  } catch {
    return false;
  }
}

async function tryRefreshCredentials(
  input: UsageInput,
  lookup: AgyCredentialLookup,
  now: () => number,
): Promise<AgyCredentials | null> {
  if (input.store === "env") return null;
  const key = `${input.store}:${input.locator}`;
  const current = now();
  const last = lastRefreshAttemptAt.get(key);
  if (last !== undefined && current - last < REFRESH_COOLDOWN_MS) {
    return null;
  }
  lastRefreshAttemptAt.set(key, current);

  const refresher = lookup.refreshCliToken ?? defaultRefreshCliToken;
  const refreshed = await refresher(lookup.env);
  if (!refreshed) return null;
  return readCredentials(input, lookup);
}

function globalCandidates(lookup: AgyCredentialLookup): UsageInput[] {
  const platform = lookup.platform ?? process.platform;
  const env = lookup.env ?? process.env;
  const home = lookup.home ?? homedir();

  const candidates: UsageInput[] = [];
  const seen = new Set<string>();
  const add = (input: UsageInput) => {
    const id = `${input.store}:${input.locator}`;
    if (seen.has(id)) return;
    seen.add(id);
    candidates.push(input);
  };

  for (const locator of ["ANTIGRAVITY_ACCESS_TOKEN", "AGY_ACCESS_TOKEN"]) {
    add({ store: "env", locator });
  }

  if (platform === "darwin") {
    add({ store: "keychain", locator: `${AGY_KEYCHAIN_SERVICE}:${AGY_KEYCHAIN_ACCOUNT}` });
  }

  add({ store: "file", locator: join(home, ".gemini", "antigravity-cli", "oauth_creds.json") });
  add({ store: "file", locator: join(home, ".gemini", "antigravity", "oauth_creds.json") });
  if (env.XDG_CONFIG_HOME) {
    add({ store: "file", locator: join(env.XDG_CONFIG_HOME, "antigravity", "auth.json") });
  }
  add({ store: "file", locator: join(home, ".config", "antigravity", "auth.json") });

  return candidates;
}

function agyAccount(credentials: AgyCredentials, input: UsageInput): UsageAccount {
  const identitySeed = credentials.email ?? JSON.stringify(input);
  const key = credentials.email
    ? `account-${hashAccountKey(credentials.email.toLowerCase())}`
    : `store-${hashAccountKey(identitySeed)}`;
  return {
    key,
    ...(credentials.email ? { label: credentials.email } : {}),
    harness: "Antigravity CLI",
    provider: "antigravity",
    input,
  };
}

export async function discover(lookup: AgyCredentialLookup = {}): Promise<UsageAccount[]> {
  const accounts: UsageAccount[] = [];
  const seenKeys = new Set<string>();
  for (const input of globalCandidates(lookup)) {
    const credentials = await readCredentials(input, lookup);
    if (!credentials) continue;
    const account = agyAccount(credentials, input);
    if (seenKeys.has(account.key)) continue;
    seenKeys.add(account.key);
    accounts.push(account);
  }
  return accounts;
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
  platform: NodeJS.Platform = process.platform,
  readKeychain: KeychainReader = readAgyKeychainRaw,
): Promise<UsageAccount[]> {
  if (scope.provider !== "antigravity") return [];
  const home = scope.env.HOME || scope.env.USERPROFILE || homedir();
  return discover({ platform, home, env: scope.env, readKeychain });
}

function roundPct(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function usedPctFromRemainingFraction(fraction: number | undefined): number | null {
  if (fraction === undefined || !Number.isFinite(fraction)) return null;
  return roundPct((1 - fraction) * 100);
}

interface QuotaPool {
  usedPct: number;
  resetsAt: string | null;
}

function mergeMostConstrainedPool(pools: readonly QuotaPool[]): QuotaPool | null {
  let chosen: QuotaPool | null = null;
  for (const pool of pools) {
    if (!chosen || pool.usedPct > chosen.usedPct) {
      chosen = pool;
      continue;
    }
    if (pool.usedPct === chosen.usedPct && pool.resetsAt) {
      if (!chosen.resetsAt || Date.parse(pool.resetsAt) < Date.parse(chosen.resetsAt)) {
        chosen = pool;
      }
    }
  }
  return chosen;
}

function classifyModelFamily(modelId: string): "gemini" | "claude_gpt" | "ignore" {
  const id = modelId.toLowerCase();
  if (id.startsWith("tab_") || id.startsWith("chat_")) return "ignore";
  if (id.startsWith("gemini-")) return "gemini";
  if (id.startsWith("claude-") || id.startsWith("gpt-")) return "claude_gpt";
  return "ignore";
}

function summarizeModelFamily(
  buckets: readonly z.infer<typeof ModelQuotaBucketSchema>[],
  targetFamily: "gemini" | "claude_gpt",
): QuotaPool | null {
  const candidates: QuotaPool[] = [];
  for (const bucket of buckets) {
    if (classifyModelFamily(bucket.modelId) !== targetFamily) continue;
    const usedPct = usedPctFromRemainingFraction(bucket.remainingFraction);
    if (usedPct === null) continue;
    candidates.push({
      usedPct,
      resetsAt: toIsoStringOrNull(bucket.resetTime),
    });
  }
  return mergeMostConstrainedPool(candidates);
}

function isFiveHourBucket(bucket: z.infer<typeof QuotaSummaryBucketSchema>): boolean {
  const win = bucket.window?.toLowerCase() ?? "";
  const id = bucket.bucketId?.toLowerCase() ?? "";
  return win === "5h" || id.endsWith("-5h") || id === "5h";
}

function isWeeklyBucket(bucket: z.infer<typeof QuotaSummaryBucketSchema>): boolean {
  const win = bucket.window?.toLowerCase() ?? "";
  const id = bucket.bucketId?.toLowerCase() ?? "";
  return win === "weekly" || win === "7d" || id.endsWith("-weekly") || id === "weekly";
}

async function postCloudCode(
  path: string,
  accessToken: string,
  body: Record<string, unknown>,
  fetchApi: typeof fetch,
): Promise<{ status: number; data: unknown }> {
  const response = await fetchApi(`${CLOUDCODE_BASE_URL}${path}`, {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `Bearer ${accessToken}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "User-Agent": ANTIGRAVITY_USER_AGENT,
    },
    body: JSON.stringify(body),
  });

  if (response.status === 401 || response.status === 403) {
    return { status: response.status, data: null };
  }
  if (!response.ok) {
    throw new Error(`Antigravity API ${path} returned ${response.status}`);
  }
  const text = await response.text();
  if (text.trim().startsWith("<")) {
    throw new Error(`Antigravity API ${path} returned HTML`);
  }
  return { status: response.status, data: text ? JSON.parse(text) : {} };
}

async function queryAntigravityUsage(
  accessToken: string,
  fetchApi: typeof fetch,
): Promise<
  | { kind: "rejected"; status: number }
  | {
      kind: "ok";
      planLabel?: string;
      summary: z.infer<typeof RetrieveUserQuotaSummaryResponseSchema>;
      modelQuota: z.infer<typeof RetrieveUserQuotaResponseSchema>;
    }
> {
  const codeAssistRes = await postCloudCode(
    "/v1internal:loadCodeAssist",
    accessToken,
    { metadata: { ideType: "ANTIGRAVITY" } },
    fetchApi,
  );
  if (codeAssistRes.status === 401 || codeAssistRes.status === 403) {
    return { kind: "rejected", status: codeAssistRes.status };
  }

  const codeAssist = LoadCodeAssistResponseSchema.parse(codeAssistRes.data);
  const project = codeAssist.cloudaicompanionProject ?? DEFAULT_PROJECT;
  const planLabel = codeAssist.paidTier?.name ?? codeAssist.currentTier?.name ?? undefined;

  const [summaryRes, modelQuotaRes] = await Promise.all([
    postCloudCode("/v1internal:retrieveUserQuotaSummary", accessToken, { project }, fetchApi),
    postCloudCode("/v1internal:retrieveUserQuota", accessToken, { project }, fetchApi),
  ]);

  if (summaryRes.status === 401 || summaryRes.status === 403) {
    return { kind: "rejected", status: summaryRes.status };
  }
  if (modelQuotaRes.status === 401 || modelQuotaRes.status === 403) {
    return { kind: "rejected", status: modelQuotaRes.status };
  }

  return {
    kind: "ok",
    planLabel,
    summary: RetrieveUserQuotaSummaryResponseSchema.parse(summaryRes.data),
    modelQuota: RetrieveUserQuotaResponseSchema.parse(modelQuotaRes.data),
  };
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  lookup: AgyCredentialLookup = {},
): Promise<UsageReport> {
  const now = lookup.now ?? Date.now;
  let credentials = await readCredentials(input, lookup);
  if (!credentials) throw new Error("Antigravity CLI login store no longer exists");

  let attemptedRefresh = false;
  if (
    credentials.expiresAtMs !== undefined &&
    credentials.expiresAtMs <= now() + TOKEN_EXPIRY_SKEW_MS
  ) {
    attemptedRefresh = true;
    const refreshed = await tryRefreshCredentials(input, lookup, now);
    if (
      refreshed &&
      (refreshed.expiresAtMs === undefined || refreshed.expiresAtMs > now() + TOKEN_EXPIRY_SKEW_MS)
    ) {
      credentials = refreshed;
    } else {
      return unavailable({
        kind: "expired",
        expiresAt: new Date(credentials.expiresAtMs).toISOString(),
        refreshedBy: "agy",
      });
    }
  }

  let result = await queryAntigravityUsage(credentials.accessToken, fetchApi);
  if (result.kind === "rejected" && result.status === 401 && !attemptedRefresh) {
    const refreshed = await tryRefreshCredentials(input, lookup, now);
    if (refreshed && refreshed.accessToken !== credentials.accessToken) {
      credentials = refreshed;
      result = await queryAntigravityUsage(credentials.accessToken, fetchApi);
    }
  }

  if (result.kind === "rejected") {
    return unavailable({
      kind: "rejected",
      status: result.status,
      refreshedBy: "agy",
    });
  }

  const allSummaryBuckets = [
    ...(result.summary.buckets ?? []),
    ...(result.summary.groups ?? []).flatMap((group) => group.buckets ?? []),
  ].filter((bucket) => !bucket.disabled);

  const summaryFiveHourPools: QuotaPool[] = [];
  const summaryWeeklyPools: QuotaPool[] = [];
  for (const bucket of allSummaryBuckets) {
    const usedPct = usedPctFromRemainingFraction(bucket.remainingFraction);
    if (usedPct === null) continue;
    const pool: QuotaPool = { usedPct, resetsAt: toIsoStringOrNull(bucket.resetTime) };
    if (isFiveHourBucket(bucket)) summaryFiveHourPools.push(pool);
    else if (isWeeklyBucket(bucket)) summaryWeeklyPools.push(pool);
  }

  const modelBuckets = result.modelQuota.buckets ?? [];
  const geminiFiveHour = summarizeModelFamily(modelBuckets, "gemini");
  const claudeGptModelFiveHour = summarizeModelFamily(modelBuckets, "claude_gpt");

  // Enrich 3P/Claude summary 5h pool with resetTime from model-level quota if omitted.
  const summaryFiveHour = mergeMostConstrainedPool(summaryFiveHourPools);
  const claudeGptFiveHour: QuotaPool | null = summaryFiveHour
    ? {
        usedPct: summaryFiveHour.usedPct,
        resetsAt: summaryFiveHour.resetsAt ?? claudeGptModelFiveHour?.resetsAt ?? null,
      }
    : claudeGptModelFiveHour;

  const overallFiveHour = mergeMostConstrainedPool(
    [geminiFiveHour, claudeGptFiveHour].filter((pool): pool is QuotaPool => pool !== null),
  );
  const overallWeekly = mergeMostConstrainedPool(summaryWeeklyPools);

  const windows: UsageWindow[] = [];

  // Sidebar summary windows: compact `5h` and `wk` (matching Paseo's native sidebar style).
  if (overallFiveHour) {
    windows.push(
      windowFromUsedPct({
        id: "five_hour",
        label: "Session",
        shortLabel: "5h",
        summary: true,
        utilizationPct: overallFiveHour.usedPct,
        durationSeconds: FIVE_HOURS_SECONDS,
        resetsAt: overallFiveHour.resetsAt,
        tone: toneFromUsedPct(overallFiveHour.usedPct),
      }),
    );
  }

  if (overallWeekly) {
    windows.push(
      windowFromUsedPct({
        id: "weekly",
        label: "Weekly",
        shortLabel: "wk",
        summary: true,
        utilizationPct: overallWeekly.usedPct,
        durationSeconds: WEEKLY_SECONDS,
        resetsAt: overallWeekly.resetsAt,
        tone: toneFromUsedPct(overallWeekly.usedPct),
      }),
    );
  }

  // Detail-only model family breakdown bars (summary: false so sidebar stays uncluttered).
  if (geminiFiveHour) {
    windows.push(
      windowFromUsedPct({
        id: "gemini_five_hour",
        label: "Gemini · 5h",
        shortLabel: "Gemini 5h",
        summary: false,
        utilizationPct: geminiFiveHour.usedPct,
        durationSeconds: FIVE_HOURS_SECONDS,
        resetsAt: geminiFiveHour.resetsAt,
        tone: toneFromUsedPct(geminiFiveHour.usedPct),
      }),
    );
  }

  if (claudeGptFiveHour) {
    windows.push(
      windowFromUsedPct({
        id: "claude_gpt_five_hour",
        label: "Claude & GPT · 5h",
        shortLabel: "Claude 5h",
        summary: false,
        utilizationPct: claudeGptFiveHour.usedPct,
        durationSeconds: FIVE_HOURS_SECONDS,
        resetsAt: claudeGptFiveHour.resetsAt,
        tone: toneFromUsedPct(claudeGptFiveHour.usedPct),
      }),
    );
  }

  const details: UsageDetail[] = [];

  return {
    status: "available",
    planLabel: result.planLabel,
    windows,
    balances: [],
    details,
  };
}
