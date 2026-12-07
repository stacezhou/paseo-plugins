import { homedir } from "node:os";
import { join } from "node:path";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  actOnGoal,
  archiveFinishedGoals,
  decideOperation,
  getSnapshot,
  handleDriverAction,
  openStudioSession,
  previewWriteOperation,
  releaseOperation,
  removeGoal,
  removeResource,
  saveGoal,
  saveResource,
  submitOperation,
  subscribeMission,
  updateSettings,
} from "./shared/contracts.ts";
import { DriverRegistry } from "./server/drivers/registry.ts";
import { registerKernelHooks } from "./server/hooks.ts";
import { MissionKernel, type NotificationEvent } from "./server/kernel.ts";
import { createCliRunner, PaseoCliAdapter } from "./server/paseo-client.ts";
import { openKernelStores, type KernelStores } from "./server/store.ts";

const TICK_MS = 10_000;

export default function contribute(server: PluginServerContext) {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  const storeDir = join(home, "mission");
  const driversDir = join(storeDir, "drivers");
  const defaultWorkDir = join(storeDir, "work");
  const studioDir = join(storeDir, "mission-studio");
  const controller = new AbortController();
  const adapter = new PaseoCliAdapter(createCliRunner(home, controller.signal));

  let kernel: MissionKernel | null = null;
  let stores: KernelStores | null = null;
  let disposed = false;
  let timer: ReturnType<typeof setInterval> | null = null;

  const sendNotification = (event: NotificationEvent) => {
    const screenId = event.key.startsWith("acq:") || event.key.startsWith("wrt:") ? "resources" : "goals";
    void server.notifications
      .send({
        title: event.title,
        body: event.body,
        key: event.key,
        open: event.agentId ? { type: "agent", agentId: event.agentId } : { type: "screen", screenId },
      })
      .catch(() => undefined);
  };

  const ready = (async () => {
    const registry = new DriverRegistry();
    const ext = await registry.loadExternalDirectory(driversDir);
    for (const err of ext.errors) {
      console.error(`[paseo-mission] External resource driver load error (${err})`);
    }
    const opened = await openKernelStores(storeDir);
    if (disposed) {
      await opened.close();
      return null;
    }
    stores = opened;
    const instance = new MissionKernel({
      stores: opened,
      adapter,
      registry,
      defaultWorkDir,
      studioDir,
      onNotify: sendNotification,
    });
    await instance.initialize();
    if (disposed) {
      await instance.dispose();
      await opened.close();
      return null;
    }
    kernel = instance;
    return instance;
  })();

  const requireKernel = async (): Promise<MissionKernel> => {
    const inst = kernel ?? (await ready);
    if (!inst) throw new Error("Mission Control 尚未就绪。");
    return inst;
  };

  const runTick = () => {
    if (disposed) return;
    void ready
      .then((inst) => inst?.tick())
      .catch((err) => {
        if (!disposed) console.error(`Mission tick failed: ${err instanceof Error ? err.message : String(err)}`);
      });
  };

  timer = setInterval(runTick, TICK_MS);
  void ready.then((inst) => {
    if (inst && !disposed) runTick();
  });

  const unregisterHooks = registerKernelHooks(server, {
    getKernel: () => ready,
    adapter,
    triggerTick: runTick,
  });

  server.handle(getSnapshot, async (_input, context) => {
    adapter.attachPaseo(context.paseo);
    return (await requireKernel()).snapshot();
  });

  server.handle(subscribeMission, async (_input, context) => {
    adapter.attachPaseo(context.paseo);
    const inst = await requireKernel();
    const unsub = inst.subscribe((snap) => {
      void context.push(snap).catch(() => undefined);
    });
    await new Promise<void>((resolve) => {
      if (context.signal.aborted) resolve();
      else context.signal.addEventListener("abort", () => resolve(), { once: true });
    });
    unsub();
  });

  server.handle(updateSettings, async (patch, context) => {
    adapter.attachPaseo(context.paseo);
    return (await requireKernel()).updateSettings(patch);
  });

  server.handle(saveGoal, async (input, context) => {
    adapter.attachPaseo(context.paseo);
    const snap = await (await requireKernel()).saveGoal(input);
    runTick();
    return snap;
  });

  server.handle(actOnGoal, async ({ id, action, feedback }, context) => {
    adapter.attachPaseo(context.paseo);
    const snap = await (await requireKernel()).actOnGoal(id, action, feedback, context.paseo);
    runTick();
    return snap;
  });

  server.handle(archiveFinishedGoals, async (_input, context) => {
    adapter.attachPaseo(context.paseo);
    return (await requireKernel()).archiveFinishedGoals();
  });

  server.handle(removeGoal, async ({ id }, context) => {
    adapter.attachPaseo(context.paseo);
    const snap = await (await requireKernel()).removeGoal(id);
    runTick();
    return snap;
  });

  server.handle(openStudioSession, async (input, context) => {
    adapter.attachPaseo(context.paseo);
    return (await requireKernel()).openStudioSession(input, context.paseo);
  });

  server.handle(saveResource, async (input, context) => {
    adapter.attachPaseo(context.paseo);
    const snap = await (await requireKernel()).saveResource(input);
    runTick();
    return snap;
  });

  server.handle(removeResource, async ({ id }, context) => {
    adapter.attachPaseo(context.paseo);
    const snap = await (await requireKernel()).removeResource(id);
    runTick();
    return snap;
  });

  server.handle(submitOperation, async (input, context) => {
    adapter.attachPaseo(context.paseo);
    const { snapshot } = await (await requireKernel()).submitOperation(input, context.paseo);
    runTick();
    return snapshot;
  });

  server.handle(decideOperation, async (input, context) => {
    adapter.attachPaseo(context.paseo);
    const snap = await (await requireKernel()).decideOperation({ ...input, decidedBy: "human" }, context.paseo);
    runTick();
    return snap;
  });

  server.handle(releaseOperation, async ({ opId, note }, context) => {
    adapter.attachPaseo(context.paseo);
    const snap = await (await requireKernel()).releaseOperation(opId, note);
    runTick();
    return snap;
  });

  server.handle(previewWriteOperation, async ({ opId }, context) => {
    adapter.attachPaseo(context.paseo);
    return (await requireKernel()).previewWriteOperation(opId);
  });

  server.handle(handleDriverAction, async ({ opId, action, payload }, context) => {
    adapter.attachPaseo(context.paseo);
    return (await requireKernel()).handleDriverAction(opId, action, payload, context.paseo);
  });

  return async () => {
    disposed = true;
    unregisterHooks();
    if (timer) clearInterval(timer);
    controller.abort();
    await ready.catch(() => undefined);
    await kernel?.dispose();
    if (stores) await stores.close();
  };
}
