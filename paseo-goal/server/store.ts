import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { goalSchema, type Goal } from "../shared/contracts.ts";

export interface GoalStore {
  read(): Promise<Goal[]>;
  write(goals: Goal[]): Promise<void>;
  close(): Promise<void>;
}

const goalsFileSchema = z.object({
  version: z.literal(1).default(1),
  goals: z.array(goalSchema).default([]),
});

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

async function atomicWriteJson(path: string, data: unknown) {
  const tmpPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, path);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export class MemoryGoalStore implements GoalStore {
  goals: Goal[];
  constructor(initial: Goal[] = []) {
    this.goals = structuredClone(initial);
  }
  async read(): Promise<Goal[]> {
    return structuredClone(this.goals);
  }
  async write(goals: Goal[]): Promise<void> {
    this.goals = structuredClone(goals);
  }
  async close(): Promise<void> {}
}

export async function openGoalStore(directory: string): Promise<GoalStore> {
  await mkdir(directory, { recursive: true });
  const release = await acquireLock(join(directory, "state.lock"));
  const filePath = join(directory, "goals.json");

  return {
    async read(): Promise<Goal[]> {
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
        throw error;
      }
      try {
        const parsed = goalsFileSchema.safeParse(JSON.parse(raw));
        if (parsed.success) return parsed.data.goals;
      } catch {
        // Incompatible previous format; archive old file and start clean.
      }
      await rename(filePath, `${filePath}.old.${Date.now()}`).catch(() => undefined);
      return [];
    },
    async write(goals: Goal[]): Promise<void> {
      await atomicWriteJson(filePath, goalsFileSchema.parse({ version: 1 as const, goals }));
    },
    close: release,
  };
}
