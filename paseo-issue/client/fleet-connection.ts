import type { PluginClientContext } from "@getpaseo/plugin/client";
import { getSnapshot, subscribeTracker, type TrackerSnapshot } from "../shared/contracts.ts";
import type { FleetStore } from "./fleet-store.ts";

export function connectFleetTracker(
  client: Pick<PluginClientContext, "paseo" | "rpc" | "subscribe">,
  store: FleetStore,
  onSnapshot: (snapshot: TrackerSnapshot) => void,
): () => void {
  let stopped = false;
  let registration: ReturnType<FleetStore["register"]> | undefined;
  let latest: TrackerSnapshot | null = null;
  let revision = 0;
  let error: unknown;
  const identify = (hostId: string, label: string) => {
    if (stopped || registration) return;
    registration = store.register(hostId, label, client);
    if (latest) registration.update(latest);
    if (error) registration.fail(error);
  };
  const fail = (cause: unknown) => {
    if (stopped) return;
    error = cause;
    registration?.fail(cause);
  };
  const apply = (snapshot: TrackerSnapshot) => {
    if (stopped) return;
    latest = snapshot;
    error = null;
    onSnapshot(snapshot);
    // A snapshot can identify its installation even while host discovery is pending or fails.
    if (snapshot.selfHostId !== "local") identify(snapshot.selfHostId, snapshot.selfHostLabel);
    registration?.update(snapshot);
  };

  void client.paseo.hosts.list().then(({ self }) => identify(self.serverId, self.label)).catch(fail);
  // Do not serialize goal loading behind a separate host-directory request.
  void client.rpc(getSnapshot, {}).then((snapshot) => {
    if (revision === 0) apply(snapshot);
  }).catch(fail);
  const subscription = client.subscribe(subscribeTracker, {}, (snapshot) => {
    revision += 1;
    apply(snapshot);
  }, { onClosed: ({ error }) => fail(error ?? new Error("目标订阅已断开")) });
  void subscription.ready.catch(fail);

  return () => {
    stopped = true;
    subscription();
    registration?.dispose();
  };
}
