import assert from "node:assert/strict";
import { it } from "node:test";
import { expirationText } from "../shared/presentation.ts";

const now = Date.parse("2026-12-04T08:00:00Z");

it("formats local dates without seconds, milliseconds, or redundant card labels", () => {
  assert.deepEqual(expirationText("2026-12-12T22:24:02.205Z", now, "Asia/Shanghai"), {
    label: "12月13日到期", value: "剩余8天", tone: "default",
  });
  assert.equal(expirationText("2026-12-12T22:24:02.205Z", now, "America/New_York").label, "12月12日到期");
  assert.equal(expirationText("2027-01-01T00:00:00Z", now, "Asia/Shanghai").label, "2027年1月1日到期");
});

it("handles short expiry warnings, expired cards and non-expiring cards", () => {
  const warning = expirationText(new Date(now + 2 * 86_400_000).toISOString(), now);
  assert.equal(warning.value, "剩余2天");
  assert.equal(warning.tone, "warning");
  assert.equal(expirationText(new Date(now + 2 * 3_600_000).toISOString(), now).value, "剩余2小时");
  assert.equal(expirationText(new Date(now + 1000).toISOString(), now).value, "不足1小时");
  assert.equal(expirationText(new Date(now - 1000).toISOString(), now).tone, "danger");
  assert.deepEqual(expirationText(null, now), { label: "无过期时间", value: "", tone: "default" });
});
