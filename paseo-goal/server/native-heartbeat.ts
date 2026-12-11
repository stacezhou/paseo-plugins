import type { BackgroundWorkItem, NativeHeartbeat } from "../shared/contracts.ts";

export const NATIVE_HEARTBEAT_METADATA_KEY = "paseo-goal.nativeHeartbeatOutcomes";
const MAX_HEARTBEATS = 64;
const MAX_BACKGROUND_WORK = 64;
const MAX_TIMELINE_PAGES = 3;

export interface BackgroundWorkObservation {
  nativeHeartbeats: NativeHeartbeat[];
  backgroundWork: BackgroundWorkItem[];
}

type TurnOutcome = { turnId: string; kind: "completed" | "failed" | "canceled" };
type Cursor = { epoch: string; seq: number };
export interface NativeHeartbeatHandle {
  backgroundWork?: { list(options?: { timeout?: number }): Promise<unknown> };
  timeline: { refetch(options: {
    direction: "tail" | "before"; limit: number; wholeTurns: boolean; cursor?: Cursor;
  }): Promise<unknown> };
}

interface ObservationOptions {
  lastActivityAt?: string | null;
  status?: string;
  activeTurnId?: string | null;
  metadata?: Record<string, unknown>;
  turnOutcome?: TurnOutcome;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function timestamp(value: unknown): string | null {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) ? value : null;
}

function inventoryHeartbeats(items: unknown): NativeHeartbeat[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const result: NativeHeartbeat[] = [];
  for (const item of items) {
    const row = record(item);
    const id = nonEmpty(row?.id);
    const startedAt = timestamp(row?.startedAt);
    if (!row || row.kind !== "heartbeat" || !id?.startsWith("heartbeat:") ||
      id.length <= "heartbeat:".length || !startedAt || seen.has(id)) continue;
    seen.add(id);
    result.push({ id, name: nonEmpty(row.description), startedAt,
      lastWakeAt: null, lastRunId: null, lastTurnId: null, lastOutcome: "unknown" });
    if (result.length >= MAX_HEARTBEATS) break;
  }
  return result;
}

/** Collects all non-heartbeat background work items regardless of provider-specific kind. */
export function collectBackgroundWork(items: unknown): BackgroundWorkItem[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const result: BackgroundWorkItem[] = [];
  for (const item of items) {
    const row = record(item);
    const id = nonEmpty(row?.id);
    const kind = nonEmpty(row?.kind);
    const startedAt = timestamp(row?.startedAt);
    if (!row || !id || !kind || kind === "heartbeat" || !startedAt || seen.has(id)) continue;
    seen.add(id);
    const command = nonEmpty(row.command);
    result.push({
      id,
      kind,
      description: nonEmpty(row.description),
      ...(command ? { command } : {}),
      startedAt,
    });
    if (result.length >= MAX_BACKGROUND_WORK) break;
  }
  return result;
}

/** Only daemon-projected heartbeat tool rows establish a wake, never ordinary chat text. */
export function collectNativeHeartbeats(
  items: unknown,
  entries: readonly unknown[],
  options: ObservationOptions = {},
): NativeHeartbeat[] {
  const heartbeats = inventoryHeartbeats(items);
  const byId = new Map(heartbeats.map((heartbeat) => [heartbeat.id, heartbeat]));
  const metadata = record(options.metadata?.[NATIVE_HEARTBEAT_METADATA_KEY]);
  const outcomes = metadata?.version === 1 && Array.isArray(metadata.results)
    ? metadata.results.slice(0, MAX_HEARTBEATS).map(record) : [];
  for (const entry of entries) {
    const row = record(entry);
    const item = record(row?.item);
    const detail = record(item?.detail);
    if (item?.type !== "tool_call" || item.name !== "heartbeat" || item.status !== "completed" ||
      item.error != null || !nonEmpty(item.callId)?.startsWith("paseo-system:") ||
      detail?.type !== "plain_text" || typeof detail.text !== "string") continue;
    const heading = /^Schedule(?: "[^\r\n]*")? fired \(id=([^,\s)]+), run=([^\s)]+)\)\.(?:\r?\n|$)/.exec(detail.text);
    if (!heading) continue;
    const heartbeat = byId.get(`heartbeat:${heading[1]}`);
    const wakeAt = timestamp(row?.timestamp);
    if (!heartbeat || !wakeAt || Date.parse(wakeAt) < Date.parse(heartbeat.startedAt)) continue;
    heartbeat.lastRunId = heading[2];
    heartbeat.lastTurnId = nonEmpty(row?.turnId);
    heartbeat.lastWakeAt = wakeAt;
    heartbeat.lastOutcome = heartbeat.lastTurnId && heartbeat.lastTurnId === options.activeTurnId ? "running" : "unknown";
  }
  for (const heartbeat of heartbeats) {
    if (!heartbeat.lastRunId || !heartbeat.lastTurnId) continue;
    const saved = outcomes.find((outcome) => outcome?.id === heartbeat.id &&
      outcome.lastRunId === heartbeat.lastRunId && outcome.lastTurnId === heartbeat.lastTurnId &&
      outcome.lastWakeAt === heartbeat.lastWakeAt);
    if (saved && (saved.lastOutcome === "completed" || saved.lastOutcome === "failed" || saved.lastOutcome === "canceled")) {
      heartbeat.lastOutcome = saved.lastOutcome;
    }
    if (options.turnOutcome?.turnId === heartbeat.lastTurnId) heartbeat.lastOutcome = options.turnOutcome.kind;
  }
  return heartbeats;
}

export function nativeHeartbeatOutcomeMetadata(heartbeats: readonly NativeHeartbeat[]) {
  return {
    version: 1,
    results: heartbeats.filter((heartbeat) => heartbeat.lastRunId && heartbeat.lastTurnId &&
      (heartbeat.lastOutcome === "completed" || heartbeat.lastOutcome === "failed" || heartbeat.lastOutcome === "canceled"))
      .slice(0, MAX_HEARTBEATS)
      .map(({ id, lastRunId, lastTurnId, lastWakeAt, lastOutcome }) => ({ id, lastRunId, lastTurnId, lastWakeAt, lastOutcome })),
  };
}

/** Inventory is always refreshed; timeline caching never extends a removed heartbeat's life. */
export class NativeHeartbeatObserver {
  private cache = new Map<string, { stamp: string; entries: unknown[]; outcomes: NativeHeartbeat[] }>();
  private pending = new Map<string, Promise<BackgroundWorkObservation>>();

  async observe(key: string, handle: NativeHeartbeatHandle, options: ObservationOptions = {}): Promise<NativeHeartbeat[]> {
    const result = await this.observeAll(key, handle, options);
    return result.nativeHeartbeats;
  }

  async observeAll(
    key: string,
    handle: NativeHeartbeatHandle,
    options: ObservationOptions = {},
  ): Promise<BackgroundWorkObservation> {
    const empty = (): BackgroundWorkObservation => ({ nativeHeartbeats: [], backgroundWork: [] });
    const previous = this.pending.get(key) ?? Promise.resolve(empty());
    const pending = previous.catch(empty).then(() => this.readObservation(key, handle, options));
    this.pending.set(key, pending);
    try {
      return await pending;
    } finally {
      if (this.pending.get(key) === pending) this.pending.delete(key);
    }
  }

  private async readObservation(
    key: string,
    handle: NativeHeartbeatHandle,
    options: ObservationOptions,
  ): Promise<BackgroundWorkObservation> {
    try {
      if (!handle.backgroundWork) throw new Error("Native background work is unavailable");
      const items = await handle.backgroundWork.list({ timeout: 5_000 });
      if (!Array.isArray(items)) throw new Error("Invalid native background work inventory");
      const backgroundWork = collectBackgroundWork(items);
      const heartbeats = inventoryHeartbeats(items);
      if (heartbeats.length === 0) {
        this.cache.delete(key);
        return { nativeHeartbeats: [], backgroundWork };
      }
      const stamp = JSON.stringify([options.lastActivityAt, options.status, options.activeTurnId,
        heartbeats.map(({ id, startedAt }) => [id, startedAt])]);
      const previous = this.cache.get(key);
      const cached = options.lastActivityAt && !options.turnOutcome && previous?.stamp === stamp;
      let entries: unknown[];
      if (cached) {
        entries = previous.entries;
      } else {
        entries = [];
        let cursor: Cursor | undefined;
        for (let pageIndex = 0; pageIndex < MAX_TIMELINE_PAGES; pageIndex++) {
          const page = record(await handle.timeline.refetch({
            direction: cursor ? "before" : "tail", limit: 100, wholeTurns: true,
            ...(cursor ? { cursor } : {}),
          }));
          if (!page || page.error || !Array.isArray(page.entries)) throw new Error("Unable to read heartbeat timeline");
          entries = [...page.entries, ...entries];
          const allFound = collectNativeHeartbeats(items, entries).every((heartbeat) => heartbeat.lastRunId !== null);
          if (allFound || !page.hasOlder) break;
          const next = record(page.startCursor);
          if (!next || typeof next.epoch !== "string" || typeof next.seq !== "number") break;
          if (cursor?.epoch === next.epoch && cursor.seq === next.seq) break;
          cursor = { epoch: next.epoch, seq: next.seq };
        }
      }
      // Cache outcomes are trusted only after the freshly-read marker still names the same run.
      const metadata = { ...options.metadata };
      if (previous) {
        const saved = record(metadata[NATIVE_HEARTBEAT_METADATA_KEY]);
        const savedResults = saved?.version === 1 && Array.isArray(saved.results) ? saved.results : [];
        metadata[NATIVE_HEARTBEAT_METADATA_KEY] = { version: 1,
          results: [...savedResults, ...nativeHeartbeatOutcomeMetadata(previous.outcomes).results] };
      }
      const outcomes = collectNativeHeartbeats(items, entries, { ...options, metadata });
      this.cache.set(key, { stamp, entries, outcomes });
      return {
        nativeHeartbeats: outcomes.map((heartbeat) => ({ ...heartbeat })),
        backgroundWork,
      };
    } catch {
      this.cache.delete(key);
      return { nativeHeartbeats: [], backgroundWork: [] };
    }
  }

  retain(keys: ReadonlySet<string>): void {
    for (const key of this.cache.keys()) if (!keys.has(key) && !this.pending.has(key)) this.cache.delete(key);
  }

  clear(): void { this.cache.clear(); }
}
