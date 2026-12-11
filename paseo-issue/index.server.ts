import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  addGoalComment,
  approveSessionPermission,
  archiveGoal,
  bindSession,
  deleteGoalComment,
  dispatchGoalSession,
  getSnapshot,
  listGoalTimeline,
  patchGoal,
  refreshSessions,
  removeGoal,
  resolveGoalAttention,
  resumeGoalSession,
  saveGoal,
  subscribeTracker,
  unbindSession,
} from "./shared/contracts.ts";
import {
  getResourceSnapshot,
  refreshResources,
  removeResource,
  requestResourceLease,
  resolveResourceProposal,
  saveResource,
  startSpeculativeBranch,
  subscribeResources,
  transitionResourceLease,
  updateSpeculativeBranch,
} from "./shared/resources.ts";
import { countOpenInboxItems } from "./shared/inbox.ts";
import { validateHubUrl, type HubConnectionConfig } from "./shared/hub-protocol.ts";
import {
  issueHubHostModeSchema,
  issueHubHostSettings,
  notificationSettings,
  resolveIssueHubHostMode,
  type IssueHubHostMode,
  type IssueHubHostSettings,
} from "./shared/settings.ts";
import { FleetBridge, type PaseoApi } from "./server/fleet.ts";
import { registerTrackerHooks, type HubRuntime } from "./server/hooks.ts";
import {
  HubDaemonAgent,
  HubRpcClient,
  isHubConfigured,
  subscribeHubClientSnapshots,
} from "./server/hub-client.ts";
import { openSqliteIssueStore, type SqliteIssueStore } from "./server/sqlite-store.ts";
import { GoalTrackerEngine } from "./server/tracker.ts";
import { ResourceManagerEngine } from "./server/resource-engine.ts";
import { createPollingTask } from "./server/computation-monitor.ts";
import { createGoalNotifier } from "./server/notifications.ts";

const SYNC_INTERVAL_MS = 12_000;

function parseEnvBool(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function readEnvHubConfig(): IssueHubHostSettings | null {
  const rawMode = process.env.PASEO_ISSUE_HUB_MODE?.trim().toLowerCase();
  const parsedMode = issueHubHostModeSchema.safeParse(rawMode);
  const hubUrl = process.env.PASEO_ISSUE_HUB_URL?.trim() ?? "";
  const password = process.env.PASEO_ISSUE_HUB_PASSWORD ?? "";
  if (parsedMode.success && parsedMode.data !== "hub") {
    return {
      mode: parsedMode.data,
      hubUrl: "",
      password: "",
      allowRemoteControl: false,
      relayConnectedHosts: false,
    };
  }
  if (!hubUrl || !password) return null;
  return {
    mode: "hub",
    hubUrl,
    password,
    allowRemoteControl: parseEnvBool(process.env.PASEO_ISSUE_HUB_ALLOW_REMOTE_CONTROL),
    relayConnectedHosts: parseEnvBool(process.env.PASEO_ISSUE_HUB_RELAY_HOSTS),
  };
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(notificationSettings);
  const hubSettings = server.registerSettings(issueHubHostSettings);
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const storeDir = join(home, "paseo-issue");

  const fleet = new FleetBridge();
  let tracker: GoalTrackerEngine | null = null;
  let resourceManager: ResourceManagerEngine | null = null;
  let store: SqliteIssueStore | null = null;
  let cachedPaseo: PaseoApi | null = null;
  let disposed = false;

  let hubRuntime: HubRuntime | null = null;
  let activeHubKey = "";
  let lastHubSnapshot: ReturnType<GoalTrackerEngine["snapshot"]> | null = null;

  const rememberPaseo = (paseo: PaseoApi | undefined) => {
    if (paseo) {
      cachedPaseo = paseo;
      fleet.setLocalPaseo(paseo);
      hubRuntime?.agent.notifyPaseoReady(paseo);
    }
  };

  const applyHubConfig = (raw: IssueHubHostSettings | null) => {
    const effective = raw?.mode ? raw : isHubConfigured(raw) ? raw : readEnvHubConfig() ?? raw;
    const mode = resolveIssueHubHostMode(effective);

    // "local" (only this host) and "federated_hub" (Paseo native federation, no public Hub)
    // both store data in local SQLite without connecting to an external paseo-issue-hub.
    if (mode !== "hub" || !isHubConfigured(effective)) {
      fleet.setLocalOnly(mode === "local");
      if (hubRuntime) {
        hubRuntime.agent.stop();
        hubRuntime = null;
        activeHubKey = "";
      }
      return;
    }

    let safeUrl: string;
    try {
      safeUrl = validateHubUrl(effective.hubUrl);
    } catch (err) {
      console.error(`[paseo-issue] Invalid Issue Hub URL: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }

    const allowRemoteControl = Boolean(effective.allowRemoteControl);
    const relayConnectedHosts = Boolean(effective.relayConnectedHosts);
    fleet.setLocalOnly(!relayConnectedHosts);
    const nextConfig: HubConnectionConfig = { hubUrl: safeUrl, password: effective.password };
    const key = `${mode}\0${safeUrl}\0${effective.password}\0${allowRemoteControl ? "1" : "0"}\0${relayConnectedHosts ? "1" : "0"}`;
    if (key === activeHubKey && hubRuntime) return;

    if (hubRuntime) {
      hubRuntime.agent.stop();
      hubRuntime = null;
    }

    const rpc = new HubRpcClient(nextConfig);
    const agent = new HubDaemonAgent({
      config: nextConfig,
      fleet,
      getPaseo: () => cachedPaseo,
      syncIntervalMs: SYNC_INTERVAL_MS,
      allowRemoteControl,
      relayConnectedHosts,
    });
    agent.start();
    hubRuntime = { config: nextConfig, rpc, agent };
    activeHubKey = key;
  };

  const refreshHubConfig = async () => {
    if (disposed) return;
    try {
      const current = await hubSettings.read();
      if (current.status === "ready") {
        applyHubConfig(current.values);
      } else {
        applyHubConfig(null);
      }
    } catch {
      applyHubConfig(null);
    }
  };

  const logPollingError = (error: unknown) => {
    console.error(`Issue tracker polling failed: ${error instanceof Error ? error.message : String(error)}`);
  };

  // Initialize Hub mode immediately if configured via env or persisted host settings.
  applyHubConfig(null);
  void refreshHubConfig();

  const ready = (async () => {
    const opened = await openSqliteIssueStore(storeDir);
    if (disposed) {
      await opened.close();
      return null;
    }
    store = opened;
    const engine = new GoalTrackerEngine({
      store: opened,
      fleet,
      notifier: createGoalNotifier(server.notifications, settings),
    });
    await engine.initialize();
    if (disposed) {
      await engine.dispose();
      await opened.close();
      return null;
    }
    tracker = engine;
    const resMgr = new ResourceManagerEngine({
      store: opened,
      getGoals: () => engine.snapshot().goals,
      getOpenInboxCount: () => {
        const snap = engine.snapshot();
        return countOpenInboxItems(snap.goals, snap.liveSessions);
      },
    });
    resMgr.initialize();
    resourceManager = resMgr;
    void resMgr.pollProbesAndSample(true).catch(logPollingError);
    return engine;
  })();

  const requireTracker = async (): Promise<GoalTrackerEngine> => {
    const inst = tracker ?? (await ready);
    if (!inst) throw new Error("Issue 追踪尚未就绪。");
    return inst;
  };

  const requireResourceManager = async (): Promise<ResourceManagerEngine> => {
    if (!resourceManager) await ready;
    if (!resourceManager) throw new Error("资源管理器尚未就绪。");
    return resourceManager;
  };

  const syncFleet = createPollingTask(async () => {
    await refreshHubConfig();
    if (hubRuntime) return; // HubDaemonAgent handles local sync in Hub mode
    if (!disposed && tracker && cachedPaseo) await tracker.syncFleet(cachedPaseo);
  }, logPollingError);
  const pollComputations = createPollingTask(async () => {
    if (hubRuntime) return; // Central hub handles computation staleness in Hub mode
    if (!disposed && tracker) await tracker.pollComputations();
  }, logPollingError);
  let lastResourcePollAt = 0;
  const pollResources = createPollingTask(async () => {
    if (disposed || !resourceManager) return;
    const nowMs = Date.now();
    if (nowMs - lastResourcePollAt < 30_000) return;
    lastResourcePollAt = nowMs;
    await resourceManager.pollProbesAndSample(false);
  }, logPollingError);
  const timer = setInterval(() => {
    syncFleet();
    pollComputations();
    pollResources();
  }, SYNC_INTERVAL_MS);

  const unregisterHooks = registerTrackerHooks(server, {
    getTracker: () => ready,
    getResourceManager: async () => {
      await ready;
      return resourceManager;
    },
    getHubRuntime: () => hubRuntime,
    fleet,
    onPaseo: rememberPaseo,
  });

  server.handle(getSnapshot, async (_input, context) => {
    rememberPaseo(context.paseo);
    await refreshHubConfig();
    if (hubRuntime) {
      try {
        const snap = (await hubRuntime.rpc.call("getSnapshot", {})) as ReturnType<GoalTrackerEngine["snapshot"]>;
        lastHubSnapshot = snap;
        return snap;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const fallback = lastHubSnapshot ?? {
          selfHostId: "issue-hub",
          selfHostLabel: "Issue Hub",
          hosts: [],
          goals: [],
          liveSessions: {},
          error: null,
        };
        return { ...fallback, error: message };
      }
    }
    const inst = await requireTracker();
    return inst.syncFleet(context.paseo).catch(() => inst.snapshot());
  });

  server.handle(subscribeTracker, async (_input, context) => {
    rememberPaseo(context.paseo);
    await refreshHubConfig();
    if (hubRuntime) {
      const unsub = subscribeHubClientSnapshots(hubRuntime.config, (snap) => {
        void context.push(snap).catch(() => undefined);
      });
      await new Promise<void>((resolve) => {
        if (context.signal.aborted) resolve();
        else context.signal.addEventListener("abort", () => resolve(), { once: true });
      });
      unsub();
      return;
    }
    const inst = await requireTracker();
    const unsub = inst.subscribe((snap) => {
      void context.push(snap).catch(() => undefined);
    });
    void inst.syncFleet(context.paseo).catch(() => undefined);
    await new Promise<void>((resolve) => {
      if (context.signal.aborted) resolve();
      else context.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    unsub();
  });

  server.handle(saveGoal, async (input, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("saveGoal", input)) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).saveGoal(input);
  });

  server.handle(patchGoal, async (patch, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("patchGoal", patch)) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).patchGoal(patch);
  });

  server.handle(archiveGoal, async ({ id, archived }, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("archiveGoal", { id, archived })) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).archiveGoal(id, archived);
  });

  server.handle(removeGoal, async ({ id, cascade }, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("removeGoal", { id, cascade })) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).removeGoal(id, cascade);
  });

  server.handle(bindSession, async (input, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("bindSession", input)) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).bindSession(input);
  });

  server.handle(unbindSession, async ({ goalId, serverId, agentId }, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("unbindSession", { goalId, serverId, agentId })) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).unbindSession(goalId, agentId, serverId);
  });

  server.handle(approveSessionPermission, async ({ serverId, agentId, requestId }, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("approveSessionPermission", { serverId, agentId, requestId })) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).approvePermission(serverId, agentId, requestId);
  });

  server.handle(resumeGoalSession, async ({ goalId, serverId, agentId, prompt }, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("resumeGoalSession", { goalId, serverId, agentId, prompt })) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).resumeSession(goalId, serverId, agentId, prompt);
  });

  server.handle(dispatchGoalSession, async (input, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("dispatchGoalSession", input)) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).dispatchSession(input);
  });

  server.handle(refreshSessions, async (_input, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) {
      await hubRuntime.agent.pushLocalSync(context.paseo).catch(() => undefined);
      return (await hubRuntime.rpc.call("refreshSessions", {})) as ReturnType<GoalTrackerEngine["snapshot"]>;
    }
    return (await requireTracker()).syncFleet(context.paseo);
  });

  server.handle(listGoalTimeline, async ({ goalId, limit, kind }, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("listGoalTimeline", { goalId, limit, kind })) as Awaited<ReturnType<GoalTrackerEngine["listTimeline"]>>;
    return (await requireTracker()).listTimeline(goalId, { limit, kind });
  });

  server.handle(addGoalComment, async (input, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("addGoalComment", input)) as Awaited<ReturnType<GoalTrackerEngine["addComment"]>>;
    return (await requireTracker()).addComment(input);
  });

  server.handle(resolveGoalAttention, async (input, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("resolveGoalAttention", input)) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).resolveAttention(input);
  });

  server.handle(deleteGoalComment, async ({ goalId, entryId }, context) => {
    rememberPaseo(context.paseo);
    if (hubRuntime) return (await hubRuntime.rpc.call("deleteGoalComment", { goalId, entryId })) as ReturnType<GoalTrackerEngine["snapshot"]>;
    return (await requireTracker()).deleteComment(goalId, entryId);
  });

  // ---- Resource Registry, Leases & History RPCs (M1 + M2) ----
  server.handle(getResourceSnapshot, async () => {
    const mgr = await requireResourceManager();
    return mgr.snapshot();
  });

  server.handle(subscribeResources, async (_input, context) => {
    const mgr = await requireResourceManager();
    const unsub = mgr.subscribe((snap) => {
      void context.push(snap).catch(() => undefined);
    });
    await new Promise<void>((resolve) => {
      if (context.signal.aborted) resolve();
      else context.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    unsub();
  });

  server.handle(saveResource, async (input) => {
    const mgr = await requireResourceManager();
    mgr.saveResource(input);
    return mgr.pollProbesAndSample(true);
  });

  server.handle(removeResource, async ({ id }) => {
    const mgr = await requireResourceManager();
    return await mgr.removeResource(id);
  });

  server.handle(refreshResources, async () => {
    const mgr = await requireResourceManager();
    return mgr.pollProbesAndSample(true);
  });

  server.handle(requestResourceLease, async (input) => {
    const mgr = await requireResourceManager();
    return mgr.requestLease(input);
  });

  server.handle(transitionResourceLease, async (input) => {
    const mgr = await requireResourceManager();
    return mgr.transitionLease(input);
  });

  server.handle(resolveResourceProposal, async (input) => {
    const mgr = await requireResourceManager();
    return mgr.resolveProposal(input);
  });

  server.handle(startSpeculativeBranch, async (input) => {
    const mgr = await requireResourceManager();
    return mgr.startSpeculativeBranch(input);
  });

  server.handle(updateSpeculativeBranch, async (input) => {
    const mgr = await requireResourceManager();
    return mgr.updateSpeculativeBranch(input);
  });

  return async () => {
    disposed = true;
    unregisterHooks();
    clearInterval(timer);
    if (hubRuntime) {
      hubRuntime.agent.stop();
      hubRuntime = null;
    }
    await ready.catch(() => undefined);
    await tracker?.dispose();
    if (store) await store.close();
  };
}
