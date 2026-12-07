import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z, type ZodType } from "zod";
import {
  goalSchema,
  kernelSettingsSchema,
  resourceOperationSchema,
  resourceSchema,
  type Goal,
  type KernelSettings,
  type Resource,
  type ResourceOperation,
} from "../shared/contracts.ts";

export interface JsonStore<T> {
  read(): Promise<T>;
  write(state: T): Promise<void>;
}

export interface KernelStores {
  settings: JsonStore<KernelSettings>;
  goals: JsonStore<Goal[]>;
  resources: JsonStore<Resource[]>;
  operations: JsonStore<ResourceOperation[]>;
  close(): Promise<void>;
}

const goalsFileSchema = z.object({ version: z.literal(4).default(4), goals: z.array(goalSchema).default([]) });
const resourcesFileSchema = z.object({ version: z.literal(4).default(4), resources: z.array(resourceSchema).default([]) });
const opsFileSchema = z.object({ version: z.literal(4).default(4), operations: z.array(resourceOperationSchema).default([]) });

export function defaultSettings(): KernelSettings {
  return { version: 4, autoApproveMissionTools: true };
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
          throw new Error(`Another Mission Control owner (PID ${existing.pid}) holds ${lockPath}.`);
        }
        await unlink(lockPath);
      } catch (inner) {
        if (inner instanceof Error && inner.message.includes("Another Mission Control owner")) throw inner;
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

function createWrappedStore<T, W>(
  filePath: string,
  schema: ZodType<W>,
  unwrap: (w: W) => T,
  wrap: (t: T) => W,
  fallback: () => T,
): JsonStore<T> {
  return {
    async read() {
      let raw: string;
      try {
        raw = await readFile(filePath, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return fallback();
        throw error;
      }
      return unwrap(schema.parse(JSON.parse(raw)));
    },
    async write(data: T) {
      await atomicWriteJson(filePath, schema.parse(wrap(data)));
    },
  };
}

export class MemoryJsonStore<T> implements JsonStore<T> {
  state: T;
  constructor(initial: T) {
    this.state = structuredClone(initial);
  }
  async read(): Promise<T> {
    return structuredClone(this.state);
  }
  async write(state: T): Promise<void> {
    this.state = structuredClone(state);
  }
}

export async function openKernelStores(directory: string): Promise<KernelStores> {
  await mkdir(directory, { recursive: true });
  const release = await acquireLock(join(directory, "state.lock"));

  return {
    settings: createWrappedStore(
      join(directory, "settings.json"),
      kernelSettingsSchema,
      (w) => w,
      (t) => t,
      defaultSettings,
    ),
    goals: createWrappedStore(
      join(directory, "goals.json"),
      goalsFileSchema,
      (w) => w.goals,
      (goals) => ({ version: 4 as const, goals }),
      () => [],
    ),
    resources: createWrappedStore(
      join(directory, "resources.json"),
      resourcesFileSchema,
      (w) => w.resources,
      (resources) => ({ version: 4 as const, resources }),
      () => [],
    ),
    operations: createWrappedStore(
      join(directory, "operations.json"),
      opsFileSchema,
      (w) => w.operations,
      (operations) => ({ version: 4 as const, operations }),
      () => [],
    ),
    close: release,
  };
}
