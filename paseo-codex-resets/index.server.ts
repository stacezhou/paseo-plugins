import type { PluginServerContext } from "@getpaseo/plugin/server";
import { consumeResetRpc, listResetsRpc } from "./shared/contracts.ts";
import { inputSchema } from "./shared/input.ts";
import { createResetService } from "./server/resets.ts";
import { fetchUsage } from "./server/usage.ts";

export default function contribute(server: PluginServerContext) {
  const resets = createResetService();
  server.registerUsageSource({
    id: "codex-reset-credits",
    label: "Codex 重置卡",
    icon: "icon.svg",
    provider: "codex",
    providers: ["codex"],
    input: inputSchema,
    discover: resets.discover,
    fetch: (input) => fetchUsage(inputSchema.parse(input)),
  });
  server.handle(listResetsRpc, () => resets.list());
  server.handle(consumeResetRpc, (input) => resets.consume(input));
  return () => {};
}
