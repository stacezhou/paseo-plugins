import { createHash, randomUUID } from "node:crypto";
import { appendFile, mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  goalSchema,
  goalTimelineEntrySchema,
  remoteObservedComputationSchema,
  type Goal,
  type GoalTimelineEntry,
  type RemoteObservedComputation,
} from "../shared/contracts.ts";

export interface GoalStore {
  read(): Promise<Goal[]>;
  write(goals: Goal[], nextIssueNumber?: number): Promise<void>;
  readNextIssueNumber?(): Promise<number>;
  readRemoteComputations?(): Promise<RemoteObservedComputation[]>;
  writeRemoteComputations?(tasks: RemoteObservedComputation[]): Promise<void>;
  readTimeline?(goalId: string): Promise<GoalTimelineEntry[]>;
  appendTimeline?(goalId: string, entries: readonly GoalTimelineEntry[]): Promise<void>;
  writeTimeline?(goalId: string, entries: readonly GoalTimelineEntry[]): Promise<void>;
  deleteTimeline?(goalId: string): Promise<void>;
  close(): Promise<void>;
}

const goalsFileSchema = z.object({
  version: z.literal(2).default(2),
  nextIssueNumber: z.number().int().min(1).default(1),
  goals: z.array(goalSchema).default([]),
});

export function parseIssueNumber(identifier: string | undefined | null): number {
  if (!identifier) return 0;
  const match = /^G-(\d+)$/i.exec(identifier.trim());
  return match ? Number(match[1]) : 0;
}

function inferNextIssueNumber(goals: readonly Goal[], persisted = 1): number {
  let maxNum = Math.max(0, persisted - 1);
  for (const goal of goals) {
    const num = parseIssueNumber(goal.identifier);
    if (num > maxNum) maxNum = num;
  }
  return maxNum + 1;
}

function timelineFileName(goalId: string): string {
  if (/^[a-zA-Z0-9_-]{1,120}$/.test(goalId)) return `${goalId}.jsonl`;
  return `h-${createHash("sha256").update(goalId).digest("hex")}.jsonl`;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function acquireLock(lockPath: string): Promise<() => Promise<void>> {
  const token = `${process.pid}:${randomUUID()}`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, token }), "utf8");
      await handle.close();
      return async () => {
        try {
          const current = JSON.parse(await readFile(lockPath, "utf8")) as { token?: string };
          if (current.token === token) await unlink(lockPath);
        } catch {
          // Lock already removed.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      try {
        const existing = JSON.parse(await readFile(lockPath, "utf8")) as { pid?: number };
        if (typeof existing.pid === "number" && isProcessAlive(existing.pid)) {
          throw new Error(`Another Paseo Goal owner (PID ${existing.pid}) holds ${lockPath}.`);
        }
        await unlink(lockPath);
      } catch (inner) {
        if (inner instanceof Error && inner.message.includes("Another Paseo Goal owner")) throw inner;
        if ((inner as NodeJS.ErrnoException)?.code !== "ENOENT") {
          await unlink(lockPath).catch(() => undefined);
        }
      }
    }
  }
  throw new Error(`Could not acquire store lock at ${lockPath}.`);
}

async function atomicWriteText(path: string, payload: string) {
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, path);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

async function atomicWriteJson(path: string, data: unknown) {
  await atomicWriteText(path, `${JSON.stringify(data, null, 2)}\n`);
}

export class MemoryGoalStore implements GoalStore {
  goals: Goal[];
  nextIssueNumber: number;
  remoteComputations: RemoteObservedComputation[] = [];
  private timelines = new Map<string, GoalTimelineEntry[]>();

  constructor(initial: Goal[] = [], nextIssueNumber?: number) {
    this.goals = structuredClone(initial);
    this.nextIssueNumber = inferNextIssueNumber(this.goals, nextIssueNumber ?? 1);
  }

  async read(): Promise<Goal[]> {
    return structuredClone(this.goals);
  }

  async readNextIssueNumber(): Promise<number> {
    return this.nextIssueNumber;
  }

  async write(goals: Goal[], nextIssueNumber?: number): Promise<void> {
    this.goals = structuredClone(goals);
    this.nextIssueNumber = inferNextIssueNumber(this.goals, nextIssueNumber ?? this.nextIssueNumber);
  }

  async readRemoteComputations(): Promise<RemoteObservedComputation[]> {
    return structuredClone(this.remoteComputations);
  }

  async writeRemoteComputations(tasks: RemoteObservedComputation[]): Promise<void> {
    this.remoteComputations = structuredClone(tasks);
  }

  async readTimeline(goalId: string): Promise<GoalTimelineEntry[]> {
    return structuredClone(this.timelines.get(goalId) ?? []);
  }

  async appendTimeline(goalId: string, entries: readonly GoalTimelineEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const list = this.timelines.get(goalId) ?? [];
    for (const entry of entries) {
      list.push(structuredClone(goalTimelineEntrySchema.parse(entry)));
    }
    this.timelines.set(goalId, list);
  }

  async writeTimeline(goalId: string, entries: readonly GoalTimelineEntry[]): Promise<void> {
    if (entries.length === 0) {
      this.timelines.delete(goalId);
      return;
    }
    this.timelines.set(
      goalId,
      entries.map((entry) => structuredClone(goalTimelineEntrySchema.parse(entry))),
    );
  }

  async deleteTimeline(goalId: string): Promise<void> {
    this.timelines.delete(goalId);
  }

  async close(): Promise<void> {}
}

export async function openGoalStore(directory: string): Promise<GoalStore> {
  await mkdir(directory, { recursive: true });
  const release = await acquireLock(join(directory, "state.lock"));
  const filePath = join(directory, "goals.json");
  const remoteCompPath = join(directory, "remote-computations.json");
  const timelineDir = join(directory, "timeline");
  let cachedNextIssueNumber = 1;

  const timelinePath = (goalId: string) => join(timelineDir, timelineFileName(goalId));

  return {
    async read(): Promise<Goal[]> {
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
          cachedNextIssueNumber = 1;
          return [];
        }
        throw error;
      }
      try {
        const parsed = goalsFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          cachedNextIssueNumber = inferNextIssueNumber(parsed.data.goals, parsed.data.nextIssueNumber);
          return parsed.data.goals;
        }
      } catch {
        // Incompatible previous format; archive old file and start clean.
      }
      await rename(filePath, `${filePath}.old.${Date.now()}`).catch(() => undefined);
      cachedNextIssueNumber = 1;
      return [];
    },
    async readNextIssueNumber(): Promise<number> {
      return cachedNextIssueNumber;
    },
    async write(goals: Goal[], nextIssueNumber?: number): Promise<void> {
      cachedNextIssueNumber = inferNextIssueNumber(goals, nextIssueNumber ?? cachedNextIssueNumber);
      await atomicWriteJson(
        filePath,
        goalsFileSchema.parse({
          version: 2 as const,
          nextIssueNumber: cachedNextIssueNumber,
          goals,
        }),
      );
    },
    async readRemoteComputations(): Promise<RemoteObservedComputation[]> {
      let raw: string;
      try {
        raw = await readFile(remoteCompPath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw error;
      }
      try {
        const parsed = z.array(remoteObservedComputationSchema).safeParse(JSON.parse(raw));
        return parsed.success ? parsed.data : [];
      } catch {
        return [];
      }
    },
    async writeRemoteComputations(tasks: RemoteObservedComputation[]): Promise<void> {
      if (tasks.length === 0) {
        await unlink(remoteCompPath).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        });
        return;
      }
      await atomicWriteJson(remoteCompPath, z.array(remoteObservedComputationSchema).parse(tasks));
    },
    async readTimeline(goalId: string): Promise<GoalTimelineEntry[]> {
      let raw: string;
      try {
        raw = await readFile(timelinePath(goalId), "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw error;
      }
      const entries: GoalTimelineEntry[] = [];
      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = goalTimelineEntrySchema.safeParse(JSON.parse(trimmed));
          if (parsed.success) entries.push(parsed.data);
        } catch {
          // Ignore malformed JSONL lines so one corrupt entry cannot break the timeline.
        }
      }
      return entries;
    },
    async appendTimeline(goalId: string, entries: readonly GoalTimelineEntry[]): Promise<void> {
      if (entries.length === 0) return;
      await mkdir(timelineDir, { recursive: true });
      const lines = entries
        .map((entry) => JSON.stringify(goalTimelineEntrySchema.parse(entry)))
        .join("\n");
      await appendFile(timelinePath(goalId), `${lines}\n`, { encoding: "utf8", mode: 0o600 });
    },
    async writeTimeline(goalId: string, entries: readonly GoalTimelineEntry[]): Promise<void> {
      const target = timelinePath(goalId);
      if (entries.length === 0) {
        await unlink(target).catch((err) => {
          if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
        });
        return;
      }
      await mkdir(timelineDir, { recursive: true });
      const payload = `${entries.map((entry) => JSON.stringify(goalTimelineEntrySchema.parse(entry))).join("\n")}\n`;
      await atomicWriteText(target, payload);
    },
    async deleteTimeline(goalId: string): Promise<void> {
      await unlink(timelinePath(goalId)).catch((err) => {
        if ((err as NodeJS.ErrnoException)?.code !== "ENOENT") throw err;
      });
    },
    close: release,
  };
}
