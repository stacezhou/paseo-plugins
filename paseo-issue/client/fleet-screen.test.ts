import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FleetScreen } from "./fleet-screen.ts";

describe("single fleet screen", () => {
  it("registers one screen across hosts, routes remote goal links and transfers ownership on unload", () => {
    const screen = new FleetScreen();
    const mounted = new Set<string>();
    const opens: unknown[] = [];
    const register = (host: string) => screen.register(() => {
      mounted.add(host);
      assert.equal(mounted.size, 1, "Paseo must see exactly one screen installation");
      return () => { mounted.delete(host); };
    }, (input) => { opens.push({ host, input }); });
    const removeA = register("A");
    const removeB = register("B");
    const removeC = register("C");
    const input = { screenId: "goals", params: { goalId: "same-id", goalHostId: "B" } };
    assert.deepEqual([...mounted], ["A"]);
    screen.open(input);
    assert.deepEqual(opens, [{ host: "A", input }]);
    removeC(); // Removing a standby installation must not affect the active page.
    removeA();
    assert.deepEqual([...mounted], ["B"]);
    screen.open(input);
    assert.deepEqual(opens.at(-1), { host: "B", input });
    removeA(); // Cleanup is idempotent.
    removeB();
    assert.equal(mounted.size, 0);
    assert.throws(() => screen.open(input), /尚未就绪/);
    const removeNew = register("Reconnected");
    assert.deepEqual([...mounted], ["Reconnected"]);
    removeNew();
  });
});
