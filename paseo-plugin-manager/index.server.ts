import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { startRpc, statusRpc, type Snapshot } from "./shared/contracts";
import { runFleet } from "./server/fleet.mjs";

async function readTargets() {
  const home = process.env.PASEO_HOME || join(homedir(), ".paseo");
  try {
    const json = await readFile(join(home, "paseo-plugin-manager", "targets.json"), "utf8");
    return z.record(z.string(), z.string()).parse(JSON.parse(json));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error("无法读取或解析 paseo-plugin-manager/targets.json");
  }
}

export default function contribute(server: PluginServerContext) {
  let job: Snapshot = { id: "", check: true, running: false, total: 0, error: "", rows: [] };
  server.handle(statusRpc, () => job);
  server.handle(startRpc, ({ id, check }, { paseo }) => {
    if (job.running) throw new Error("已有任务正在执行");
    job = { id, check, running: true, total: 0, error: "", rows: [] };
    // Keep long-running CLI calls independent of the lifetime of the screen.
    void Promise.all([paseo.hosts.list(), readTargets()]).then(async ([directory, targets]) => {
      const { self, hosts } = directory;
      job.total = hosts.length;
      if (!hosts.length) throw new Error("此主机尚未注册其他主机。请在此主机运行 paseo host ls 核对。");
      await runFleet({
        self, hosts, targets, id, check,
        report(host: typeof hosts[number], status: string, detail = "") {
          job.rows.push({ label: host.label || host.serverId || host.registrationId, status, detail });
        },
      });
    }).catch(error => {
      job.error = error.message;
    }).finally(() => {
      job.running = false;
    });
    return job;
  });
  return () => {};
}
