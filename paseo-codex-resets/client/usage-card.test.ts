import assert from "node:assert/strict";
import { it } from "node:test";
import { inspectUsageCard } from "./usage-card.ts";

function card(serverId = "host-a") {
  return {
    getAttribute: () => "usage-report-codex-reset-credits:account-1",
    __reactFiber$test: {
      return: {
        memoizedProps: { serverId, entry: { id: "codex-reset-credits:account-1", sourceId: "codex-reset-credits" } },
        alternate: undefined as unknown,
      },
    },
  };
}

it("binds a card to its exact host and account", () => {
  assert.deepEqual(inspectUsageCard(card()), { serverId: "host-a", accountKey: "account-1", sourceId: "codex-reset-credits" });
  assert.equal(inspectUsageCard(card("host-b"))?.serverId, "host-b");
});

it("fails closed without React context or with mismatched report identity", () => {
  assert.equal(inspectUsageCard({ getAttribute: () => "usage-report-codex-reset-credits:account-1" }), null);
  const element = card();
  element.__reactFiber$test.return.memoizedProps.entry.id = "codex-reset-credits:another-account";
  assert.equal(inspectUsageCard(element), null);
});

it("rejects ambiguous host context during React transitions", () => {
  const element = card();
  element.__reactFiber$test.return.alternate = card("host-b").__reactFiber$test.return;
  assert.equal(inspectUsageCard(element), null);
});

it("bounds cyclic fiber traversal and rejects invalid account keys", () => {
  const element = card();
  Object.assign(element.__reactFiber$test, { return: element.__reactFiber$test });
  assert.equal(inspectUsageCard(element), null);
  const invalid = card();
  invalid.getAttribute = () => "usage-report-codex-reset-credits:bad/key";
  invalid.__reactFiber$test.return.memoizedProps.entry.id = "codex-reset-credits:bad/key";
  assert.equal(inspectUsageCard(invalid), null);
});
