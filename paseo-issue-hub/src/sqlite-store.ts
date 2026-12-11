import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  goalSchema,
  goalTimelineEntrySchema,
  remoteObservedComputationSchema,
  type Goal,
  type GoalTimelineEntry,
  type RemoteObservedComputation,
} from "../../paseo-issue/shared/contracts.ts";
import { parseIssueNumber, type GoalStore } from "../../paseo-issue/server/store.ts";

function inferNextIssueNumber(goals: readonly Goal[], persisted = 1): number {
  let maxNum = Math.max(0, persisted - 1);
  for (const goal of goals) {
    const num = parseIssueNumber(goal.identifier);
    if (num > maxNum) maxNum = num;
  }
  return maxNum + 1;
}

/**
 * SQLite-backed implementation of GoalStore using Node's built-in `node:sqlite`.
 * Single-file, WAL-enabled, zero native build dependencies.
 */
export class SqliteIssueStore implements GoalStore {
  private db: DatabaseSync;
  private closed = false;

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
    `);
  }

  async read(): Promise<Goal[]> {
    const rows = this.db
      .prepare("SELECT data FROM issues ORDER BY sort_order ASC")
      .all() as Array<{ data: string }>;
    const goals: Goal[] = [];
    for (const row of rows) {
      const parsed = goalSchema.safeParse(JSON.parse(row.data));
      if (parsed.success) goals.push(parsed.data);
    }
    return goals;
  }

  async readNextIssueNumber(): Promise<number> {
    const row = this.db
      .prepare("SELECT value FROM meta WHERE key = 'nextIssueNumber'")
      .get() as { value?: string } | undefined;
    const persisted = row?.value ? Number(row.value) : 1;
    const goals = await this.read();
    return inferNextIssueNumber(goals, Number.isFinite(persisted) && persisted >= 1 ? persisted : 1);
  }

  async write(goals: Goal[], nextIssueNumber?: number): Promise<void> {
    const persistedNextRow = this.db
      .prepare("SELECT value FROM meta WHERE key = 'nextIssueNumber'")
      .get() as { value?: string } | undefined;
    const currentNext = persistedNextRow?.value ? Number(persistedNextRow.value) : 1;
    const resolvedNext = inferNextIssueNumber(goals, Math.max(currentNext, nextIssueNumber ?? 1));

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM issues");
      const insert = this.db.prepare(
        "INSERT INTO issues (id, sort_order, data, updated_at) VALUES (?, ?, ?, ?)",
      );
      for (let i = 0; i < goals.length; i++) {
        const g = goals[i];
        insert.run(g.id, i, JSON.stringify(g), g.updatedAt);
      }
      this.db
        .prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('nextIssueNumber', ?)")
        .run(String(resolvedNext));
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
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

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
