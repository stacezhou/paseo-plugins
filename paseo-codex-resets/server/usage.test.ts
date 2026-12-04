import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { consumeResetRpc } from "../shared/contracts.ts";
import { createResetService } from "./resets.ts";
import {
  credentialInputs,
  discover,
  fetchUsage,
  readAuth,
  RESET_CREDITS_URL,
  type CredentialLookup,
} from "./usage.ts";

const NOW = Date.parse("2026-12-04T12:00:00Z");
const PATH = "/test-home/.codex/auth.json";
const UUID = "9dcb9964-426b-4a76-b609-8df77b16f29d";
const OTHER_UUID = "78aef282-60f8-4249-b510-dfc5cbac1451";

function jwt(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

function authFile(account = "account-one", extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ tokens: {
    access_token: jwt({ exp: 4_102_444_800, email: "test@example.com", ...extra }),
    account_id: account,
  } });
}

function lookup(files: Record<string, string> = { [PATH]: authFile() }): CredentialLookup {
  return {
    env: {},
    home: "/test-home",
    now: () => NOW,
    readFile: async (path) => {
      if (!(path in files)) throw new Error("ENOENT");
      return files[path]!;
    },
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function card(id: string, expiresAt: string | null = "2026-12-20T12:00:00Z", overrides: Record<string, unknown> = {}) {
  return {
    id,
    reset_type: "codex_rate_limits",
    status: "available",
    expires_at: expiresAt,
    title: "Full reset",
    ...overrides,
  };
}

function payload(credits: ReturnType<typeof card>[] = [card("card-one")], availableCount = credits.length) {
  return { available_count: availableCount, credits };
}

describe("credential discovery", () => {
  it("discovers custom and default homes, deduplicates the same account and never exposes tokens", async () => {
    const credentials = lookup({
      [PATH]: authFile(),
      "/profile/auth.json": authFile(),
    });
    credentials.env = { CODEX_HOME: "/profile", OPENAI_API_KEY: "unrelated-api-key" };
    const inputs = credentialInputs({ kind: "global" }, credentials);
    assert.deepEqual(inputs, [{ path: "/profile/auth.json" }, { path: PATH }]);
    const accounts = await discover({ kind: "global" }, credentials);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.label, undefined);
    assert.match(accounts[0]!.key, /^account-[a-zA-Z0-9._-]+$/);
    assert.ok(!JSON.stringify(accounts).includes("signature"));
    assert.ok(!accounts[0]!.key.includes("account-one"));
  });

  it("uses only the effective Codex session profile and ignores other providers", async () => {
    assert.deepEqual(credentialInputs({
      kind: "session", provider: "codex", env: { CODEX_HOME: "/session", HOME: "/session-home" },
    }, lookup()), [{ path: "/session/auth.json" }]);
    assert.deepEqual(credentialInputs({
      kind: "session", provider: "cursor", env: {},
    }, lookup()), []);
  });

  it("honors launch environment and suppresses incompatible auth and wrappers", () => {
    const scope = { kind: "global" as const, launch: { command: "/usr/bin/codex", args: [], env: { CODEX_HOME: "/launch" } } };
    assert.deepEqual(credentialInputs(scope, lookup()), [{ path: "/launch/auth.json" }, { path: PATH }]);
    const overrides: Record<string, string>[] = [{ CODEX_API_KEY: "key" }, { CODEX_ACCESS_TOKEN: "token" }, { OPENAI_BASE_URL: "https://example.test" }];
    for (const env of overrides) {
      assert.deepEqual(credentialInputs({ kind: "session", provider: "codex", env }, lookup()), []);
    }
    assert.deepEqual(credentialInputs({ ...scope, launch: { ...scope.launch, command: "wrapper" } }, lookup()), []);
    assert.deepEqual(credentialInputs({ ...scope, launch: { ...scope.launch, args: ["--profile", "custom"] } }, lookup()), []);
  });

  it("ignores missing files, malformed JSON and API-key-only auth files", async () => {
    for (const value of ["not-json", JSON.stringify({ OPENAI_API_KEY: "key" }), JSON.stringify({ tokens: { access_token: "" } })]) {
      assert.deepEqual(await discover({ kind: "global" }, lookup({ [PATH]: value })), []);
    }
    assert.deepEqual(await discover({ kind: "global" }, lookup({})), []);
  });

  it("derives account headers and label from JWT claims when explicit fields are absent", async () => {
    const file = JSON.stringify({ tokens: {
      access_token: jwt({ "https://api.openai.com/auth": { chatgpt_account_id: "claim-account" } }),
      id_token: jwt({ email: "id@example.com" }),
    } });
    const auth = await readAuth({ path: PATH }, lookup({ [PATH]: file }));
    assert.equal(auth?.accountId, "claim-account");
    assert.equal(auth?.label, "id@example.com");
  });
});

describe("usage report", () => {
  it("shows only sorted expiration rows, keeps partial-data notices, and uses the fixed endpoint", async () => {
    const report = await fetchUsage({ path: PATH }, async (url, init) => {
      assert.equal(url, RESET_CREDITS_URL);
      assert.equal(init?.method, undefined);
      assert.equal(init?.redirect, "error");
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("ChatGPT-Account-Id"), "account-one");
      assert.match(headers.get("Authorization")!, /^Bearer header\./);
      return json(payload([
        card("forever", null),
        card("late", "2026-12-20T12:00:00Z"),
        card("used", "2026-12-05T12:00:00Z", { status: "redeemed" }),
        card("soon", "2026-12-05T12:00:00.205Z"),
      ], 8));
    }, lookup());
    assert.equal(report.status, "available");
    if (report.status !== "available") return;
    assert.deepEqual(report.windows, []);
    assert.deepEqual(report.balances, []);
    assert.equal(report.details?.[0]?.value, "剩余1天");
    assert.equal(report.details?.[0]?.tone, "warning");
    assert.equal(report.details?.[0]?.id, "reset_0_2026-12-05T12:00:00.205Z");
    assert.deepEqual(report.details?.map((detail) => detail.value), [
      "剩余1天", "剩余16天", "", "部分到期信息暂不可用",
    ]);
    assert.equal(report.details?.[2]?.label, "无过期时间");
    assert.ok(!JSON.stringify(report.details).includes("Full reset"));
    assert.ok(!report.details?.some((detail) => ["available_count", "next_expiration"].includes(detail.id)));
  });

  it("distinguishes zero cards from unknown card details", async () => {
    const empty = await fetchUsage({ path: PATH }, async () => json(payload([], 0)), lookup());
    assert.equal(empty.status, "available");
    if (empty.status === "available") assert.deepEqual(empty.details, [{
      id: "empty", label: "暂无可用重置卡", value: "",
    }]);
    const unknown = await fetchUsage({ path: PATH }, async () => json({ available_count: 3 }), lookup());
    assert.equal(unknown.status, "available");
    if (unknown.status === "available") {
      assert.equal(unknown.details?.length, 1);
      assert.equal(unknown.details?.[0]?.value, "到期信息暂不可用");
    }
  });

  it("marks expired cards without inventing an adjusted available count", async () => {
    const report = await fetchUsage({ path: PATH }, async () => json(payload([card("expired", "2026-12-03T00:00:00Z")])), lookup());
    assert.equal(report.status, "available");
    if (report.status === "available") {
      assert.equal(report.details?.[0]?.value, "已过期");
      assert.equal(report.details?.[0]?.tone, "danger");
    }
  });

  it("reports expired and rejected authentication separately", async () => {
    const expired = await fetchUsage({ path: PATH }, async () => {
      assert.fail("Expired auth must not make a request");
    }, lookup({ [PATH]: authFile("account-one", { exp: 1 }) }));
    assert.equal(expired.status, "unavailable");
    if (expired.status === "unavailable") assert.equal(expired.problem.kind, "expired");
    for (const status of [401, 403]) {
      const rejected = await fetchUsage({ path: PATH }, async () => json({}, status), lookup());
      assert.equal(rejected.status, "unavailable");
      if (rejected.status === "unavailable") assert.deepEqual(rejected.problem, { kind: "rejected", status, refreshedBy: "codex" });
    }
  });

  it("rejects invalid responses and HTTP/network failures without leaking response bodies or tokens", async () => {
    for (const body of [
      {}, { available_count: -1, credits: [] }, { available_count: "2", credits: [] },
      payload([card("invalid", "not-a-date")]),
    ]) await assert.rejects(fetchUsage({ path: PATH }, async () => json(body), lookup()), /unexpected response/);
    await assert.rejects(fetchUsage({ path: PATH }, async () => new Response("<html>secret</html>"), lookup()), /invalid JSON/);
    await assert.rejects(fetchUsage({ path: PATH }, async () => new Response("secret", { status: 429 }), lookup()), /returned 429/);
    await assert.rejects(fetchUsage({ path: PATH }, async () => { throw new Error("secret bearer token"); }, lookup()), (error: Error) => {
      assert.ok(!error.message.includes("secret"));
      return /request failed/.test(error.message);
    });
  });
});

describe("reset RPC service (all redemption requests are mocked)", () => {
  it("lists safe account data and disables expired, unsupported-plan and unknown-type cards", async () => {
    const service = createResetService(lookup(), async () => json(payload([
      card("expired", "2026-12-01T00:00:00Z"),
      card("unsupported", null, { is_supported_by_plan: false }),
      card("unknown", null, { reset_type: "future_type" }),
      card("okay"),
    ])));
    const { accounts } = await service.list();
    assert.equal(accounts[0]?.availableCount, 4);
    assert.equal(accounts[0]?.cards.filter((entry) => entry.canRedeem).length, 1);
    assert.ok(!JSON.stringify(accounts).includes(PATH));
    assert.ok(!JSON.stringify(accounts).includes("signature"));
  });

  it("keeps one failing account as an explicit error while returning other accounts", async () => {
    const credentials = lookup({ [PATH]: authFile(), "/profile/auth.json": authFile("another-account") });
    credentials.env = { CODEX_HOME: "/profile" };
    const service = createResetService(credentials, async (_url, init) => {
      return new Headers(init?.headers).get("ChatGPT-Account-Id") === "account-one"
        ? json(payload()) : json({}, 401);
    });
    const { accounts } = await service.list();
    assert.equal(accounts.length, 2);
    assert.equal(accounts.filter((account) => account.availableCount === 1).length, 1);
    assert.equal(accounts.filter((account) => account.availableCount === null && account.error).length, 1);
  });

  it("consumes only an explicitly selected card with the same idempotency key and caches the result", async () => {
    let posts = 0;
    const service = createResetService(lookup(), async (url, init) => {
      if (init?.method !== "POST") return json(payload());
      posts++;
      assert.equal(url, `${RESET_CREDITS_URL}/consume`);
      assert.equal(init.redirect, "error");
      assert.equal(new Headers(init.headers).get("Content-Type"), "application/json");
      assert.deepEqual(JSON.parse(String(init.body)), { redeem_request_id: UUID, credit_id: "card-one" });
      return json({ code: "reset", windows_reset: 2 });
    });
    const key = (await service.list()).accounts[0]!.key;
    const input = { accountKey: key, creditId: "card-one", idempotencyKey: UUID };
    assert.deepEqual(await service.consume(input), { code: "reset", windowsReset: 2 });
    assert.deepEqual(await service.consume(input), { code: "reset", windowsReset: 2 });
    assert.equal(posts, 1);
    await assert.rejects(service.consume({ ...input, creditId: "different" }), /already used/);
    assert.equal(posts, 1);
  });

  it("rejects invalid RPC request IDs and arbitrary credential paths", () => {
    assert.equal(consumeResetRpc.input.safeParse({ accountKey: "a", creditId: "c", idempotencyKey: "no" }).success, false);
    assert.equal(consumeResetRpc.input.safeParse({ accountKey: "a", creditId: "c", idempotencyKey: UUID, path: PATH }).success, false);
  });

  it("does not POST when a card has disappeared, expired or become unsupported", async () => {
    for (const response of [
      payload([], 0), payload([card("card-one", "2026-12-01T00:00:00Z")]),
      payload([card("card-one", null, { is_supported_by_plan: false })]),
      { available_count: 1, credits: null },
    ]) {
      const service = createResetService(lookup(), async (_url, init) => {
        assert.notEqual(init?.method, "POST");
        return json(response);
      });
      const key = (await service.list()).accounts[0]!.key;
      await assert.rejects(service.consume({ accountKey: key, creditId: "card-one", idempotencyKey: UUID }), /available|expired|supported/);
    }
  });

  it("does not POST for an unknown account or after the auth file switches accounts", async () => {
    const files = { [PATH]: authFile() };
    const service = createResetService(lookup(files), async (_url, init) => {
      assert.notEqual(init?.method, "POST");
      return json(payload());
    });
    const key = (await service.list()).accounts[0]!.key;
    await assert.rejects(service.consume({ accountKey: "unknown", creditId: "card-one", idempotencyKey: UUID }), /no longer signed in/);
    files[PATH] = authFile("different-account");
    await assert.rejects(service.consume({ accountKey: key, creditId: "card-one", idempotencyKey: UUID }), /no longer signed in/);
  });

  it("shows read-only cards when credentials have no stable account identity", async () => {
    const credentials = lookup({ [PATH]: JSON.stringify({ tokens: { access_token: jwt({}) } }) });
    const service = createResetService(credentials, async (_url, init) => {
      assert.notEqual(init?.method, "POST");
      return json(payload());
    });
    const account = (await service.list()).accounts[0]!;
    assert.equal(account.availableCount, 1);
    assert.equal(account.cards[0]?.canRedeem, false);
    await assert.rejects(service.consume({ accountKey: account.key, creditId: "card-one", idempotencyKey: UUID }), /Unable to identify/);
  });

  it("remembers custom session profiles without accepting paths from RPC", async () => {
    const credentials = lookup({ "/session/auth.json": authFile() });
    const service = createResetService(credentials, async () => json(payload()));
    await service.discover({ kind: "session", provider: "codex", env: { CODEX_HOME: "/session" } });
    assert.equal((await service.list()).accounts.length, 1);
  });

  it("serializes different redemption requests per account and shares duplicate in-flight requests", async () => {
    let finish!: (response: Response) => void;
    let started!: () => void;
    const postStarted = new Promise<void>((resolve) => { started = resolve; });
    let posts = 0;
    const service = createResetService(lookup(), async (_url, init) => {
      if (init?.method !== "POST") return json(payload());
      posts++;
      started();
      return new Promise<Response>((resolve) => { finish = resolve; });
    });
    const key = (await service.list()).accounts[0]!.key;
    const input = { accountKey: key, creditId: "card-one", idempotencyKey: UUID };
    const first = service.consume(input);
    await postStarted;
    const duplicate = service.consume(input);
    await assert.rejects(service.consume({ ...input, idempotencyKey: OTHER_UUID }), /already being used/);
    finish(json({ code: "reset", windows_reset: 1 }));
    assert.deepEqual(await first, await duplicate);
    assert.equal(posts, 1);
  });

  it("retries ambiguous POST failures only with the original explicit card and request ID", async () => {
    let posts = 0;
    const bodies: unknown[] = [];
    const service = createResetService(lookup(), async (_url, init) => {
      if (init?.method !== "POST") return json(payload());
      bodies.push(JSON.parse(String(init.body)));
      if (++posts === 1) throw new Error("connection ended after submission");
      return json({ code: "already_redeemed" });
    });
    const key = (await service.list()).accounts[0]!.key;
    const input = { accountKey: key, creditId: "card-one", idempotencyKey: UUID };
    await assert.rejects(service.consume(input), /request failed/);
    assert.deepEqual(await service.consume(input), { code: "already_redeemed", windowsReset: 0 });
    assert.deepEqual(bodies, [
      { redeem_request_id: UUID, credit_id: "card-one" },
      { redeem_request_id: UUID, credit_id: "card-one" },
    ]);
  });

  it("preserves non-success backend outcomes and rejects unknown responses", async () => {
    for (const code of ["nothing_to_reset", "no_credit", "already_redeemed"] as const) {
      const service = createResetService(lookup(), async (_url, init) => init?.method === "POST" ? json({ code }) : json(payload()));
      const key = (await service.list()).accounts[0]!.key;
      assert.deepEqual(await service.consume({ accountKey: key, creditId: "card-one", idempotencyKey: UUID }), { code, windowsReset: 0 });
    }
    const service = createResetService(lookup(), async (_url, init) => init?.method === "POST" ? json({ code: "future" }) : json(payload()));
    const key = (await service.list()).accounts[0]!.key;
    await assert.rejects(service.consume({ accountKey: key, creditId: "card-one", idempotencyKey: UUID }), /unexpected redemption response/);
  });
});
