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
import {
  issueHubHostModeSchema,
  issueHubHostSettings,
  notificationSettings,
  resolveIssueHubHostMode,
  type IssueHubHostSettings,
} from "./shared/settings.ts";
import { FleetBridge, type PaseoApi } from "./server/fleet.ts";
import { registerTrackerHooks } from "./server/hooks.ts";
import { openSqliteIssueStore, type SqliteIssueStore } from "./server/sqlite-store.ts";
import { GoalTrackerEngine } from "./server/tracker.ts";
import { ResourceManagerEngine } from "./server/resource-engine.ts";
import { createPollingTask } from "./server/computation-monitor.ts";
import { createGoalNotifier } from "./server/notifications.ts";

const SYNC_INTERVAL_MS = 12_000;

function readEnvHostMode(): IssueHubHostSettings | null {
  const rawMode = process.env.PASEO_ISSUE_HUB_MODE?.trim().toLowerCase();
  const parsedMode = issueHubHostModeSchema.safeParse(rawMode);
  return parsedMode.success ? { mode: parsedMode.data } : null;
}

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(notificationSettings);
  const hostModeSettings = server.registerSettings(issueHubHostSettings);
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const storeDir = join(home, "paseo-issue");

  const fleet = new FleetBridge();
  let tracker: GoalTrackerEngine | null = null;
  let resourceManager: ResourceManagerEngine | null = null;
  let store: SqliteIssueStore | null = null;
  let cachedPaseo: PaseoApi | null = null;
  let disposed = false;

  const rememberPaseo = (paseo: PaseoApi | undefined) => {
    if (paseo) {
      cachedPaseo = paseo;
      fleet.setLocalPaseo(paseo);
    }
  };

  const applyHostMode = (raw: IssueHubHostSettings | null) => {
    const effective = raw?.mode ? raw : readEnvHostMode() ?? raw;
    const mode = resolveIssueHubHostMode(effective);
    fleet.setLocalOnly(mode === "local");
  };

  const refreshHostMode = async () => {
    if (disposed) return;
    try {
      const current = await hostModeSettings.read();
      applyHostMode(current.status === "ready" ? current.values : null);
    } catch {
      applyHostMode(null);
    }
  };

  const logPollingError = (error: unknown) => {
    console.error(`Issue tracker polling failed: ${error instanceof Error ? error.message : String(error)}`);
  };

  applyHostMode(null);
  void refreshHostMode();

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
      federation: {
        getSelfHostId: () => fleet.getSelfHost().serverId,
        getSelfHostLabel: () => fleet.getSelfHost().label,
        fetchHostAvailableProviders: (serverId) => fleet.fetchHostAvailableProviders(serverId),
        publishLocalHostTelemetry: (telemetry) => fleet.publishLocalHostTelemetry(telemetry),
        fetchRemoteHostTelemetry: (serverId) => fleet.fetchRemoteHostTelemetry(serverId),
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
    await refreshHostMode();
    if (!disposed && tracker && cachedPaseo) await tracker.syncFleet(cachedPaseo);
  }, logPollingError);
  const pollComputations = createPollingTask(async () => {
    if (!disposed && tracker) await tracker.pollComputations();
  }, logPollingError);
  const pollResources = createPollingTask(async () => {
    if (disposed || !resourceManager) return;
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
    fleet,
    onPaseo: rememberPaseo,
  });

  server.handle(getSnapshot, async (_input, context) => {
    rememberPaseo(context.paseo);
    await refreshHostMode();
    const inst = await requireTracker();
    return inst.syncFleet(context.paseo).catch(() => inst.snapshot());
  });

  server.handle(subscribeTracker, async (_input, context) => {
    rememberPaseo(context.paseo);
    await refreshHostMode();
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
    return (await requireTracker()).saveGoal(input);
  });

  server.handle(patchGoal, async (patch, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).patchGoal(patch);
  });

  server.handle(archiveGoal, async ({ id, archived }, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).archiveGoal(id, archived);
  });

  server.handle(removeGoal, async ({ id, cascade }, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).removeGoal(id, cascade);
  });

  server.handle(bindSession, async (input, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).bindSession(input);
  });

  server.handle(unbindSession, async ({ goalId, serverId, agentId }, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).unbindSession(goalId, agentId, serverId);
  });

  server.handle(approveSessionPermission, async ({ serverId, agentId, requestId }, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).approvePermission(serverId, agentId, requestId);
  });

  server.handle(resumeGoalSession, async ({ goalId, serverId, agentId, prompt }, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).resumeSession(goalId, serverId, agentId, prompt);
  });

  server.handle(dispatchGoalSession, async (input, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).dispatchSession(input);
  });

  server.handle(refreshSessions, async (_input, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).syncFleet(context.paseo);
  });

  server.handle(listGoalTimeline, async ({ goalId, limit, kind }, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).listTimeline(goalId, { limit, kind });
  });

  server.handle(addGoalComment, async (input, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).addComment(input);
  });

  server.handle(resolveGoalAttention, async (input, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).resolveAttention(input);
  });

  server.handle(deleteGoalComment, async ({ goalId, entryId }, context) => {
    rememberPaseo(context.paseo);
    return (await requireTracker()).deleteComment(goalId, entryId);
  });

  // ---- Resource Registry, Leases, History & Speculative Exploration RPCs ----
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
    await ready.catch(() => undefined);
    await tracker?.dispose();
    if (store) await store.close();
  };
}
