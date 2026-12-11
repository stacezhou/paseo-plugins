import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import * as resources from "../shared/resources.ts";
import type { Goal, LiveSession } from "../shared/contracts.ts";

const screenSource = readFileSync(new URL("./resources-screen.tsx", import.meta.url), "utf8");
const compiled = ts.transpileModule(screenSource, {
  compilerOptions: {
    module: ts.ModuleKind.CommonJS,
    target: ts.ScriptTarget.ES2022,
    jsx: ts.JsxEmit.ReactJSX,
  },
}).outputText;

function textOf(node: any): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return textOf(node.props?.children);
}

function mount(
  component: "ResourcesScreen" | "ResourceProposalsBanner" | "ResourceStrip",
  initial: {
    snapshot: resources.ResourceSnapshot;
    goals?: Goal[];
    liveSessions?: Record<string, LiveSession>;
    selfHostId?: string | null;
  },
) {
  let stateSlots: any[] = [];
  let cursor = 0;
  let nodes: any[] = [];
  const calls: Array<{ fn: string; args: unknown[] }> = [];
  const copied: string[] = [];
  const toasts: string[] = [];

  const react = {
    useState<T>(init: T | (() => T)) {
      const idx = cursor++;
      if (!(idx in stateSlots)) stateSlots[idx] = typeof init === "function" ? (init as () => T)() : init;
      return [
        stateSlots[idx],
        (next: T | ((prev: T) => T)) => {
          stateSlots[idx] = typeof next === "function" ? (next as (prev: T) => T)(stateSlots[idx]) : next;
          render();
        },
      ];
    },
    useMemo<T>(fn: () => T) {
      return fn();
    },
  };

  const element = (type: any, props: any) => ({ type, props: props ?? {} });
  const exports: Record<string, any> = {};
  const storeState = { snapshot: initial.snapshot, error: null, connected: true };
  const actions = {
    refreshResourcesAction: async () => { calls.push({ fn: "refresh", args: [] }); return storeState.snapshot; },
    removeResourceAction: async (id: string) => { calls.push({ fn: "remove", args: [id] }); return storeState.snapshot; },
    resolveProposalAction: async (input: unknown) => { calls.push({ fn: "resolveProposal", args: [input] }); return storeState.snapshot; },
    transitionLeaseAction: async (input: unknown) => { calls.push({ fn: "transitionLease", args: [input] }); return storeState.snapshot; },
    updateSpeculativeAction: async (input: unknown) => { calls.push({ fn: "updateSpeculative", args: [input] }); return storeState.snapshot; },
  };

  runInNewContext(compiled, {
    exports,
    module: { exports },
    require(id: string) {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return { jsx: element, jsxs: element, Fragment: "Fragment" };
      if (id === "react-native") return { Pressable: "Pressable", Text: "Text", View: "View" };
      if (id === "@getpaseo/plugin/client/ui") {
        return {
          Icon: "Icon",
          ScrollView: "ScrollView",
          copyText: (t: string) => { copied.push(t); },
          useToast: () => ({ show: (m: string) => toasts.push(m) }),
        };
      }
      if (id === "../shared/resources") return resources;
      if (id === "./primitives") return { ActionBtn: "ActionBtn", MONO_FONT: "monospace" };
      if (id === "./resource-store") {
        return {
          useResourceStore: () => storeState,
          useResourceActions: () => actions,
        };
      }
      if (id === "./theme") {
        return {
          hairline: () => 1,
          formatShortRelativeTime: () => "刚刚",
        };
      }
      throw new Error(`Unexpected import ${id}`);
    },
  });

  const colors = {
    foreground: "#fff",
    foregroundMuted: "#999",
    accent: "#6e7bf2",
    statusSuccess: "#34d399",
    statusWarning: "#f59e0b",
    statusDanger: "#f43f5e",
  };
  const palette = {
    canvas: "#0b0d11",
    surface: "#11141a",
    subtle: "#171b23",
    hover: "#222938",
    border: "#252c39",
    borderStrong: "#343e52",
    textMuted: "#687387",
    accentSoft: "rgba(110,123,242,0.14)",
  };

  function visit(node: any) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    nodes.push(node);
    if (node.props?.children !== undefined) visit(node.props.children);
  }

  function render() {
    cursor = 0;
    nodes = [];
    const Comp = exports[component];
    const tree = Comp({
      goals: initial.goals ?? [],
      liveSessions: initial.liveSessions ?? {},
      selfHostId: initial.selfHostId ?? "local",
      onOpenResources: () => calls.push({ fn: "openResources", args: [] }),
      colors,
      palette,
    });
    visit(tree);
  }

  render();

  return {
    get nodes() { return nodes; },
    get text() { return nodes.filter((n) => n.type === "Text").map(textOf).join("\n"); },
    calls,
    copied,
    toasts,
    find(type: string, pred: (n: any) => boolean) {
      const found = nodes.find((n) => n.type === type && pred(n));
      assert.ok(found, `Missing ${type}`);
      return found;
    },
    clickBtn(label: string) {
      const btn = this.find("ActionBtn", (n) => n.props.label === label);
      assert.notEqual(btn.props.disabled, true, `Button "${label}" is disabled`);
      return btn.props.onPress();
    },
    rerender: render,
  };
}

function makeFixture(): { snapshot: resources.ResourceSnapshot; goals: Goal[]; liveSessions: Record<string, LiveSession> } {
  const now = "2026-12-12T02:00:00.000Z";
  const futureReset = new Date(Date.now() + 90 * 60_000).toISOString();

  const goals: Goal[] = [
    {
      id: "g-1",
      identifier: "G-1",
      title: "核心训练目标",
      description: "",
      status: "in_progress",
      priority: 1,
      labels: [],
      parentId: null,
      dependencies: [],
      dueAt: null,
      progress: 40,
      keyResults: [],
      sessions: [],
      tasks: [
        {
          id: "job-train",
          serverId: "local",
          agentId: "ag-1",
          title: "LoRA 微调后台作业",
          progressPath: "/tmp/p.json",
          pid: 1234,
          staleAfterMs: 600_000,
          progressStaleAfterMs: null,
          status: "running",
          stalledReason: null,
          progress: 65,
          message: "epoch 3/5",
          createdAt: now,
          updatedAt: now,
          startedAt: now,
          estimatedCompletionAt: null,
          lastHeartbeatAt: now,
          lastProgressAt: now,
          attentionAt: null,
          handledAt: null,
          acknowledgedAt: null,
          lastAgentTurnAt: null,
          observedByRemote: false,
        },
      ],
      archivedAt: null,
      createdAt: now,
      updatedAt: now,
      commentCount: 0,
      lastCommentPreview: null,
      openAttentions: [],
    } as unknown as Goal,
  ];

  const liveSessions: Record<string, LiveSession> = {
    "local:ag-1": {
      serverId: "local",
      agentId: "ag-1",
      title: "Codex 训练会话",
      provider: "codex",
      status: "running",
      pendingPermissionId: null,
    } as unknown as LiveSession,
  };

  const snapshot: resources.ResourceSnapshot = {
    resources: [
      {
        id: "host-1",
        identifier: "R-1",
        name: "Mac Studio Host",
        scope: "host:local",
        kind: "paseo_host",
        unit: "GB",
        capacity: 200,
        safetyMargin: 20,
        spillTarget: null,
        hostId: "local",
        agentProviders: ["codex", "antigravity"],
        resetAt: null,
        probe: { type: "builtin:paseo-host", path: "/", timeoutMs: 8000 },
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "quota-1",
        identifier: "R-2",
        name: "Codex API 额度",
        scope: "global",
        kind: "api_quota",
        unit: "%",
        capacity: 100,
        safetyMargin: 10,
        spillTarget: null,
        hostId: null,
        agentProviders: [],
        resetAt: futureReset,
        probe: { type: "command", command: "python3 ~/check_quota.py", timeoutMs: 8000 },
        enabled: true,
        createdAt: now,
        updatedAt: now,
      },
    ],
    probes: {
      "host-1": {
        total: 200,
        available: 80,
        externalUsed: 100,
        sampledAt: now,
        hostMetrics: {
          cpuCores: 16,
          cpuLoadPct: 42,
          memTotalGb: 64,
          memFreeGb: 28,
          diskTotalGb: 200,
          diskFreeGb: 80,
          gpuTotal: 2,
          gpuAvailable: 1,
          agentProviders: ["codex", "antigravity"],
        },
      },
      "quota-1": {
        total: 100,
        available: 35,
        externalUsed: 65,
        resetAt: futureReset,
        sampledAt: now,
      },
    },
    leases: [
      {
        id: "l-job-1",
        issueId: "g-1",
        ownerType: "job",
        ownerId: "job-train",
        title: "训练缓存目录",
        resourceId: "host-1",
        amount: 20,
        status: "active",
        yieldMode: "spill",
        yieldHint: null,
        speculative: false,
        budgetCap: null,
        createdAt: now,
        startedAt: now,
        releasedAt: null,
        updatedAt: now,
      },
    ],
    queueOrder: { "host-1": [], "quota-1": [] },
    samples: [],
    proposals: [
      {
        id: "prop-1",
        type: "disk_warning",
        severity: "critical",
        resourceId: "host-1",
        issueId: "g-1",
        title: "R-1 磁盘接近红线",
        summary: "请及时清理缓存",
        options: [{ id: "dismiss", label: "暂时忽略", action: "dismiss" }],
        status: "open",
        resolution: null,
        dedupeKey: "disk_warning:host-1",
        createdAt: now,
        updatedAt: now,
      },
      {
        id: "prop-2",
        type: "yield_suggestion",
        severity: "warning",
        resourceId: "quota-1",
        issueId: "g-1",
        title: "R-2 额度紧张",
        summary: "建议切换模型",
        options: [{ id: "dismiss", label: "暂时忽略", action: "dismiss" }],
        status: "open",
        resolution: null,
        dedupeKey: "yield:quota-1",
        createdAt: now,
        updatedAt: now,
      },
    ],
    speculativeBranches: [],
    activities: [
      {
        id: "ract-1",
        resourceId: "host-1",
        at: now,
        kind: "lease_activated",
        issueId: "g-1",
        leaseId: "l-job-1",
        ownerType: "job",
        ownerId: "job-train",
        summary: "开始占用 20GB · 训练缓存目录",
        actorLabel: "系统",
      },
    ],
    updatedAt: now,
  };

  return { snapshot, goals, liveSessions };
}

describe("ResourcesScreen Alerts/List tabs, Detail page & Agent registration", () => {
  it("renders R-1/R-2 list rows with usage percentage, status capsule, and quota reset label", () => {
    const view = mount("ResourcesScreen", makeFixture());
    assert.match(view.text, /R-1/);
    assert.match(view.text, /Mac Studio Host/);
    assert.match(view.text, /Paseo Host/);
    assert.match(view.text, /使用中/);
    assert.match(view.text, /60% · 80\/200GB/);

    assert.match(view.text, /R-2/);
    assert.match(view.text, /Codex API 额度/);
    assert.match(view.text, /API 额度/);
    assert.match(view.text, /后重置/);
  });

  it("opens Resource Detail with hardware metrics, 3-layer occupancy, disabled spill without target, and activity history", () => {
    const view = mount("ResourcesScreen", makeFixture());
    const row = view.find("Pressable", (n) => n.props.accessibilityLabel?.includes("R-1"));
    row.props.onPress();

    // Hardware & providers
    assert.match(view.text, /16 核 · 负载 42%/);
    assert.match(view.text, /剩 28 \/ 64 GB/);
    assert.match(view.text, /空闲 1 \/ 2 卡/);
    assert.match(view.text, /codex · antigravity/);

    // 3-layer occupancy switched via tabs: Goals -> Sessions -> Background Jobs
    assert.match(view.text, /G-1 · 核心训练目标/);
    assert.doesNotMatch(view.text, /Codex 训练会话/);

    const sessionsTab = view.find("Pressable", (n) => n.props.accessibilityRole === "tab" && textOf(n).includes("会话"));
    sessionsTab.props.onPress();
    assert.match(view.text, /Codex 训练会话/);
    assert.doesNotMatch(view.text, /LoRA 微调后台作业/);

    const jobsTab = view.find("Pressable", (n) => n.props.accessibilityRole === "tab" && textOf(n).includes("后台任务"));
    jobsTab.props.onPress();
    // job-train is already covered by explicit lease l-job-1 (deduped from hostComputations)
    assert.match(view.text, /已申请的资源占用 \(1\)/);
    assert.match(view.text, /训练缓存目录/);
    assert.doesNotMatch(view.text, /LoRA 微调后台作业/);

    // Spill disabled when no target configured
    const spillBtn = view.find("ActionBtn", (n) => n.props.label === "转存慢盘(未配目标)");
    assert.equal(spillBtn.props.disabled, true);

    // Resource activity history
    assert.match(view.text, /占用历史记录 \(1\)/);
    assert.match(view.text, /开始占用 20GB · 训练缓存目录/);
  });

  it("switches to Alerts tab, resolves proposals, and provides Paseo session registration prompts", async () => {
    const view = mount("ResourcesScreen", makeFixture());
    const alertsTab = view.find("Pressable", (n) => n.props.accessibilityRole === "tab" && textOf(n).includes("预警"));
    alertsTab.props.onPress();

    assert.match(view.text, /R-1 磁盘接近红线/);
    assert.match(view.text, /R-2 额度紧张/);

    // Open agent-session registration guide and copy prompt
    view.clickBtn("+ 会话注册资源");
    assert.match(view.text, /issue_resource_save/);
    view.clickBtn("复制：注册 Paseo Host 机器");
    assert.equal(view.copied.length, 1);
    assert.match(view.copied[0], /paseo_host/);
  });

  it("keeps ResourceProposalsBanner compact with 1 collapsed card and bounded scroll when expanded", () => {
    const view = mount("ResourceProposalsBanner", makeFixture());
    assert.match(view.text, /R-1 磁盘接近红线/);
    assert.doesNotMatch(view.text, /R-2 额度紧张/);

    view.clickBtn("展开全部 (2)");
    assert.match(view.text, /R-2 额度紧张/);
    const scroller = view.find("ScrollView", (n) => n.props.style?.maxHeight === 220);
    assert.ok(scroller);
  });

  it("matches paseo_host live sessions and background tasks strictly by hostId/serverId and deduplicates leased owners", () => {
    const now = "2026-12-12T03:00:00.000Z";
    const mkHost = (id: string, identifier: string, name: string, hostId: string): resources.ResourceDefinition => ({
      id,
      identifier,
      name,
      scope: `host:${hostId}`,
      kind: "paseo_host",
      unit: "GB",
      capacity: 200,
      safetyMargin: 20,
      spillTarget: null,
      hostId,
      agentProviders: ["codex"],
      resetAt: null,
      probe: { type: "builtin:paseo-host", path: "/", timeoutMs: 8000 },
      enabled: true,
      createdAt: now,
      updatedAt: now,
    });

    const fixture = makeFixture();
    fixture.snapshot.resources = [
      mkHost("mbp", "R-3", "MacBook Pro", "srv-mbp"),
      mkHost("mba", "R-4", "MacBook Air", "srv-mba"),
      mkHost("h20", "R-6", "ram-m13-h20", "srv-h20"),
    ];
    fixture.snapshot.leases = [];
    fixture.snapshot.queueOrder = { mbp: [], mba: [], h20: [] };
    fixture.liveSessions = {
      "srv-mbp:ag-mbp": {
        serverId: "srv-mbp",
        agentId: "ag-mbp",
        title: "MBP 活跃会话",
        provider: "codex",
        status: "running",
        pendingPermissionId: null,
      } as unknown as LiveSession,
    };
    fixture.goals[0].tasks[0].serverId = "srv-mbp";

    const view = mount("ResourcesScreen", { ...fixture, selfHostId: "srv-mbp" });

    // Open R-3 (MacBook Pro): MUST show MBP session and MBP background task
    view.find("Pressable", (n) => n.props.accessibilityLabel?.includes("R-3")).props.onPress();
    view.find("Pressable", (n) => n.props.accessibilityRole === "tab" && textOf(n).includes("会话")).props.onPress();
    assert.match(view.text, /MBP 活跃会话/);
    assert.match(view.text, /该主机活跃会话（实时观测，未申请资源配额 · 1）/);
    view.find("Pressable", (n) => n.props.accessibilityRole === "tab" && textOf(n).includes("后台任务")).props.onPress();
    assert.match(view.text, /LoRA 微调后台作业/);

    // Go back and open R-4 (MacBook Air): MUST NOT show MBP session or task
    view.clickBtn("← 返回");
    view.find("Pressable", (n) => n.props.accessibilityLabel?.includes("R-4")).props.onPress();
    view.find("Pressable", (n) => n.props.accessibilityRole === "tab" && textOf(n).includes("会话")).props.onPress();
    assert.doesNotMatch(view.text, /MBP 活跃会话/);
    assert.match(view.text, /当前无活跃 Agent 会话占用/);
    view.find("Pressable", (n) => n.props.accessibilityRole === "tab" && textOf(n).includes("后台任务")).props.onPress();
    assert.doesNotMatch(view.text, /LoRA 微调后台作业/);

    // Go back and open R-6 (ram-m13-h20): MUST NOT show MBP session or task
    view.clickBtn("← 返回");
    view.find("Pressable", (n) => n.props.accessibilityLabel?.includes("R-6")).props.onPress();
    view.find("Pressable", (n) => n.props.accessibilityRole === "tab" && textOf(n).includes("会话")).props.onPress();
    assert.doesNotMatch(view.text, /MBP 活跃会话/);
  });
});
