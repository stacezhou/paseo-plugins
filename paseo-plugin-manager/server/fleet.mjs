import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function paseo(args, timeout = 30000) {
  const { stdout } = await run("paseo", [...args, "--json"], {
    timeout, maxBuffer: 8 * 1024 * 1024,
  }).catch(error => {
    if (error.killed) throw new Error("CLI timed out, verify the remote status before retrying");
    if (error.code === "ENOENT") throw new Error("paseo not found in PATH");
    let message;
    try {
      message = JSON.parse(error.stdout).error?.message;
    } catch {
      // Transport errors can be plain text.
    }
    throw new Error(message || error.stderr?.trim().split("\n")[0] || "Paseo CLI failed");
  });
  return JSON.parse(stdout);
}

async function update(host, endpoint, id, check, cli) {
  if (!/^(tcp|wss?):\/\/[^/?#@\s]+$/.test(endpoint)) {
    throw new Error("Provide a direct TCP/WS/WSS endpoint in targets.json");
  }
  const target = ["--host", endpoint];
  const remote = await cli(["daemon", "status", ...target]);
  if (remote.serverId !== host.serverId) throw new Error("Remote serverId mismatch");
  const plugins = await cli(["plugin", "ls", ...target]);
  if (!plugins.some(plugin => plugin.id === id)) return { status: "skipped (not installed)", detail: "" };

  const results = await cli(["plugin", "update", id, check ? "--check" : "--yes", ...target], 660000);
  const result = results.find(item => item.id === id);
  const current = result?.current?.currentRevision ?? result?.plugin?.installation?.currentRevision;
  const next = result?.target?.commit ?? result?.target?.version;
  const detail = [...new Set([current, next].filter(Boolean))].join(" → ");
  switch (result?.outcome) {
    case "current": return { status: "current", detail };
    case "installed-newer": return { status: "skipped (installed version is newer)", detail: "" };
    case "local": return { status: "skipped (local directory)", detail: "" };
    case "updated":
      return { status: "updated", detail: [detail, result.warning].filter(Boolean).join(" · ") };
    case "update":
      if (check) return { status: "update available", detail };
      break;
  }
  throw new Error(result?.error || "Update was not confirmed");
}

export async function runFleet({ self, hosts, targets, id, check, report }, cli = paseo) {
  const seen = new Set([self.serverId]);
  const pending = [];
  for (const host of hosts) {
    if (!host.enabled || host.status !== "online" || !host.serverId) {
      report(host, "skipped", host.enabled ? host.status : "disabled");
    } else if (seen.has(host.serverId)) {
      report(host, "skipped", "self or duplicate");
    } else {
      seen.add(host.serverId);
      pending.push(host);
    }
  }
  const pendingIterator = pending.values();
  async function worker() {
    for (const host of pendingIterator) {
      try {
        const endpoint = targets[host.serverId] ?? host.targetDescription;
        const { status, detail } = await update(host, endpoint, id, check, cli);
        report(host, status, detail);
      } catch (error) {
        report(host, "failed", error.message);
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
}
