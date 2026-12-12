import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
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
      message = JSON.parse(error.stdout?.trim() || error.stderr).error?.message;
    } catch {
      // Transport errors can be plain text.
    }
    throw new Error(message || error.stderr?.trim().split("\n")[0] || "Paseo CLI failed");
  });
  return JSON.parse(stdout);
}

async function directUpdate(host, endpoint, id, check, cli) {
  if (!/^(tcp|wss?):\/\/[^/?#@\s]+$/.test(endpoint)) {
    throw new Error("地址映射需要使用 tcp://、ws:// 或 wss://");
  }
  const target = ["--host", endpoint];
  const remote = await cli(["daemon", "status", ...target]);
  if (remote.serverId !== host.serverId) throw new Error("Remote serverId mismatch");
  const plugins = await cli(["plugin", "ls", ...target]);
  if (!plugins.some(plugin => plugin.id === id)) return { status: "skipped (not installed)", detail: "" };

  const results = await cli(["plugin", "update", id, check ? "--check" : "--yes", ...target], 660000);
  const result = results.find(item => item.id === id);
  return describe(result, check);
}

// Only the local session to A may receive A's ephemeral credential. The SDK
// opens a separate session to the destination using the saved host route.
export function originOptions({ home, listen, serverId, pid }) {
  const via = listen.replace(/^0\.0\.0\.0:/, "127.0.0.1:").replace(/^\[::\]:/, "[::1]:");
  async function localCredential(endpoint) {
    if (!home || !pid || !serverId || endpoint !== via) return null;
    if (!/^(?:(?:127\.0\.0\.1|localhost|\[::1\]):\d+$|unix:\/\/\/|pipe:\/\/)/.test(via)) return null;
    try {
      const lock = JSON.parse(await readFile(join(home, "paseo.pid"), "utf8"));
      if (lock.pid !== pid || lock.serverId !== serverId || lock.listen !== listen) return null;
      const token = (await readFile(join(home, "local-credential"), "utf8")).trim();
      return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
    } catch {
      return null;
    }
  }
  return { via, localCredential };
}

async function openRoute(self, serverId) {
  const { createLeanHostClient, createHostTransportFactory } = await import("@getpaseo/client/node");
  const origin = self.listen ? self : await paseo(["daemon", "status"]);
  if (origin.serverId !== self.serverId || !origin.listen) {
    throw new Error("无法确认管理主机，请检查本机 Paseo CLI 和 PASEO_HOME");
  }
  const { via, localCredential } = originOptions(origin);
  const transportFactory = createHostTransportFactory({ via, serverId }, undefined, {
    localCredential,
    connectTimeoutMs: 15000,
  });
  return createLeanHostClient(via, {
    clientId: crypto.randomUUID(), transportFactory, reconnect: { enabled: false },
    connectTimeoutMs: 30000,
  });
}

async function routedUpdate(self, host, id, check, open) {
  const client = await open(self, host.serverId);
  try {
    await client.connect();
    if (client.getLastServerInfoMessage()?.serverId !== host.serverId) {
      throw new Error("Remote serverId mismatch");
    }
    const plugins = await client.listPlugins();
    if (!plugins.some(plugin => plugin.id === id)) return { status: "skipped (not installed)", detail: "" };
    const previews = await client.previewPluginUpdates({ pluginId: id });
    const preview = previews.find(item => item.id === id);
    if (check || preview?.outcome !== "update" || !preview.proposal) return describe(preview, check);
    const results = await client.applyPluginUpdates([preview.proposal]);
    return describe(results.find(item => item.id === id), false);
  } finally {
    await client.close();
  }
}

function describe(result, check) {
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

export async function runFleet({ self, hosts, targets, id, check, report }, cli = paseo, open = openRoute) {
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
        const endpoint = targets[host.serverId];
        const { status, detail } = endpoint == null
          ? await routedUpdate(self, host, id, check, open)
          : await directUpdate(host, endpoint, id, check, cli);
        report(host, status, detail);
      } catch (error) {
        report(host, "failed", error.message);
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
}
