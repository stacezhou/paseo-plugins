import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { FleetBridge, type PaseoApi } from "./fleet.ts";
import { NATIVE_HEARTBEAT_METADATA_KEY } from "./native-heartbeat.ts";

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

describe("FleetBridge native heartbeats", () => {
  it("persists verified turn evidence through public metadata, restores remotely and invalidates a new run", async () => {
    let metadata: Record<string, unknown> = {};
    let runId = "run-1";
    let turnId = "turn-1";
    let clock = new Date("2026-12-10T10:06:00Z");
    let items = [{ id: "heartbeat:hb", kind: "heartbeat", description: "Watch CI", startedAt: "2026-12-10T10:00:00Z" }];
    let unavailable = false;
    const handle = {
      refresh: async () => ({ agent: { metadata, updatedAt: clock.toISOString(), status: "idle" } }),
      setMetadata: async (patch: Record<string, unknown>) => { metadata = { ...metadata, ...patch }; },
      backgroundWork: { list: async () => { if (unavailable) throw new Error("offline"); return items; } },
      timeline: { refetch: async () => ({ entries: [{ turnId, timestamp: "2026-12-10T10:05:00Z", seqStart: 1,
        item: { type: "tool_call", name: "heartbeat", callId: `paseo-system:${runId}`, status: "completed", error: null,
          detail: { type: "plain_text", text: `Schedule fired (id=hb, run=${runId}).\nCheck CI.` } } }] }) },
    };
    const remote = {
      workspaces: { list: async () => ({ entries: [] }) },
      agents: { list: async () => ({ entries: [{ agent: { id: "agent", status: "idle", metadata, updatedAt: clock.toISOString() } }] }), ref: () => handle },
    };
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "hub" }, hosts: [{ serverId: "worker", status: "online" }] }), client: async () => remote },
      workspaces: { list: async () => ({ entries: [] }) }, agents: { list: async () => ({ entries: [] }) },
    } as unknown as PaseoApi;
    const bridge = new FleetBridge({ now: () => clock });
    await bridge.syncAllHosts(paseo, new Set(["worker:agent"]));
    const confirmed = await bridge.fetchNativeHeartbeatsForTurn("worker", "agent", "turn-1", "completed");
    assert.equal(confirmed[0].lastOutcome, "completed");
    assert.ok(metadata[NATIVE_HEARTBEAT_METADATA_KEY]);
    const restarted = new FleetBridge({ now: () => clock });
    const restored = await restarted.syncAllHosts(paseo, new Set(["worker:agent"]));
    assert.equal(restored.liveSessions["worker:agent"].nativeHeartbeats?.[0].lastOutcome, "completed");
    assert.equal(restored.liveSessions["worker:agent"].nativeHeartbeatsObservedAt, clock.toISOString());
    runId = "run-2"; turnId = "turn-2"; clock = new Date(clock.getTime() + 1000);
    const next = await restarted.syncAllHosts(paseo, new Set(["worker:agent"]));
    assert.equal(next.liveSessions["worker:agent"].nativeHeartbeats?.[0].lastOutcome, "unknown");
    unavailable = true;
    assert.deepEqual((await restarted.syncAllHosts(paseo)).liveSessions["worker:agent"].nativeHeartbeats, []);
    unavailable = false; items = [];
    assert.deepEqual((await restarted.syncAllHosts(paseo)).liveSessions["worker:agent"].nativeHeartbeats, []);
  });

  it("only observes bound sessions and descendants, accepts bootstrap local keys, and caps concurrency at four", async () => {
    const seen: string[] = [];
    let running = 0;
    let maximum = 0;
    const agents = Array.from({ length: 7 }, (_, i) => ({
      agent: { id: `agent-${i}`, status: "idle", updatedAt: "2026-12-10T10:00:00Z", lastUserMessageAt: null,
        ...(i === 6 ? { parentAgentId: "agent-0" } : {}) },
    }));
    agents.push({ agent: { id: "unbound", status: "idle", updatedAt: "2026-12-10T10:00:00Z", lastUserMessageAt: null } });
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "self" }, hosts: [] }) },
      workspaces: { list: async () => ({ entries: [] }) },
      agents: {
        list: async () => ({ entries: agents }),
        ref: (id: string) => ({
          backgroundWork: { list: async () => {
            seen.push(id); running++; maximum = Math.max(maximum, running);
            await new Promise((resolve) => setTimeout(resolve, 2)); running--; return [];
          } },
          timeline: { refetch: async () => ({ entries: [] }) },
        }),
      },
    } as unknown as PaseoApi;
    const bound = new Set(Array.from({ length: 6 }, (_, i) => `local:agent-${i}`));
    await new FleetBridge().syncAllHosts(paseo, bound);
    assert.deepEqual(seen.sort(), Array.from({ length: 7 }, (_, i) => `agent-${i}`));
    assert.equal(maximum, 4);
  });

  it("timestamps scan starts and serializes overlapping hook metadata writes", async () => {
    let clock = new Date("2026-12-10T10:06:00Z");
    const scanStart = clock.toISOString();
    let metadata: Record<string, unknown> = {};
    let runId = "run-1";
    let turnId = "turn-1";
    let releaseScan!: () => void;
    let markScanStarted!: () => void;
    let releaseWrite!: () => void;
    let markWriteStarted!: () => void;
    const scanStarted = new Promise<void>((resolve) => { markScanStarted = resolve; });
    const scanBlocked = new Promise<void>((resolve) => { releaseScan = resolve; });
    const writeStarted = new Promise<void>((resolve) => { markWriteStarted = resolve; });
    const writeBlocked = new Promise<void>((resolve) => { releaseWrite = resolve; });
    let timelineReads = 0;
    let writes = 0;
    const handle = {
      refresh: async () => ({ agent: { metadata, updatedAt: clock.toISOString(), status: "idle" } }),
      setMetadata: async (patch: Record<string, unknown>) => {
        writes++;
        if (writes === 1) { markWriteStarted(); await writeBlocked; }
        metadata = { ...metadata, ...patch };
      },
      backgroundWork: { list: async () => [{ id: "heartbeat:hb", kind: "heartbeat", description: null, startedAt: "2026-12-10T10:00:00Z" }] },
      timeline: { refetch: async (options: { limit?: number }) => {
        if (options.limit !== 100) return { entries: [] };
        timelineReads++;
        if (timelineReads === 1) { markScanStarted(); await scanBlocked; }
        return { entries: [{ turnId, timestamp: "2026-12-10T10:05:00Z", item: {
          type: "tool_call", name: "heartbeat", callId: `paseo-system:${runId}`, status: "completed", error: null,
          detail: { type: "plain_text", text: `Schedule fired (id=hb, run=${runId}).\nCheck.` },
        } }] };
      } },
    };
    const paseo = {
      hosts: { list: async () => ({ self: { serverId: "self" }, hosts: [] }) },
      workspaces: { list: async () => ({ entries: [] }) },
      agents: { list: async () => ({ entries: [{ agent: { id: "agent", status: "idle", metadata, updatedAt: clock.toISOString() } }] }), ref: () => handle },
    } as unknown as PaseoApi;
    const bridge = new FleetBridge({ now: () => clock });
    const scan = bridge.syncAllHosts(paseo, new Set(["self:agent"]));
    await scanStarted;
    clock = new Date(clock.getTime() + 1000);
    const firstHook = bridge.fetchNativeHeartbeatsForTurn("self", "agent", "turn-1", "completed");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(timelineReads, 1);
    releaseScan();
    const scanned = await scan;
    assert.equal(scanned.liveSessions["self:agent"].nativeHeartbeatsObservedAt, scanStart);
    await writeStarted;
    runId = "run-2"; turnId = "turn-2";
    clock = new Date(clock.getTime() + 1000);
    const secondHook = bridge.fetchNativeHeartbeatsForTurn("self", "agent", "turn-2", "completed");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(writes, 1, "a newer hook cannot write before the older hook finishes");
    releaseWrite();
    await firstHook;
    assert.equal((await secondHook)[0].lastRunId, "run-2");
    const saved = metadata[NATIVE_HEARTBEAT_METADATA_KEY] as { results: Array<{ lastRunId: string }> };
    assert.equal(saved.results[0].lastRunId, "run-2");
  });
});
