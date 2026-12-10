import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FleetBridge, type PaseoApi } from "./fleet.ts";

describe("FleetBridge session metadata sync", () => {
  it("extracts git branch (agent checkout first, workspace fallback) and caches latest user message per lastUserMessageAt", async () => {
    const timelineCalls: string[] = [];
    let ag1LastUserMessageAt = "2026-12-10T10:00:00Z";
    let ag1TimelineEntries = [
      { item: { type: "user_message", text: "第一条问题" } },
      { item: { type: "assistant_message", text: "回复一" } },
      { item: { type: "user_message", text: "请把绑定会话改为\n  优先显示标题和分支  " } },
      { item: { type: "assistant_message", text: "好的，这就处理" } },
    ];

    const mockPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "mac_1", label: "MacBook-Pro" },
          hosts: [],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            { id: "ws_1", title: null, name: "paseo-plugins", projectDisplayName: "paseo-plugins", gitRuntime: { currentBranch: "main" } },
            { id: "ws_2", title: null, name: "infra", projectDisplayName: "infra", gitRuntime: { currentBranch: "feat/ws-fallback" } },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_1",
                workspaceId: "ws_1",
                title: "重构 Goal UI",
                provider: "codex",
                status: "idle",
                updatedAt: "2026-12-10T10:05:00Z",
                lastUserMessageAt: ag1LastUserMessageAt,
                background: false,
                pendingPermissions: [],
                labels: {},
                metadata: {},
              },
              project: {
                checkout: { isGit: true, currentBranch: "scrawny-piranha" },
              },
            },
            {
              agent: {
                id: "ag_2",
                workspaceId: "ws_2",
                title: "排查日志",
                provider: "claude",
                status: "error",
                attentionReason: "error",
                attentionTimestamp: "2026-12-10T10:04:30Z",
                lastError: "Upstream API 503",
                updatedAt: "2026-12-10T10:04:00Z",
                lastUserMessageAt: "2026-12-10T09:50:00Z",
                background: false,
                pendingPermissions: [],
                labels: {},
                metadata: {},
              },
              project: {
                checkout: { isGit: false, currentBranch: null },
              },
            },
            {
              agent: {
                id: "ag_bg",
                workspaceId: "ws_1",
                title: "后台辅助",
                provider: "codex",
                status: "running",
                updatedAt: "2026-12-10T10:06:00Z",
                lastUserMessageAt: "2026-12-10T10:06:00Z",
                background: true,
                pendingPermissions: [],
                labels: {},
                metadata: {},
              },
            },
          ],
        }),
        ref: (agentId: string) => ({
          timeline: {
            refetch: async () => {
              timelineCalls.push(agentId);
              if (agentId === "ag_1") return { entries: ag1TimelineEntries };
              if (agentId === "ag_2") {
                return { entries: [{ item: { type: "user_message", text: "检查生产 502 错误日志" } }] };
              }
              return { entries: [] };
            },
          },
        }),
      },
    } as unknown as PaseoApi;

    const bridge = new FleetBridge();
    const first = await bridge.syncAllHosts(mockPaseo);

    assert.equal(first.liveSessions["mac_1:ag_1"].branch, "scrawny-piranha");
    assert.equal(first.liveSessions["mac_1:ag_1"].hostLabel, "MacBook-Pro");
    assert.equal(first.liveSessions["mac_1:ag_1"].lastUserMessage, "请把绑定会话改为 优先显示标题和分支");

    assert.equal(first.liveSessions["mac_1:ag_2"].branch, "feat/ws-fallback");
    assert.equal(first.liveSessions["mac_1:ag_2"].lastUserMessage, "检查生产 502 错误日志");
    assert.equal(first.liveSessions["mac_1:ag_2"].lastError, "Upstream API 503");
    assert.equal(first.liveSessions["mac_1:ag_2"].attentionTimestamp, "2026-12-10T10:04:30Z");

    // Background agents are skipped from timeline refetch
    assert.equal(first.liveSessions["mac_1:ag_bg"].lastUserMessage, null);
    assert.deepEqual(timelineCalls.sort(), ["ag_1", "ag_2"]);

    // Second sync with unchanged timestamps uses cache (0 extra timeline refetches)
    timelineCalls.length = 0;
    const second = await bridge.syncAllHosts(mockPaseo);
    assert.equal(timelineCalls.length, 0);
    assert.equal(second.liveSessions["mac_1:ag_1"].lastUserMessage, "请把绑定会话改为 优先显示标题和分支");

    // When lastUserMessageAt advances, FleetBridge refetches only that session
    ag1LastUserMessageAt = "2026-12-10T10:12:00Z";
    ag1TimelineEntries = [
      ...ag1TimelineEntries,
      { item: { type: "user_message", text: "收口合入并重载插件" } },
    ];
    const third = await bridge.syncAllHosts(mockPaseo);
    assert.deepEqual(timelineCalls, ["ag_1"]);
    assert.equal(third.liveSessions["mac_1:ag_1"].lastUserMessage, "收口合入并重载插件");
  });

  it("prefers latest workspace title over stale initial agent title and handles multi-agent workspaces", async () => {
    let ws1Title: string | null = "全链路测试";
    const mockPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "mac_pro", label: "MacBook Pro" },
          hosts: [],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            { id: "ws_1", title: ws1Title, name: "agent_general", projectDisplayName: "agent_general", gitRuntime: { currentBranch: "main" } },
            { id: "ws_multi", title: "Goal UI 重构", name: "paseo-plugins", projectDisplayName: "paseo-plugins", gitRuntime: { currentBranch: "scrawny-piranha" } },
            { id: "ws_default", title: null, name: "zhouh", projectDisplayName: "zhouh", gitRuntime: null },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_renamed",
                workspaceId: "ws_1",
                title: "https://example.com/repo 这个仓库中有说怎么测试吗？",
                provider: "traecli",
                status: "idle",
                updatedAt: "2026-12-10T11:00:00Z",
                lastUserMessageAt: null,
                background: false,
                pendingPermissions: [],
                labels: {},
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_m1",
                workspaceId: "ws_multi",
                title: "优化 Inbox 样式",
                provider: "codex",
                status: "running",
                updatedAt: "2026-12-10T11:01:00Z",
                lastUserMessageAt: null,
                background: false,
                pendingPermissions: [],
                labels: {},
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_m2",
                workspaceId: "ws_multi",
                title: "适配移动端",
                provider: "codex",
                status: "idle",
                updatedAt: "2026-12-10T11:00:00Z",
                lastUserMessageAt: null,
                background: false,
                pendingPermissions: [],
                labels: {},
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_default",
                workspaceId: "ws_default",
                title: "排查 nginx 502",
                provider: "claude",
                status: "idle",
                updatedAt: "2026-12-10T10:59:00Z",
                lastUserMessageAt: null,
                background: false,
                pendingPermissions: [],
                labels: {},
                metadata: {},
              },
            },
          ],
        }),
        ref: () => ({
          timeline: {
            refetch: async () => ({ entries: [] }),
          },
        }),
      },
    } as unknown as PaseoApi;

    const bridge = new FleetBridge();
    const first = await bridge.syncAllHosts(mockPaseo);
    assert.equal(first.liveSessions["mac_pro:ag_renamed"].title, "全链路测试");
    assert.equal(first.liveSessions["mac_pro:ag_renamed"].workspaceTitle, "全链路测试");
    assert.equal(first.liveSessions["mac_pro:ag_m1"].title, "Goal UI 重构 · 优化 Inbox 样式");
    assert.equal(first.liveSessions["mac_pro:ag_m2"].title, "Goal UI 重构 · 适配移动端");
    assert.equal(first.liveSessions["mac_pro:ag_default"].title, "排查 nginx 502");

    // Renaming the workspace updates the session title on the very next sync
    ws1Title = "在线链路回归验证";
    const second = await bridge.syncAllHosts(mockPaseo);
    assert.equal(second.liveSessions["mac_pro:ag_renamed"].title, "在线链路回归验证");
    assert.equal(second.liveSessions["mac_pro:ag_renamed"].workspaceTitle, "在线链路回归验证");
  });

  it("keeps subagent titles distinct and does not count subagents toward parent workspace ambiguity", async () => {
    const mockPaseo = {
      hosts: {
        list: async () => ({
          self: { serverId: "mac_pro", label: "MacBook Pro" },
          hosts: [],
        }),
      },
      workspaces: {
        list: async () => ({
          entries: [
            { id: "ws_1", title: "重构目标引擎", name: "paseo-plugins", projectDisplayName: "paseo-plugins", gitRuntime: { currentBranch: "main" } },
          ],
        }),
      },
      agents: {
        list: async () => ({
          entries: [
            {
              agent: {
                id: "ag_parent",
                workspaceId: "ws_1",
                title: "初始很长的提示词",
                provider: "claude",
                status: "idle",
                updatedAt: "2026-12-10T11:00:00Z",
                lastUserMessageAt: null,
                background: false,
                pendingPermissions: [],
                labels: {},
                metadata: {},
              },
            },
            {
              agent: {
                id: "ag_sub",
                workspaceId: "ws_1",
                title: "调研子代理行为",
                provider: "codex",
                status: "running",
                updatedAt: "2026-12-10T11:01:00Z",
                lastUserMessageAt: null,
                background: false,
                pendingPermissions: [],
                labels: { "paseo.parent-agent-id": "ag_parent" },
                metadata: {},
              },
            },
          ],
        }),
        ref: () => ({
          timeline: {
            refetch: async () => ({ entries: [] }),
          },
        }),
      },
    } as unknown as PaseoApi;

    const bridge = new FleetBridge();
    const res = await bridge.syncAllHosts(mockPaseo);
    assert.equal(res.liveSessions["mac_pro:ag_parent"].title, "重构目标引擎");
    assert.equal(res.liveSessions["mac_pro:ag_sub"].title, "调研子代理行为");
    assert.equal(res.liveSessions["mac_pro:ag_sub"].parentSessionKey, "mac_pro:ag_parent");
  });
});
