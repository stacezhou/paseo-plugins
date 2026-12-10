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
import { FleetBridge, type PaseoApi } from "./server/fleet.ts";
import { registerTrackerHooks } from "./server/hooks.ts";
import { openGoalStore, type GoalStore } from "./server/store.ts";
import { GoalTrackerEngine } from "./server/tracker.ts";
import { createPollingTask } from "./server/computation-monitor.ts";
import { createGoalNotifier } from "./server/notifications.ts";
import { notificationSettings } from "./shared/settings.ts";

const SYNC_INTERVAL_MS = 12_000;

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(notificationSettings);
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const storeDir = join(home, "paseo-goal");

  const fleet = new FleetBridge();
  let tracker: GoalTrackerEngine | null = null;
  let store: GoalStore | null = null;
  let cachedPaseo: PaseoApi | null = null;
  let disposed = false;

  const rememberPaseo = (paseo: PaseoApi | undefined) => {
    if (paseo) {
      cachedPaseo = paseo;
      fleet.setLocalPaseo(paseo);
    }
  };

  const ready = (async () => {
    const opened = await openGoalStore(storeDir);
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
    return engine;
  })();

  const requireTracker = async (): Promise<GoalTrackerEngine> => {
    const inst = tracker ?? (await ready);
    if (!inst) throw new Error("目标追踪尚未就绪。");
    return inst;
  };

  const logPollingError = (error: unknown) => {
    console.error(`Goal tracker polling failed: ${error instanceof Error ? error.message : String(error)}`);
  };
  const syncFleet = createPollingTask(async () => {
    if (!disposed && tracker && cachedPaseo) await tracker.syncFleet(cachedPaseo);
  }, logPollingError);
  const pollComputations = createPollingTask(async () => {
    if (!disposed && tracker) await tracker.pollComputations();
  }, logPollingError);
  const timer = setInterval(() => {
    syncFleet();
    pollComputations();
  }, SYNC_INTERVAL_MS);

  const unregisterHooks = registerTrackerHooks(server, {
    getTracker: () => ready,
    fleet,
    onPaseo: rememberPaseo,
  });

  server.handle(getSnapshot, async (_input, context) => {
    rememberPaseo(context.paseo);
    const inst = await requireTracker();
    return inst.syncFleet(context.paseo).catch(() => inst.snapshot());
  });

  server.handle(subscribeTracker, async (_input, context) => {
    rememberPaseo(context.paseo);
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

  return async () => {
    disposed = true;
    unregisterHooks();
    clearInterval(timer);
    await ready.catch(() => undefined);
    await tracker?.dispose();
    if (store) await store.close();
  };
}
