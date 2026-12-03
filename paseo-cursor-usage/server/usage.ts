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
  usedPctOf,
  windowFromUsedPct,
  type UsageAccount,
  type UsageBalance,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageWindow,
} from "@getpaseo/plugin/server/usage";
import { z } from "zod";
import type { UsageInput } from "../shared/input";

const CURSOR_USAGE_SUMMARY_URL = "https://cursor.com/api/usage-summary";
const CURSOR_AUTH_ME_URL = "https://cursor.com/api/auth/me";

// On macOS, cursor-agent stores its access token in Keychain by default
// unless AGENT_CLI_CREDENTIAL_STORE=file is configured.
const CURSOR_KEYCHAIN_SERVICE = "cursor-access-token";
const CURSOR_KEYCHAIN_ACCOUNT = "cursor-user";
const CURSOR_KEYCHAIN_TIMEOUT_MS = 2_000;
const ENCRYPTED_CURSOR_TOKEN_PREFIX = "cursor-safe-storage:";

const PROFILE_TTL_MS = 300_000;
const PROFILE_CACHE_LIMIT = 64;

const execFileAsync = promisify(execFile);

export type SecurityCommandRunner = (args: string[]) => Promise<string | null>;
export type CursorKeychainReader = (service: string) => Promise<string | null>;

export interface CursorCredentialLookup {
  platform?: NodeJS.Platform;
  home?: string;
  env?: NodeJS.ProcessEnv;
  readKeychain?: CursorKeychainReader;
  now?: () => number;
}

const ApiNumberSchema = z.coerce.number().finite();
const ApiNullableNumberSchema = z.preprocess(
  (value) => (value == null ? null : value),
  ApiNumberSchema.nullable(),
);

const TimestampSchema = z.preprocess(
  (value) => (typeof value === "string" || typeof value === "number" ? value : null),
  z.union([z.string(), z.number()]).nullable(),
);

const SpendBucketSchema = z.object({
  enabled: z.boolean().optional(),
  used: ApiNullableNumberSchema.optional().default(null),
  limit: ApiNullableNumberSchema.optional().default(null),
  remaining: ApiNullableNumberSchema.optional().default(null),
});

const PlanBucketSchema = SpendBucketSchema.extend({
  autoPercentUsed: ApiNullableNumberSchema.optional().default(null),
  apiPercentUsed: ApiNullableNumberSchema.optional().default(null),
  totalPercentUsed: ApiNullableNumberSchema.optional().default(null),
});

const CursorUsageSummarySchema = z.object({
  billingCycleStart: TimestampSchema.optional().default(null),
  billingCycleEnd: TimestampSchema.optional().default(null),
  membershipType: z.string().nullish(),
  limitType: z.string().nullish(),
  isUnlimited: z.boolean().optional(),
  individualUsage: z
    .object({
      overall: SpendBucketSchema.nullish(),
      plan: PlanBucketSchema.nullish(),
      onDemand: SpendBucketSchema.nullish(),
    })
    .nullish(),
  teamUsage: z
    .object({
      onDemand: SpendBucketSchema.nullish(),
    })
    .nullish(),
});

const CursorAuthFileSchema = z.object({
  accessToken: z.string().optional(),
});

const CursorJwtPayloadSchema = z.object({
  sub: z.string().min(1),
  exp: z.number().finite().optional(),
});

const CursorAuthMeSchema = z.object({
  email: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  sub: z.string().min(1).optional(),
});

interface ParsedCursorSession {
  cookieHeader: string;
  sub?: string;
  expiresAtMs?: number;
}

interface ProfileCacheEntry {
  at: number;
  label: Promise<string | undefined>;
}

const profileCache = new Map<string, ProfileCacheEntry>();

async function runSecurityCommand(args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("security", args, {
      timeout: CURSOR_KEYCHAIN_TIMEOUT_MS,
    });
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export function readCursorAgentKeychainToken(
  service: string = CURSOR_KEYCHAIN_SERVICE,
  run: SecurityCommandRunner = runSecurityCommand,
): Promise<string | null> {
  return run(["find-generic-password", "-s", service, "-a", CURSOR_KEYCHAIN_ACCOUNT, "-w"]);
}

function usableCursorToken(value: string | null | undefined): string | null {
  const token = value?.trim();
  if (!token || token.startsWith(ENCRYPTED_CURSOR_TOKEN_PREFIX)) return null;
  return token;
}

async function readCursorTokenFromAuthJson(path: string): Promise<string | null> {
  if (!existsSync(path)) return null;
  try {
    const parsed = CursorAuthFileSchema.parse(JSON.parse(await readFile(path, "utf8")));
    return usableCursorToken(parsed.accessToken);
  } catch {
    return null;
  }
}

async function readToken(
  input: UsageInput,
  lookup: CursorCredentialLookup = {},
): Promise<string | undefined> {
  const env = lookup.env ?? process.env;
  switch (input.store) {
    case "env":
      return usableCursorToken(env[input.locator]) ?? undefined;
    case "file":
      return (await readCursorTokenFromAuthJson(input.locator)) ?? undefined;
    case "keychain": {
      if (!lookup.readKeychain && (lookup.platform ?? process.platform) !== "darwin") {
        return undefined;
      }
      const readKeychain = lookup.readKeychain ?? readCursorAgentKeychainToken;
      return usableCursorToken(await readKeychain(input.locator)) ?? undefined;
    }
  }
}

function decodeJwtPayload(token: string): z.infer<typeof CursorJwtPayloadSchema> | null {
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const decoded: unknown = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const parsed = CursorJwtPayloadSchema.safeParse(decoded);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function extractUserIdFromSub(sub: string): string {
  const separatorIndex = sub.lastIndexOf("|");
  return separatorIndex >= 0 ? sub.slice(separatorIndex + 1) : sub;
}

/**
 * Build the `WorkosCursorSessionToken` cookie required by `cursor.com/api/*`
 * from a Cursor CLI JWT access token (or pass through a prebuilt session token).
 */
export function buildCursorSessionCookie(rawToken: string): ParsedCursorSession | null {
  const token = rawToken.trim();
  if (!token) return null;

  // Support an explicit WorkosCursorSessionToken value (`user_xxx::jwt` or `user_xxx%3A%3Ajwt`).
  const encodedDelimiter = "%3A%3A";
  const plainDelimiter = "::";
  if (token.includes(encodedDelimiter) || token.includes(plainDelimiter)) {
    const isEncoded = token.includes(encodedDelimiter);
    const delimiter = isEncoded ? encodedDelimiter : plainDelimiter;
    const idx = token.indexOf(delimiter);
    const rawUser = token.slice(0, idx);
    const rawJwt = token.slice(idx + delimiter.length);
    if (!rawUser || !rawJwt) return null;
    const jwt = isEncoded ? decodeURIComponent(rawJwt) : rawJwt;
    const payload = decodeJwtPayload(jwt);
    const cookieValue = isEncoded
      ? token
      : `${encodeURIComponent(rawUser)}%3A%3A${encodeURIComponent(rawJwt)}`;
    return {
      cookieHeader: `WorkosCursorSessionToken=${cookieValue}`,
      sub: payload?.sub ?? (isEncoded ? decodeURIComponent(rawUser) : rawUser),
      expiresAtMs: payload?.exp !== undefined ? payload.exp * 1000 : undefined,
    };
  }

  const payload = decodeJwtPayload(token);
  if (!payload) return null;

  const userId = extractUserIdFromSub(payload.sub);
  if (!userId) return null;

  const cookieValue = `${encodeURIComponent(userId)}%3A%3A${encodeURIComponent(token)}`;
  return {
    cookieHeader: `WorkosCursorSessionToken=${cookieValue}`,
    sub: payload.sub,
    expiresAtMs: payload.exp !== undefined ? payload.exp * 1000 : undefined,
  };
}

function toIsoStringOrNull(value: string | number | null): string | null {
  if (value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;

  const numeric = Number(raw);
  if (Number.isFinite(numeric)) {
    const timestampMs = Math.abs(numeric) < 10_000_000_000 ? numeric * 1000 : numeric;
    const date = new Date(timestampMs);
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
  }

  const date = new Date(raw);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function durationSecondsBetween(startIso: string | null, endIso: string | null): number | undefined {
  if (!startIso || !endIso) return undefined;
  const deltaMs = Date.parse(endIso) - Date.parse(startIso);
  if (!Number.isFinite(deltaMs) || deltaMs <= 0) return undefined;
  return Math.round(deltaMs / 1000);
}

function centsToDollars(value: number | null | undefined): number | null {
  return value == null ? null : Math.round(value) / 100;
}

function roundPct(value: number | null): number | null {
  if (value === null || !Number.isFinite(value)) return null;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function formatPlanLabel(membershipType: string | null | undefined): string | undefined {
  const raw = membershipType?.trim();
  if (!raw) return undefined;
  return raw
    .split(/[_-\s]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1).toLowerCase())
    .join(" ");
}

function pruneProfileCache(now: number): void {
  for (const [key, entry] of profileCache) {
    if (now - entry.at >= PROFILE_TTL_MS) {
      profileCache.delete(key);
    }
  }
}

async function resolveAccountLabel(
  session: ParsedCursorSession,
  fetchApi: typeof fetch,
  now: () => number,
): Promise<string | undefined> {
  const cacheKey = hashAccountKey(session.sub ?? session.cookieHeader);
  const current = now();
  pruneProfileCache(current);
  const cached = profileCache.get(cacheKey);
  if (cached) return cached.label;

  while (profileCache.size >= PROFILE_CACHE_LIMIT) {
    const oldest = profileCache.keys().next().value;
    if (oldest === undefined) break;
    profileCache.delete(oldest);
  }

  const request = (async () => {
    try {
      const response = await fetchApi(CURSOR_AUTH_ME_URL, {
        signal: AbortSignal.timeout(5_000),
        headers: {
          Cookie: session.cookieHeader,
          Accept: "application/json",
        },
      });
      if (!response.ok) return undefined;
      const parsed = CursorAuthMeSchema.safeParse(await response.json());
      return parsed.success ? (parsed.data.email ?? parsed.data.name) : undefined;
    } catch {
      return undefined;
    }
  })();

  profileCache.set(cacheKey, { at: current, label: request });
  return request;
}

async function cursorAccount(
  token: string,
  input: UsageInput,
  fetchApi: typeof fetch,
  now: () => number,
): Promise<UsageAccount> {
  const session = buildCursorSessionCookie(token);
  const key = session?.sub
    ? `account-${hashAccountKey(session.sub)}`
    : `store-${hashAccountKey(JSON.stringify(input))}`;

  let label: string | undefined;
  if (session && (session.expiresAtMs === undefined || session.expiresAtMs > now())) {
    label = await resolveAccountLabel(session, fetchApi, now);
  }

  return {
    key,
    ...(label ? { label } : {}),
    harness: "Cursor CLI",
    provider: "cursor",
    input,
  };
}

function globalCandidates(lookup: CursorCredentialLookup): UsageInput[] {
  const platform = lookup.platform ?? process.platform;
  const env = lookup.env ?? process.env;
  const home = lookup.home ?? homedir();
  const appData =
    env.APPDATA || (platform === "win32" ? join(home, "AppData", "Roaming") : undefined);

  const candidates: UsageInput[] = [];
  const seenLocators = new Set<string>();
  const add = (input: UsageInput) => {
    const id = `${input.store}:${input.locator}`;
    if (seenLocators.has(id)) return;
    seenLocators.add(id);
    candidates.push(input);
  };

  for (const locator of ["CURSOR_ACCESS_TOKEN", "CURSOR_AUTH_TOKEN", "CURSOR_TOKEN"]) {
    add({ store: "env", locator });
  }

  // Prioritize Cursor CLI credential stores.
  if (platform === "darwin") {
    if (env.AGENT_CLI_CREDENTIAL_STORE === "file") {
      add({ store: "file", locator: join(home, ".cursor", "auth.json") });
      add({ store: "keychain", locator: CURSOR_KEYCHAIN_SERVICE });
    } else {
      add({ store: "keychain", locator: CURSOR_KEYCHAIN_SERVICE });
      add({ store: "file", locator: join(home, ".cursor", "auth.json") });
    }
  }

  if (appData) {
    add({ store: "file", locator: join(appData, "Cursor", "auth.json") });
  }
  if (env.XDG_CONFIG_HOME) {
    add({ store: "file", locator: join(env.XDG_CONFIG_HOME, "cursor", "auth.json") });
  }
  add({ store: "file", locator: join(home, ".config", "cursor", "auth.json") });

  return candidates;
}

export async function discover(
  lookup: CursorCredentialLookup = {},
  fetchApi: typeof fetch = fetch,
): Promise<UsageAccount[]> {
  const now = lookup.now ?? Date.now;
  const accounts: UsageAccount[] = [];
  const seenTokens = new Set<string>();
  for (const input of globalCandidates(lookup)) {
    const token = await readToken(input, lookup);
    if (!token || seenTokens.has(token)) continue;
    if (!buildCursorSessionCookie(token)) continue;
    seenTokens.add(token);
    accounts.push(await cursorAccount(token, input, fetchApi, now));
  }
  return accounts;
}

function cursorAgentLogin(
  env: Record<string, string>,
  platform: NodeJS.Platform,
): UsageInput | null {
  if (env.CURSOR_API_KEY) return null;
  if (usableCursorToken(env.CURSOR_AUTH_TOKEN)) {
    return { store: "env", locator: "CURSOR_AUTH_TOKEN" };
  }
  if (usableCursorToken(env.CURSOR_ACCESS_TOKEN)) {
    return { store: "env", locator: "CURSOR_ACCESS_TOKEN" };
  }
  const store = env.AGENT_CLI_CREDENTIAL_STORE;
  if (store === "memory") return null;
  const home = env.HOME || env.USERPROFILE || homedir();
  if (platform === "darwin") {
    return store === "file"
      ? { store: "file", locator: join(home, ".cursor", "auth.json") }
      : { store: "keychain", locator: CURSOR_KEYCHAIN_SERVICE };
  }
  if (platform === "win32") {
    return {
      store: "file",
      locator: join(env.APPDATA || join(home, "AppData", "Roaming"), "Cursor", "auth.json"),
    };
  }
  return {
    store: "file",
    locator: join(env.XDG_CONFIG_HOME || join(home, ".config"), "cursor", "auth.json"),
  };
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
  platform: NodeJS.Platform = process.platform,
  readKeychain: CursorKeychainReader = readCursorAgentKeychainToken,
  fetchApi: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<UsageAccount[]> {
  if (scope.provider !== "cursor") return [];
  const input = cursorAgentLogin(scope.env, platform);
  if (!input) return [];
  const token = await readToken(input, { platform, env: scope.env, readKeychain, now });
  if (!token || !buildCursorSessionCookie(token)) return [];
  return [await cursorAccount(token, input, fetchApi, now)];
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  lookup: CursorCredentialLookup = {},
): Promise<UsageReport> {
  const now = lookup.now ?? Date.now;
  const token = await readToken(input, lookup);
  if (!token) throw new Error("Cursor CLI login store no longer exists");

  const session = buildCursorSessionCookie(token);
  if (!session) throw new Error("Cursor CLI token is not a valid session JWT");

  if (session.expiresAtMs !== undefined && session.expiresAtMs <= now()) {
    return unavailable({
      kind: "expired",
      expiresAt: new Date(session.expiresAtMs).toISOString(),
      refreshedBy: "cursor-agent",
    });
  }

  const response = await fetchApi(CURSOR_USAGE_SUMMARY_URL, {
    signal: AbortSignal.timeout(15_000),
    headers: {
      Cookie: session.cookieHeader,
      Accept: "application/json",
    },
  });

  if (response.status === 401 || response.status === 403) {
    return unavailable({
      kind: "rejected",
      status: response.status,
      refreshedBy: "cursor-agent",
    });
  }
  if (!response.ok) {
    throw new Error(`Cursor usage summary API returned ${response.status}`);
  }

  const text = await response.text();
  if (text.trim().startsWith("<")) {
    throw new Error("Cursor usage summary API returned HTML");
  }

  const summary = CursorUsageSummarySchema.parse(JSON.parse(text));
  const billingCycleStart = toIsoStringOrNull(summary.billingCycleStart);
  const billingCycleEnd = toIsoStringOrNull(summary.billingCycleEnd);
  const durationSeconds = durationSecondsBetween(billingCycleStart, billingCycleEnd);

  const windows: UsageWindow[] = [];
  const balances: UsageBalance[] = [];
  const details: UsageDetail[] = [];

  const overall = summary.individualUsage?.overall ?? null;
  const plan = summary.individualUsage?.plan ?? null;
  const onDemand = summary.individualUsage?.onDemand ?? null;

  // Prefer individualUsage.overall (enterprise/team personal monthly cap),
  // falling back to individualUsage.plan (individual Pro/Ultra plans).
  const primaryBucket =
    overall && (overall.limit != null || overall.used != null) ? overall : plan;

  const rawMonthlyUsedPct =
    primaryBucket === overall
      ? usedPctOf(overall?.used ?? null, overall?.limit ?? null)
      : (plan?.totalPercentUsed ?? usedPctOf(plan?.used ?? null, plan?.limit ?? null));
  const monthlyUsedPct = roundPct(rawMonthlyUsedPct);

  if (monthlyUsedPct !== null) {
    // Only this single window is marked `summary: true` so the sidebar stays minimal:
    // Cursor icon + `<pct>% mo`.
    windows.push(
      windowFromUsedPct({
        id: "monthly",
        label: "Monthly",
        shortLabel: "mo",
        summary: true,
        utilizationPct: monthlyUsedPct,
        resetsAt: billingCycleEnd,
        durationSeconds,
        tone: toneFromUsedPct(monthlyUsedPct),
      }),
    );
  }

  // Optional non-summary breakdown windows on plans that expose auto/API splits.
  if (plan) {
    for (const [id, label, rawPct] of [
      ["monthly_auto", "Monthly · Auto", plan.autoPercentUsed],
      ["monthly_api", "Monthly · API", plan.apiPercentUsed],
    ] as const) {
      const usedPct = roundPct(rawPct);
      if (usedPct === null) continue;
      windows.push(
        windowFromUsedPct({
          id,
          label,
          shortLabel: id === "monthly_auto" ? "auto" : "api",
          summary: false,
          utilizationPct: usedPct,
          resetsAt: billingCycleEnd,
          durationSeconds,
          tone: toneFromUsedPct(usedPct),
        }),
      );
    }
  }

  if (primaryBucket && (primaryBucket.used != null || primaryBucket.limit != null)) {
    balances.push({
      id: "individual_monthly",
      label: "Monthly spend",
      used: centsToDollars(primaryBucket.used),
      remaining: centsToDollars(primaryBucket.remaining),
      limit: centsToDollars(primaryBucket.limit),
      unit: "usd",
      resetsAt: billingCycleEnd,
      tone: toneFromUsedPct(monthlyUsedPct),
    });
  }

  if (onDemand?.enabled && (onDemand.used != null || onDemand.limit != null)) {
    const onDemandPct = usedPctOf(onDemand.used, onDemand.limit);
    balances.push({
      id: "individual_on_demand",
      label: "On-demand",
      used: centsToDollars(onDemand.used),
      remaining: centsToDollars(onDemand.remaining),
      limit: centsToDollars(onDemand.limit),
      unit: "usd",
      resetsAt: billingCycleEnd,
      tone: toneFromUsedPct(onDemandPct),
    });
  }

  if (summary.isUnlimited && windows.length === 0 && balances.length === 0) {
    details.push({
      id: "plan_limit",
      label: "Quota",
      value: "Unlimited",
    });
  }

  return {
    status: "available",
    planLabel: formatPlanLabel(summary.membershipType),
    windows,
    balances,
    details,
  };
}
