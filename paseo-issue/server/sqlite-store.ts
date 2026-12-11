import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  goalSchema,
  goalTimelineEntrySchema,
  remoteObservedComputationSchema,
  type Goal,
  type GoalTimelineEntry,
  type RemoteObservedComputation,
} from "../shared/contracts.ts";
import {
  resourceActivityEntrySchema,
  resourceDefinitionSchema,
  resourceLeaseSchema,
  resourceProposalSchema,
  resourceSampleSchema,
  speculativeBranchSchema,
  type ResourceActivityEntry,
  type ResourceDefinition,
  type ResourceLease,
  type ResourceProposal,
  type ResourceSample,
  type SpeculativeBranch,
} from "../shared/resources.ts";
import { parseIssueNumber, type GoalStore } from "./store.ts";

const legacyGoalsFileSchema = z.object({
  version: z.literal(2).default(2),
  nextIssueNumber: z.number().int().min(1).default(1),
  goals: z.array(goalSchema).default([]),
});

const legacyRemoteComputationsSchema = z.object({
  version: z.literal(1).default(1),
  tasks: z.array(remoteObservedComputationSchema).default([]),
});

function inferNextIssueNumber(goals: readonly Goal[], persisted = 1): number {
  let maxNum = Math.max(0, persisted - 1);
  for (const goal of goals) {
    const num = parseIssueNumber(goal.identifier);
    if (num > maxNum) maxNum = num;
  }
  return maxNum + 1;
}

function legacyTimelineFileName(goalId: string): string {
  if (/^[a-zA-Z0-9_-]{1,120}$/.test(goalId)) return `${goalId}.jsonl`;
  return `h-${createHash("sha256").update(goalId).digest("hex")}.jsonl`;
}

/**
 * SQLite-backed implementation of GoalStore using Node's built-in `node:sqlite`.
 * Shared by both local mode (`paseo-issue`) and central mode (`paseo-issue-hub`).
 * Uses WAL mode and incremental row-level UPSERT/DELETE to avoid full-table rewrites.
 */
export class SqliteIssueStore implements GoalStore {
  private db: DatabaseSync;
  private closed = false;
  private cachedRows = new Map<string, { order: number; json: string }>();
  private cacheHydrated = false;
  private cachedNextIssueNumber: number | null = null;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS issues (
        id TEXT PRIMARY KEY,
        sort_order INTEGER NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS issue_timeline (
        issue_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        entry_id TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (issue_id, entry_id)
      );
      CREATE INDEX IF NOT EXISTS idx_issue_timeline_order ON issue_timeline (issue_id, seq);

      CREATE TABLE IF NOT EXISTS remote_computations (
        task_key TEXT PRIMARY KEY,
        data TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS resources (
        id TEXT PRIMARY KEY,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS resource_leases (
        id TEXT PRIMARY KEY,
        resource_id TEXT NOT NULL,
        issue_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_resource_leases_res_status ON resource_leases (resource_id, status);
      CREATE INDEX IF NOT EXISTS idx_resource_leases_issue ON resource_leases (issue_id);

      CREATE TABLE IF NOT EXISTS resource_samples (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        resource_id TEXT NOT NULL,
        ts TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_resource_samples_res_ts ON resource_samples (resource_id, ts);

      CREATE TABLE IF NOT EXISTS resource_proposals (
        id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_resource_proposals_status ON resource_proposals (status);

      CREATE TABLE IF NOT EXISTS speculative_branches (
        id TEXT PRIMARY KEY,
        issue_id TEXT NOT NULL,
        status TEXT NOT NULL,
        data TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_speculative_branches_issue ON speculative_branches (issue_id);

      CREATE TABLE IF NOT EXISTS resource_activity (
        id TEXT PRIMARY KEY,
        resource_id TEXT NOT NULL,
        at TEXT NOT NULL,
        data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_resource_activity_res_at ON resource_activity (resource_id, at);
    `);
  }

  getMeta(key: string): string | null {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(key) as { value?: string } | undefined;
    return typeof row?.value === "string" ? row.value : null;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
  }

  private hydrateCacheIfNeeded(): void {
    if (this.cacheHydrated) return;
    const rows = this.db
      .prepare("SELECT id, sort_order, data FROM issues ORDER BY sort_order ASC")
      .all() as Array<{ id: string; sort_order: number; data: string }>;
    this.cachedRows.clear();
    for (const row of rows) {
      this.cachedRows.set(row.id, { order: Number(row.sort_order), json: row.data });
    }
    this.cacheHydrated = true;
  }

  async read(): Promise<Goal[]> {
    const rows = this.db
      .prepare("SELECT id, sort_order, data FROM issues ORDER BY sort_order ASC")
      .all() as Array<{ id: string; sort_order: number; data: string }>;
    this.cachedRows.clear();
    const goals: Goal[] = [];
    for (const row of rows) {
      this.cachedRows.set(row.id, { order: Number(row.sort_order), json: row.data });
      const parsed = goalSchema.safeParse(JSON.parse(row.data));
      if (parsed.success) goals.push(parsed.data);
    }
    this.cacheHydrated = true;
    return goals;
  }

  async readNextIssueNumber(): Promise<number> {
    const raw = this.getMeta("nextIssueNumber");
    const persisted = raw ? Number(raw) : 1;
    const goals = await this.read();
    const resolved = inferNextIssueNumber(goals, Number.isFinite(persisted) && persisted >= 1 ? persisted : 1);
    this.cachedNextIssueNumber = resolved;
    return resolved;
  }

  async write(goals: Goal[], nextIssueNumber?: number): Promise<void> {
    this.hydrateCacheIfNeeded();

    const currentNext = this.cachedNextIssueNumber ?? (() => {
      const raw = this.getMeta("nextIssueNumber");
      return raw && Number.isFinite(Number(raw)) ? Number(raw) : 1;
    })();
    const resolvedNext = inferNextIssueNumber(goals, Math.max(currentNext, nextIssueNumber ?? 1));

    const nextIds = new Set<string>();
    const toUpsert: Array<{ id: string; order: number; json: string; updatedAt: string }> = [];
    for (let i = 0; i < goals.length; i++) {
      const g = goals[i];
      nextIds.add(g.id);
      const json = JSON.stringify(g);
      const prev = this.cachedRows.get(g.id);
      if (!prev || prev.order !== i || prev.json !== json) {
        toUpsert.push({ id: g.id, order: i, json, updatedAt: g.updatedAt });
      }
    }

    const toDelete: string[] = [];
    for (const id of this.cachedRows.keys()) {
      if (!nextIds.has(id)) toDelete.push(id);
    }

    const nextNumberChanged = resolvedNext !== this.cachedNextIssueNumber;
    if (toUpsert.length === 0 && toDelete.length === 0 && !nextNumberChanged) {
      return;
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (toDelete.length > 0) {
        const delStmt = this.db.prepare("DELETE FROM issues WHERE id = ?");
        for (const id of toDelete) {
          delStmt.run(id);
        }
      }
      if (toUpsert.length > 0) {
        const upsertStmt = this.db.prepare(
          "INSERT OR REPLACE INTO issues (id, sort_order, data, updated_at) VALUES (?, ?, ?, ?)",
        );
        for (const row of toUpsert) {
          upsertStmt.run(row.id, row.order, row.json, row.updatedAt);
        }
      }
      if (nextNumberChanged) {
        this.db
          .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('nextIssueNumber', ?)")
          .run(String(resolvedNext));
      }
      this.db.exec("COMMIT");

      for (const id of toDelete) this.cachedRows.delete(id);
      for (const row of toUpsert) {
        this.cachedRows.set(row.id, { order: row.order, json: row.json });
      }
      this.cachedNextIssueNumber = resolvedNext;
    } catch (err) {
      this.db.exec("ROLLBACK");
      this.cacheHydrated = false;
      throw err;
    }
  }

  async readRemoteComputations(): Promise<RemoteObservedComputation[]> {
    const rows = this.db
      .prepare("SELECT data FROM remote_computations")
      .all() as Array<{ data: string }>;
    const tasks: RemoteObservedComputation[] = [];
    for (const row of rows) {
      const parsed = remoteObservedComputationSchema.safeParse(JSON.parse(row.data));
      if (parsed.success) tasks.push(parsed.data);
    }
    return tasks;
  }

  async writeRemoteComputations(tasks: RemoteObservedComputation[]): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM remote_computations");
      const insert = this.db.prepare(
        "INSERT INTO remote_computations (task_key, data) VALUES (?, ?)",
      );
      for (const task of tasks) {
        const key = `${task.goalId}:${task.serverId}:${task.agentId}:${task.id}`;
        insert.run(key, JSON.stringify(task));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async readTimeline(goalId: string): Promise<GoalTimelineEntry[]> {
    const rows = this.db
      .prepare("SELECT data FROM issue_timeline WHERE issue_id = ? ORDER BY seq ASC")
      .all(goalId) as Array<{ data: string }>;
    const entries: GoalTimelineEntry[] = [];
    for (const row of rows) {
      const parsed = goalTimelineEntrySchema.safeParse(JSON.parse(row.data));
      if (parsed.success) entries.push(parsed.data);
    }
    return entries;
  }

  async appendTimeline(goalId: string, entries: readonly GoalTimelineEntry[]): Promise<void> {
    if (entries.length === 0) return;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const row = this.db
        .prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM issue_timeline WHERE issue_id = ?")
        .get(goalId) as { maxSeq: number };
      let seq = Number(row.maxSeq) || 0;
      const insert = this.db.prepare(
        "INSERT OR REPLACE INTO issue_timeline (issue_id, seq, entry_id, data) VALUES (?, ?, ?, ?)",
      );
      for (const entry of entries) {
        seq += 1;
        insert.run(goalId, seq, entry.id, JSON.stringify(entry));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async writeTimeline(goalId: string, entries: readonly GoalTimelineEntry[]): Promise<void> {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM issue_timeline WHERE issue_id = ?").run(goalId);
      const insert = this.db.prepare(
        "INSERT INTO issue_timeline (issue_id, seq, entry_id, data) VALUES (?, ?, ?, ?)",
      );
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        insert.run(goalId, i + 1, entry.id, JSON.stringify(entry));
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  async deleteTimeline(goalId: string): Promise<void> {
    this.db.prepare("DELETE FROM issue_timeline WHERE issue_id = ?").run(goalId);
  }

  // ---- Resource Registry, Leases & History Samples (M1 + M2) ----

  listResources(): ResourceDefinition[] {
    const rows = this.db
      .prepare("SELECT data FROM resources ORDER BY updated_at ASC")
      .all() as Array<{ data: string }>;
    const out: ResourceDefinition[] = [];
    for (const row of rows) {
      try {
        const parsed = resourceDefinitionSchema.safeParse(JSON.parse(row.data));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore corrupt row
      }
    }
    return out;
  }

  upsertResource(resource: ResourceDefinition): void {
    this.db
      .prepare("INSERT OR REPLACE INTO resources (id, data, updated_at) VALUES (?, ?, ?)")
      .run(resource.id, JSON.stringify(resource), resource.updatedAt);
  }

  deleteResource(id: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM resources WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM resource_leases WHERE resource_id = ?").run(id);
      this.db.prepare("DELETE FROM resource_samples WHERE resource_id = ?").run(id);
      this.db.prepare("DELETE FROM resource_activity WHERE resource_id = ?").run(id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  listResourceLeases(): ResourceLease[] {
    const rows = this.db
      .prepare("SELECT data FROM resource_leases ORDER BY updated_at ASC")
      .all() as Array<{ data: string }>;
    const out: ResourceLease[] = [];
    for (const row of rows) {
      try {
        const parsed = resourceLeaseSchema.safeParse(JSON.parse(row.data));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore corrupt row
      }
    }
    return out;
  }

  upsertResourceLease(lease: ResourceLease): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO resource_leases (id, resource_id, issue_id, status, data, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(lease.id, lease.resourceId, lease.issueId, lease.status, JSON.stringify(lease), lease.updatedAt);
  }

  appendResourceSample(sample: ResourceSample): void {
    this.db
      .prepare("INSERT INTO resource_samples (resource_id, ts, data) VALUES (?, ?, ?)")
      .run(sample.resourceId, sample.ts, JSON.stringify(sample));
  }

  listResourceSamples(sinceIso: string, limit = 2000): ResourceSample[] {
    const rows = this.db
      .prepare("SELECT data FROM resource_samples WHERE ts >= ? ORDER BY ts ASC LIMIT ?")
      .all(sinceIso, limit) as Array<{ data: string }>;
    const out: ResourceSample[] = [];
    for (const row of rows) {
      try {
        const parsed = resourceSampleSchema.safeParse(JSON.parse(row.data));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore corrupt row
      }
    }
    return out;
  }

  pruneResourceSamples(beforeIso: string): void {
    this.db.prepare("DELETE FROM resource_samples WHERE ts < ?").run(beforeIso);
  }

  listResourceProposals(): ResourceProposal[] {
    const rows = this.db
      .prepare("SELECT data FROM resource_proposals ORDER BY updated_at DESC LIMIT 200")
      .all() as Array<{ data: string }>;
    const out: ResourceProposal[] = [];
    for (const row of rows) {
      try {
        const parsed = resourceProposalSchema.safeParse(JSON.parse(row.data));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore corrupt row
      }
    }
    return out;
  }

  upsertResourceProposal(proposal: ResourceProposal): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO resource_proposals (id, dedupe_key, status, data, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(proposal.id, proposal.dedupeKey, proposal.status, JSON.stringify(proposal), proposal.updatedAt);
  }

  listSpeculativeBranches(): SpeculativeBranch[] {
    const rows = this.db
      .prepare("SELECT data FROM speculative_branches ORDER BY updated_at DESC LIMIT 200")
      .all() as Array<{ data: string }>;
    const out: SpeculativeBranch[] = [];
    for (const row of rows) {
      try {
        const parsed = speculativeBranchSchema.safeParse(JSON.parse(row.data));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore corrupt row
      }
    }
    return out;
  }

  upsertSpeculativeBranch(branch: SpeculativeBranch): void {
    this.db
      .prepare(
        "INSERT OR REPLACE INTO speculative_branches (id, issue_id, status, data, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(branch.id, branch.issueId, branch.status, JSON.stringify(branch), branch.updatedAt);
  }

  appendResourceActivity(entry: ResourceActivityEntry): void {
    this.db
      .prepare("INSERT OR REPLACE INTO resource_activity (id, resource_id, at, data) VALUES (?, ?, ?, ?)")
      .run(entry.id, entry.resourceId, entry.at, JSON.stringify(entry));
  }

  listResourceActivities(limit = 300): ResourceActivityEntry[] {
    const rows = this.db
      .prepare("SELECT data FROM resource_activity ORDER BY at DESC LIMIT ?")
      .all(limit) as Array<{ data: string }>;
    const out: ResourceActivityEntry[] = [];
    for (const row of rows) {
      try {
        const parsed = resourceActivityEntrySchema.safeParse(JSON.parse(row.data));
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore corrupt row
      }
    }
    return out;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

async function importLegacyJsonDir(store: SqliteIssueStore, legacyDir: string): Promise<boolean> {
  const goalsPath = join(legacyDir, "goals.json");
  if (!existsSync(goalsPath)) return false;

  try {
    const raw = JSON.parse(await readFile(goalsPath, "utf8"));
    const parsed = legacyGoalsFileSchema.safeParse(raw);
    if (!parsed.success) return false;

    await store.write(parsed.data.goals, parsed.data.nextIssueNumber);

    const timelineDir = join(legacyDir, "timeline");
    for (const goal of parsed.data.goals) {
      const tlPath = join(timelineDir, legacyTimelineFileName(goal.id));
      if (!existsSync(tlPath)) continue;
      const text = await readFile(tlPath, "utf8").catch(() => "");
      const entries: GoalTimelineEntry[] = [];
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const entry = goalTimelineEntrySchema.safeParse(JSON.parse(trimmed));
          if (entry.success) entries.push(entry.data);
        } catch {
          // Skip corrupt line
        }
      }
      if (entries.length > 0) {
        await store.writeTimeline(goal.id, entries);
      }
    }

    const remoteCompPath = join(legacyDir, "remote-computations.json");
    if (existsSync(remoteCompPath)) {
      const compRaw = JSON.parse(await readFile(remoteCompPath, "utf8"));
      const compParsed = legacyRemoteComputationsSchema.safeParse(compRaw);
      if (compParsed.success && compParsed.data.tasks.length > 0) {
        await store.writeRemoteComputations(compParsed.data.tasks);
      }
    }

    store.setMeta("migratedFromLegacyJson", `${legacyDir}@${new Date().toISOString()}`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Opens `<directory>/issues.sqlite` and performs a one-time non-destructive import
 * from legacy `goals.json` + `timeline/*.jsonl` if the database is empty.
 */
export async function openSqliteIssueStore(directory: string): Promise<SqliteIssueStore> {
  mkdirSync(directory, { recursive: true });
  const dbPath = join(directory, "issues.sqlite");
  const store = new SqliteIssueStore(dbPath);

  const existing = await store.read();
  if (existing.length === 0 && !store.getMeta("migratedFromLegacyJson")) {
    const importedDirect = await importLegacyJsonDir(store, directory);
    if (!importedDirect && basename(directory) === "paseo-issue") {
      const legacySibling = join(dirname(directory), "paseo-goal");
      await importLegacyJsonDir(store, legacySibling);
    }
  }

  return store;
}
