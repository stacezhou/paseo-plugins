import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";

// Paseo supplies SDK imports at runtime. Evaluate the entrypoint with a host
// shim so reloads share globalThis but receive fresh module closures.
const source = readFileSync(new URL("../index.client.ts", import.meta.url), "utf8");
const entrypoint = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;

function makeHost() {
  const listeners = new Set<unknown>();
  const registered: unknown[] = [];
  const host = createContext({
    document: {
      addEventListener(type: string, listener: unknown, capture: boolean) {
        assert.equal(type, "keydown");
        assert.equal(capture, true);
        listeners.add(listener);
        registered.push(listener);
      },
      removeEventListener(type: string, listener: unknown, capture: boolean) {
        assert.equal(type, "keydown");
        assert.equal(capture, true);
        listeners.delete(listener);
      },
    },
    require() { return { registerPromptTemplates: () => () => {} }; },
  });
  return {
    listeners,
    registered,
    load: () => runInContext(
      `(function() { const exports = {}; ${entrypoint}\nreturn exports.default; })()`,
      host,
    ) as (client: unknown) => () => void,
  };
}

describe("keyboard listener registration", () => {
  it("shares one listener across installations and removes it after the last cleanup", () => {
    const host = makeHost();
    const contribute = host.load();
    const cleanupFirst = contribute({});
    const cleanupSecond = contribute({});
    assert.equal(host.listeners.size, 1);
    assert.equal(host.registered.length, 1);
    cleanupFirst();
    assert.equal(host.listeners.size, 1);
    cleanupSecond();
    assert.equal(host.listeners.size, 0);
  });

  it("uses the reloaded module's handler instead of keeping the old implementation", () => {
    const host = makeHost();
    host.load()({})();
    const cleanup = host.load()({});
    assert.equal(host.listeners.size, 1);
    assert.equal(host.registered.length, 2);
    assert.notEqual(host.registered[1], host.registered[0]);
    cleanup();
    assert.equal(host.listeners.size, 0);
  });
});
