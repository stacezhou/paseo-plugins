import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildCursorSessionCookie,
  discover,
  discoverSession,
  fetchUsage,
} from "./usage.ts";

function makeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${header}.${body}.signature`;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("buildCursorSessionCookie", () => {
  it("constructs WorkosCursorSessionToken from auth0|user_xxx JWT", () => {
    const token = makeJwt({ sub: "auth0|user_01TEST", exp: 1_900_000_000 });
    const session = buildCursorSessionCookie(token);
    assert.ok(session);
    assert.equal(
      session.cookieHeader,
      `WorkosCursorSessionToken=user_01TEST%3A%3A${encodeURIComponent(token)}`,
    );
    assert.equal(session.sub, "auth0|user_01TEST");
    assert.equal(session.expiresAtMs, 1_900_000_000_000);
  });

  it("handles prebuilt plain or URL-encoded session cookies", () => {
    const token = makeJwt({ sub: "auth0|user_02TEST" });
    const plain = buildCursorSessionCookie(`user_02TEST::${token}`);
    assert.ok(plain);
    assert.equal(
      plain.cookieHeader,
      `WorkosCursorSessionToken=user_02TEST%3A%3A${encodeURIComponent(token)}`,
    );

    const encoded = buildCursorSessionCookie(`user_02TEST%3A%3A${token}`);
    assert.ok(encoded);
    assert.equal(encoded.cookieHeader, `WorkosCursorSessionToken=user_02TEST%3A%3A${token}`);
  });

  it("rejects non-JWT tokens", () => {
    assert.equal(buildCursorSessionCookie("not-a-jwt"), null);
  });
});

describe("fetchUsage", () => {
  it("maps enterprise individualUsage.overall to a single monthly summary window", async () => {
    const token = makeJwt({ sub: "auth0|user_01ENT", exp: 2_000_000_000 });
    let capturedCookie = "";
    const fakeFetch: typeof fetch = async (url, init) => {
      assert.equal(String(url), "https://cursor.com/api/usage-summary");
      capturedCookie = new Headers(init?.headers).get("cookie") ?? "";
      return jsonResponse({
        billingCycleStart: "2026-01-01T00:00:00.000Z",
        billingCycleEnd: "2026-02-01T00:00:00.000Z",
        membershipType: "enterprise",
        limitType: "team",
        isUnlimited: false,
        individualUsage: {
          overall: {
            enabled: true,
            used: 1500,
            limit: 100000,
            remaining: 98500,
          },
        },
        teamUsage: {
          onDemand: {
            enabled: true,
            used: 50000,
            limit: 500000,
            remaining: 450000,
          },
        },
      });
    };

    const report = await fetchUsage(
      { store: "keychain", locator: "cursor-access-token" },
      fakeFetch,
      {
        platform: "darwin",
        readKeychain: async () => token,
        now: () => Date.parse("2026-01-02T00:00:00.000Z"),
      },
    );

    assert.equal(
      capturedCookie,
      `WorkosCursorSessionToken=user_01ENT%3A%3A${encodeURIComponent(token)}`,
    );
    assert.equal(report.status, "available");
    if (report.status !== "available") return;
    assert.equal(report.planLabel, "Enterprise");
    assert.equal(report.windows.length, 1);
    assert.deepEqual(report.windows[0], {
      id: "monthly",
      label: "Monthly",
      shortLabel: "mo",
      summary: true,
      usedPct: 2,
      remainingPct: 98,
      resetsAt: "2026-02-01T00:00:00.000Z",
      durationSeconds: 2678400,
      tone: "ok",
    });
    assert.deepEqual(report.balances, [
      {
        id: "individual_monthly",
        label: "Monthly spend",
        used: 15,
        remaining: 985,
        limit: 1000,
        unit: "usd",
        resetsAt: "2026-02-01T00:00:00.000Z",
        tone: "ok",
      },
    ]);
  });

  it("keeps only the monthly window as summary on individual Pro plans", async () => {
    const token = makeJwt({ sub: "auth0|user_01PRO", exp: 2_000_000_000 });
    const fakeFetch: typeof fetch = async () =>
      jsonResponse({
        billingCycleStart: "2026-12-01T00:00:00.000Z",
        billingCycleEnd: "2027-01-01T00:00:00.000Z",
        membershipType: "pro_plus",
        individualUsage: {
          plan: {
            enabled: true,
            used: 1200,
            limit: 2000,
            remaining: 800,
            totalPercentUsed: 60,
            autoPercentUsed: 10,
            apiPercentUsed: 50,
          },
          onDemand: {
            enabled: true,
            used: 500,
            limit: 5000,
            remaining: 4500,
          },
        },
      });

    const report = await fetchUsage(
      { store: "env", locator: "CURSOR_ACCESS_TOKEN" },
      fakeFetch,
      {
        env: { CURSOR_ACCESS_TOKEN: token },
        now: () => Date.parse("2026-12-02T00:00:00.000Z"),
      },
    );

    assert.equal(report.status, "available");
    if (report.status !== "available") return;
    assert.equal(report.planLabel, "Pro Plus");
    const summaryWindows = report.windows.filter((w) => w.summary);
    assert.equal(summaryWindows.length, 1);
    assert.equal(summaryWindows[0]?.id, "monthly");
    assert.equal(summaryWindows[0]?.shortLabel, "mo");
    assert.equal(summaryWindows[0]?.usedPct, 60);
    assert.equal(report.balances?.length, 2);
  });

  it("returns unavailable when token is expired or rejected", async () => {
    const expiredToken = makeJwt({ sub: "auth0|user_EXP", exp: 1_000 });
    const expiredReport = await fetchUsage(
      { store: "env", locator: "CURSOR_ACCESS_TOKEN" },
      async () => {
        throw new Error("should not fetch expired token");
      },
      {
        env: { CURSOR_ACCESS_TOKEN: expiredToken },
        now: () => 2_000_000,
      },
    );
    assert.equal(expiredReport.status, "unavailable");
    if (expiredReport.status === "unavailable") {
      assert.equal(expiredReport.problem.kind, "expired");
    }

    const validToken = makeJwt({ sub: "auth0|user_REJ", exp: 2_000_000_000 });
    const rejectedReport = await fetchUsage(
      { store: "env", locator: "CURSOR_ACCESS_TOKEN" },
      async () => new Response("Unauthorized", { status: 401 }),
      {
        env: { CURSOR_ACCESS_TOKEN: validToken },
        now: () => Date.parse("2026-12-02T00:00:00.000Z"),
      },
    );
    assert.equal(rejectedReport.status, "unavailable");
    if (rejectedReport.status === "unavailable") {
      assert.equal(rejectedReport.problem.kind, "rejected");
    }
  });
});

describe("discover and discoverSession", () => {
  it("discovers keychain credentials and resolves account email", async () => {
    const token = makeJwt({ sub: "auth0|user_DISC", exp: 2_000_000_000 });
    const accounts = await discover(
      {
        platform: "darwin",
        env: {},
        home: "/nonexistent-home-for-test",
        readKeychain: async () => token,
        now: () => Date.parse("2026-12-02T00:00:00.000Z"),
      },
      async (url) => {
        assert.equal(String(url), "https://cursor.com/api/auth/me");
        return jsonResponse({ email: "dev@example.com" });
      },
    );

    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.label, "dev@example.com");
    assert.deepEqual(accounts[0]?.input, {
      store: "keychain",
      locator: "cursor-access-token",
    });
  });

  it("discovers cursor session scope and ignores non-cursor providers", async () => {
    const token = makeJwt({ sub: "auth0|user_SESS", exp: 2_000_000_000 });
    const empty = await discoverSession(
      { kind: "session", provider: "codex", env: {} },
      "darwin",
      async () => token,
    );
    assert.equal(empty.length, 0);

    const accounts = await discoverSession(
      { kind: "session", provider: "cursor", env: {} },
      "darwin",
      async () => token,
      async () => jsonResponse({ email: "session@example.com" }),
      () => Date.parse("2026-12-02T00:00:00.000Z"),
    );
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0]?.label, "session@example.com");
  });
});
