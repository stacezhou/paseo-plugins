#!/usr/bin/env node
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { paseo, runFleet } from "../paseo-plugin-manager/server/fleet.mjs";

const usage = "Usage: node scripts/update-plugin.mjs <plugin-id> [--check] [--targets targets.json]";

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { check: { type: "boolean" }, targets: { type: "string" }, help: { type: "boolean" } },
  });
  if (values.help) return console.log(usage);
  const [id] = positionals;
  if (positionals.length !== 1 || !id || id.startsWith("-")) throw new Error(usage);
  const targets = values.targets ? JSON.parse(await readFile(values.targets, "utf8")) : {};
  if (!targets || typeof targets !== "object" || Array.isArray(targets)) throw new Error("Expected a serverId to endpoint map");
  const self = await paseo(["daemon", "status"]);
  if (!self.serverId) throw new Error("Cannot identify the source daemon");
  const hosts = await paseo(["host", "ls"]);
  if (!hosts.length) throw new Error("No registered hosts on " + self.serverId);

  const counts = new Map();
  function report(host, status, detail = "") {
    if (status === "failed") process.exitCode = 1;
    counts.set(status, (counts.get(status) ?? 0) + 1);
    console.log([host.label || host.serverId || host.registrationId, status, detail].filter(Boolean).join(" "));
  }
  console.log(values.check ? "Checking" : "Updating", id, "from", self.serverId);
  await runFleet({ self, hosts, targets, id, check: values.check, report });
  console.log([...counts].map(([status, count]) => status + ": " + count).join(", "));
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
