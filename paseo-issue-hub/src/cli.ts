#!/usr/bin/env node
import { join, resolve } from "node:path";
import { SqliteIssueStore } from "./sqlite-store.ts";
import { createIssueHubServer } from "./server.ts";

const password = process.env.PASEO_ISSUE_HUB_PASSWORD?.trim();
if (!password) {
  console.error("Error: PASEO_ISSUE_HUB_PASSWORD environment variable is required.");
  process.exit(1);
}

const port = Number(process.env.PORT ?? "8787");
const host = process.env.HOST ?? "0.0.0.0";
const dataDir = resolve(process.env.DATA_DIR ?? "./data");
const dbPath = join(dataDir, "issues.sqlite");

const store = new SqliteIssueStore(dbPath);
const hub = await createIssueHubServer({
  store,
  password,
  hubId: process.env.PASEO_ISSUE_HUB_ID?.trim() || "issue-hub",
  hubLabel: process.env.PASEO_ISSUE_HUB_LABEL?.trim() || "Issue Hub",
});

const bound = await hub.listen(port, host);
console.log(`[paseo-issue-hub] listening on http://${bound.host}:${bound.port}`);
console.log(`[paseo-issue-hub] standalone Web UI: http://${bound.host === "0.0.0.0" ? "localhost" : bound.host}:${bound.port}/`);
console.log(`[paseo-issue-hub] sqlite database: ${dbPath}`);

let shuttingDown = false;
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[paseo-issue-hub] received ${signal}, shutting down...`);
  await hub.close();
  process.exit(0);
}

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
