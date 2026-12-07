import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { computationReportSchema, type ComputationTask } from "../shared/contracts.ts";

const MAX_REPORT_BYTES = 64 * 1024;

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isComputationTerminal(task: Pick<ComputationTask, "status">): boolean {
  return task.status === "completed" || task.status === "failed" || task.status === "canceled";
}

// Opening nonblocking and without following symlinks prevents a registered pipe or
// device from blocking the plugin. The byte cap also applies if the file grows.
async function readReport(path: string) {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  const file = await open(path, flags);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > MAX_REPORT_BYTES) throw new Error("进度文件必须是小于 64 KiB 的普通文件");
    const bytes = Buffer.alloc(MAX_REPORT_BYTES + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead > MAX_REPORT_BYTES) throw new Error("进度文件超过 64 KiB");
    return { report: computationReportSchema.parse(JSON.parse(bytes.toString("utf8", 0, bytesRead))), mtimeMs: stat.mtimeMs };
  } finally {
    await file.close();
  }
}

export async function observeComputation(
  task: ComputationTask,
  nowMs: number,
  processAlive = isProcessAlive,
): Promise<Pick<ComputationTask, "status" | "progress" | "message" | "lastHeartbeatAt" | "startedAt" | "estimatedCompletionAt"> & { eventAtMs?: number }> {
  const previous = {
    status: task.status, progress: task.progress, message: task.message, lastHeartbeatAt: task.lastHeartbeatAt,
    startedAt: task.startedAt, estimatedCompletionAt: task.estimatedCompletionAt,
  };
  if (isComputationTerminal(task)) return { ...previous, eventAtMs: Date.parse(task.lastHeartbeatAt ?? task.updatedAt) };

  let observation = previous;
  let readError = "进度文件尚未更新";
  try {
    const { report, mtimeMs } = await readReport(task.progressPath);
    if (report.taskId !== undefined && report.taskId !== task.id) throw new Error("进度报告 taskId 与当前计算任务不匹配");
    if (report.status !== "running" && report.taskId === undefined && mtimeMs < Date.parse(task.createdAt)) {
      throw new Error("进度文件包含本次登记之前的终态，请使用唯一 taskId 或写入本次任务的进度");
    }
    // A future timestamp is not evidence of a healthy heartbeat.
    if (mtimeMs > nowMs + 5_000) throw new Error("进度文件时间超前，请检查主机时钟");
    if (report.startedAt && Date.parse(report.startedAt) > nowMs + 5_000) throw new Error("任务开始时间超前，请检查主机时钟");
    observation = {
      status: report.status,
      progress: report.progress,
      message: report.message,
      lastHeartbeatAt: new Date(Math.min(mtimeMs, nowMs)).toISOString(),
      startedAt: report.startedAt === undefined ? task.startedAt : report.startedAt,
      estimatedCompletionAt: report.estimatedCompletionAt === undefined ? task.estimatedCompletionAt : report.estimatedCompletionAt,
    };
    if (report.status !== "running") return { ...observation, eventAtMs: Math.min(mtimeMs, nowMs) };
    readError = "进度心跳已超时";
  } catch (error) {
    readError = `无法读取有效进度：${error instanceof Error ? error.message.slice(0, 300) : String(error).slice(0, 300)}`;
  }

  if (task.pid !== null && !processAlive(task.pid)) {
    // Exit can race the final atomic file replacement. Keep this recoverable
    // until an explicit terminal report supplies the authoritative outcome.
    return { ...observation, status: "stalled", message: `进程 ${task.pid} 已退出，未报告完成或中止状态`, eventAtMs: nowMs };
  }

  const anchorMs = Date.parse(observation.lastHeartbeatAt ?? task.createdAt);
  if (!Number.isFinite(anchorMs) || nowMs - anchorMs >= task.staleAfterMs) {
    return { ...observation, status: "stalled", message: readError, eventAtMs: Number.isFinite(anchorMs) ? anchorMs + task.staleAfterMs : nowMs };
  }
  return observation;
}

/** Keep slow fleet IO and local file monitoring independently scheduled. */
export function createPollingTask(work: () => Promise<unknown>, onError: (error: unknown) => void): () => void {
  let running = false;
  return () => {
    if (running) return;
    running = true;
    void (async () => {
      try { await work(); }
      catch (error) { onError(error); }
      finally { running = false; }
    })();
  };
}
