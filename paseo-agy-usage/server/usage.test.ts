import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  discover,
  discoverSession,
  fetchUsage,
  parseAgyCredentialPayload,
} from "./usage.ts";

function makeKeyringPayload(data: Record<string, unknown>): string {
  return `go-keyring-base64:${Buffer.from(JSON.stringify(data), "utf8").toString("base64")}`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("parseAgyCredentialPayload", () => {
  it("decodes go-keyring-base64 JSON from macOS Keychain", () => {
    const raw = makeKeyringPayload({
      token: {
        access_token: "ya29.test-token",
        refresh_token: "1//test-refresh",
        expiry: "2026-01-01T12:00:00Z",
      },
      auth_method: "consumer",
      id_token_email: "dev@example.com",
    });

    const creds = parseAgyCredentialPayload(raw);
    assert.ok(creds);
    assert.equal(creds.accessToken, "ya29.test-token");
    assert.equal(creds.refreshToken, "1//test-refresh");
    assert.equal(creds.email, "dev@example.com");
    assert.equal(creds.expiresAtMs, Date.parse("2026-01-01T12:00:00Z"));
  });

  it("decodes hex-encoded go-keyring-base64 payload", () => {
    const plain = makeKeyringPayload({
      token: { access_token: "ya29.hex-token" },
      id_token_email: "hex@example.com",
    });
    const hex = Buffer.from(plain, "utf8").toString("hex");
    const creds = parseAgyCredentialPayload(hex);
    assert.ok(creds);
    assert.equal(creds.accessToken, "ya29.hex-token");
    assert.equal(creds.email, "hex@example.com");
  });

  it("accepts plain bearer token strings", () => {
    const creds = parseAgyCredentialPayload("ya29.plain-token");
    assert.deepEqual(creds, { accessToken: "ya29.plain-token" });
  });
});

describe("fetchUsage", () => {
  it("builds 5h and wk summary windows plus model family detail bars", async () => {
    const raw = makeKeyringPayload({
      token: {
        access_token: "ya29.live",
        expiry: "2026-12-02T00:00:00Z",
      },
      id_token_email: "user@example.com",
    });

    const fakeFetch: typeof fetch = async (url, init) => {
      const target = String(url);
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer ya29.live");

      if (target.endsWith(":loadCodeAssist")) {
        return jsonResponse({
          cloudaicompanionProject: "aicode-consumers",
          currentTier: { id: "free-tier", name: "Antigravity" },
          paidTier: { id: "g1-pro-tier", name: "Google AI Pro" },
        });
      }
      if (target.endsWith(":retrieveUserQuotaSummary")) {
        return jsonResponse({
          groups: [
            {
              displayName: "Claude and GPT models",
              buckets: [
                {
                  bucketId: "3p-weekly",
                  displayName: "Weekly Limit Remaining",
                  window: "weekly",
                  remainingFraction: 0.85,
                  resetTime: "2026-12-08T00:00:00Z",
                },
                {
                  bucketId: "3p-5h",
                  displayName: "Five Hour Limit Remaining",
                  window: "5h",
                  remainingFraction: 0.72,
                },
              ],
            },
          ],
        });
      }
      if (target.endsWith(":retrieveUserQuota")) {
        return jsonResponse({
          buckets: [
            {
              modelId: "claude-opus-5-5-high",
              remainingFraction: 0.72,
              resetTime: "2026-12-01T19:18:00Z",
            },
            {
              modelId: "gemini-3-flash",
              remainingFraction: 0.91,
              resetTime: "2026-12-01T18:35:00Z",
            },
            {
              modelId: "tab_flash_lite_preview",
              remainingFraction: 0.1,
            },
          ],
        });
      }
      throw new Error(`Unexpected URL: ${target}`);
    };

    const report = await fetchUsage(
      { store: "keychain", locator: "gemini:antigravity" },
      fakeFetch,
      {
        platform: "darwin",
        readKeychain: async () => raw,
        now: () => Date.parse("2026-12-01T14:00:00Z"),
      },
    );

    assert.equal(report.status, "available");
    if (report.status !== "available") return;
    assert.equal(report.planLabel, "Google AI Pro");

    const summaryWindows = report.windows.filter((w) => w.summary);
    assert.equal(summaryWindows.length, 2);
    assert.deepEqual(summaryWindows[0], {
      id: "five_hour",
      label: "Session",
      shortLabel: "5h",
      summary: true,
      usedPct: 28,
      remainingPct: 72,
      resetsAt: "2026-12-01T19:18:00.000Z",
      durationSeconds: 18000,
      tone: "ok",
    });
    assert.deepEqual(summaryWindows[1], {
      id: "weekly",
      label: "Weekly",
      shortLabel: "wk",
      summary: true,
      usedPct: 15,
      remainingPct: 85,
      resetsAt: "2026-12-08T00:00:00.000Z",
      durationSeconds: 604800,
      tone: "ok",
    });

    const gemini = report.windows.find((w) => w.id === "gemini_five_hour");
    assert.ok(gemini);
    assert.equal(gemini.summary, undefined);
    assert.equal(gemini.usedPct, 9);
    assert.equal(gemini.resetsAt, "2026-12-01T18:35:00.000Z");

    const claude = report.windows.find((w) => w.id === "claude_gpt_five_hour");
    assert.ok(claude);
    assert.equal(claude.summary, undefined);
    assert.equal(claude.usedPct, 28);
    assert.equal(claude.resetsAt, "2026-12-01T19:18:00.000Z");
  });

  it("attempts CLI refresh when token is expired, and reports expired if refresh fails", async () => {
    const expiredRaw = makeKeyringPayload({
      token: {
        access_token: "ya29.expired",
        expiry: "2026-12-01T10:00:00Z",
      },
      id_token_email: "expired@example.com",
    });

    let refreshCalled = false;
    const report = await fetchUsage(
      { store: "keychain", locator: "gemini:antigravity-expired-test" },
      async () => {
        throw new Error("should not call API with expired token");
      },
      {
        platform: "darwin",
        readKeychain: async () => expiredRaw,
        refreshCliToken: async () => {
          refreshCalled = true;
          return false;
        },
        now: () => Date.parse("2026-12-01T14:00:00Z"),
      },
    );

    assert.equal(refreshCalled, true);
    assert.equal(report.status, "unavailable");
    if (report.status === "unavailable") {
      assert.equal(report.problem.kind, "expired");
      assert.equal(report.problem.refreshedBy, "agy");
    }
  });

  it("reports rejected on 401/403 from Cloud Code API", async () => {
    const report = await fetchUsage(
      { store: "env", locator: "ANTIGRAVITY_ACCESS_TOKEN" },
      async () => new Response("Unauthorized", { status: 401 }),
      {
        env: { ANTIGRAVITY_ACCESS_TOKEN: "ya29.bad" },
        now: () => Date.parse("2026-12-01T14:00:00Z"),
      },
    );

    assert.equal(report.status, "unavailable");
    if (report.status === "unavailable") {
      assert.equal(report.problem.kind, "rejected");
      assert.equal(report.problem.status, 401);
    }
  });
});

describe("discover and discoverSession", () => {
  it("discovers keychain credentials with email label", async () => {
    const raw = makeKeyringPayload({
      token: { access_token: "ya29.disc" },
      id_token_email: "agy@example.com",
    });

    const accounts = await discover({
      platform: "darwin",
      home: "/nonexistent-home-for-test",
      env: {},
      readKeychain: async (service, account) => {
        assert.equal(service, "gemini");
        assert.equal(account, "antigravity");
        return raw;
      },
    });

    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.label, "agy@example.com");
    assert.deepEqual(accounts[0]?.input, {
      store: "keychain",
      locator: "gemini:antigravity",
    });
  });

  it("scopes session discovery to antigravity provider only", async () => {
    const raw = makeKeyringPayload({
      token: { access_token: "ya29.sess" },
      id_token_email: "sess@example.com",
    });

    const other = await discoverSession(
      { kind: "session", provider: "cursor", env: { HOME: "/nonexistent-home-for-test" } },
      "darwin",
      async () => raw,
    );
    assert.equal(other.length, 0);

    const matched = await discoverSession(
      { kind: "session", provider: "antigravity", env: { HOME: "/nonexistent-home-for-test" } },
      "darwin",
      async () => raw,
    );
    assert.equal(matched.length, 1);
    assert.equal(matched[0]?.label, "sess@example.com");
  });
});
