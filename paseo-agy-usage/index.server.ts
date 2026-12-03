import type { PluginServerContext } from "@getpaseo/plugin/server";
import { discover, discoverSession, fetchUsage } from "./server/usage";
import { inputSchema } from "./shared/input";

export default function contribute(server: PluginServerContext) {
  server.registerUsageSource({
    id: "antigravity-usage",
    label: "Antigravity",
    icon: "icon.svg",
    providers: ["antigravity"],
    input: inputSchema,
    discover: (scope) => (scope.kind === "global" ? discover() : discoverSession(scope)),
    fetch: fetchUsage,
  });

  return () => {};
}
