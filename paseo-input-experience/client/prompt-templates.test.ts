import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import type { PluginClientContext, PluginComposerPillContribution } from "@getpaseo/plugin/client";
import { applyPromptTemplate, createPromptTemplateController } from "./prompt-templates.ts";
import { InputExperienceSettingsSchema } from "./settings.ts";

const agent = { id: "agent-a", hostId: "host-a", workspaceId: "workspace-a", status: "running" };
const template = { id: "continue", name: "继续", prompt: "继续执行\n完成校验" };
const values = { templateAction: "fill" as const, templates: [template] };
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
afterEach(() => {
  if (originalDocument) Object.defineProperty(globalThis, "document", originalDocument);
  else Reflect.deleteProperty(globalThis, "document");
});

function setComposerState(overrides = {}, serverId = agent.hostId) {
  const input = {
    value: "草稿",
    __reactFiber$test: {
      memoizedProps: {
        sendShortcut: "enter", defaultSendBehavior: "queue", isAgentRunning: true,
        voiceAgentId: agent.id, voiceServerId: serverId,
        attachments: [{ id: "draft-attachment" }], ...overrides,
      },
    },
  };
  Object.defineProperty(globalThis, "document", {
    configurable: true, value: { querySelectorAll: () => [input] },
  });
  return input;
}

function makeClient() {
  const sent: unknown[][] = [];
  const inserted: string[] = [];
  const selected: unknown[] = [];
  const pills = new Map<string, PluginComposerPillContribution>();
  let focused = 0;
  let failSend = false;
  let waitForSend: Promise<void> | undefined;
  let available = true;
  const composer = {
    context: "agent", prompt: "草稿", attachments: [{ id: "draft-attachment" }],
    insertText(text: string) { inserted.push(text); },
    focus: async () => { focused++; },
  };
  const client = {
    composers(selector: unknown) { selected.push(selector); return available ? [composer] : []; },
    paseo: { agents: { ref(id: string) {
      assert.equal(id, agent.id);
      return { async send(...args: unknown[]) {
        sent.push(args);
        if (failSend) throw new Error("offline");
        await waitForSend;
      } };
    } } },
    addComposerPill(pill: PluginComposerPillContribution) {
      assert.ok(!pills.has(pill.id), `duplicate pill ID ${pill.id}`);
      pills.set(pill.id, pill);
      return { remove() { if (pills.get(pill.id) === pill) pills.delete(pill.id); } };
    },
  } as unknown as PluginClientContext;
  return {
    client, sent, inserted, selected, pills, composer,
    get focused() { return focused; },
    failSend(value: boolean) { failSend = value; },
    waitForSend(value: Promise<void>) { waitForSend = value; },
    unavailable() { available = false; },
    press: () => {
      const behavior = [...pills.values()][0].button.behavior;
      assert.equal(behavior.kind, "action");
      if (behavior.kind === "action") return behavior.onPress();
    },
  };
}

describe("prompt template settings", () => {
  it("defaults to fill with no buttons and preserves multiline prompt whitespace", () => {
    assert.deepEqual(InputExperienceSettingsSchema.parse({}), { templateAction: "fill", templates: [] });
    const parsed = InputExperienceSettingsSchema.parse({ templates: [{ ...template, prompt: "  first\n\nsecond  " }] });
    assert.equal(parsed.templates[0].prompt, "  first\n\nsecond  ");
  });
  it("rejects blank templates, invalid actions, and duplicate IDs", () => {
    for (const invalid of [
      { templates: [{ ...template, name: " " }] },
      { templates: [{ ...template, prompt: "\n " }] },
      { templates: [{ ...template, id: "" }] },
      { templateAction: "execute" },
      { templates: [template, template] },
    ]) assert.equal(InputExperienceSettingsSchema.safeParse(invalid).success, false);
  });
});

describe("apply prompt template", () => {
  it("inserts into the target composer and focuses without sending or clearing drafts", async () => {
    const host = makeClient();
    await applyPromptTemplate(host.client, agent, template, "fill");
    assert.deepEqual(host.selected, [{ agentId: agent.id }]);
    assert.deepEqual(host.inserted, [template.prompt]);
    assert.equal(host.focused, 1);
    assert.equal(host.composer.prompt, "草稿");
    assert.equal(host.composer.attachments.length, 1);
    assert.equal(host.sent.length, 0);
  });
  it("sends only the template with the native queue/steer/interrupt behavior", async () => {
    for (const behavior of ["queue", "steer", "interrupt"]) {
      const input = setComposerState({ defaultSendBehavior: behavior });
      const host = makeClient();
      await applyPromptTemplate(host.client, agent, template, "send");
      assert.deepEqual(host.sent, [[template.prompt, { activeTurnBehavior: behavior }]]);
      assert.deepEqual(host.inserted, []);
      assert.equal(input.value, "草稿");
      assert.equal(host.composer.attachments.length, 1);
    }
  });
  it("rejects unavailable, disabled, or read-only composers", async () => {
    const host = makeClient();
    host.unavailable();
    await assert.rejects(applyPromptTemplate(host.client, agent, template, "fill"), /暂不可用/);
    for (const overrides of [{ disabled: true }, { readOnly: true }, { isSubmitLoading: true }]) {
      setComposerState(overrides);
      const host = makeClient();
      await assert.rejects(applyPromptTemplate(host.client, agent, template, "send"), /暂不可用/);
      assert.equal(host.sent.length, 0);
    }
  });
  it("does not borrow another host's send settings", async () => {
    setComposerState({}, "other-host");
    const host = makeClient();
    await assert.rejects(applyPromptTemplate(host.client, agent, template, "send"), /发送设置/);
    assert.equal(host.sent.length, 0);
  });
  it("keeps drafts intact and exposes a failed send for retry", async () => {
    setComposerState();
    const host = makeClient();
    host.failSend(true);
    await assert.rejects(applyPromptTemplate(host.client, agent, template, "send"), /offline/);
    assert.equal(host.composer.prompt, "草稿");
    host.failSend(false);
    await applyPromptTemplate(host.client, agent, template, "send");
    assert.equal(host.sent.length, 2);
  });
});

describe("prompt template pill lifecycle", () => {
  it("shares one ordered button set across panes and cleans up after the last owner", () => {
    const host = makeClient();
    const controller = createPromptTemplateController(host.client);
    const settings = { ...values, templates: [template, { ...template, id: "review", name: "检查" }] };
    const releaseFirst = controller.acquire(agent, settings);
    const releaseSecond = controller.acquire(agent, settings);
    assert.deepEqual([...host.pills.values()].map((pill) => pill.button.label), ["继续", "检查"]);
    assert.ok([...host.pills.values()].every((pill) => pill.workspaceId === agent.workspaceId && pill.agentId === agent.id));
    releaseFirst(); releaseFirst();
    assert.equal(host.pills.size, 2);
    releaseSecond();
    assert.equal(host.pills.size, 0);
  });
  it("gives each agent unique IDs and updates/removes templates", () => {
    const host = makeClient();
    const controller = createPromptTemplateController(host.client);
    const release = controller.acquire(agent, values);
    controller.acquire({ ...agent, id: "other-agent" }, values);
    assert.equal(host.pills.size, 2);
    const next = { ...values, templateAction: "send" as const, templates: [{ ...template, name: "发送继续" }] };
    controller.acquire(agent, next);
    release();
    assert.deepEqual([...host.pills.values()].map((pill) => pill.button.label), ["继续", "发送继续"]);
    controller.acquire(agent, { ...values, templates: [] });
    assert.equal(host.pills.size, 1);
    controller.dispose();
    assert.equal(host.pills.size, 0);
    release();
  });
  it("prevents duplicate sends and allows retries after failure", async () => {
    setComposerState();
    const host = makeClient();
    const controller = createPromptTemplateController(host.client);
    const release = controller.acquire(agent, { ...values, templateAction: "send" });
    let finish!: () => void;
    host.waitForSend(new Promise<void>((resolve) => { finish = resolve; }));
    const pending = host.press();
    await host.press();
    assert.equal(host.sent.length, 1);
    finish();
    await pending;
    host.failSend(true);
    await assert.rejects(Promise.resolve(host.press()), /offline/);
    host.failSend(false);
    await host.press();
    assert.equal(host.sent.length, 3);
    release();
    controller.dispose();
  });
});
