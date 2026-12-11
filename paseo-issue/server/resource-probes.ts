import { execFile } from "node:child_process";
import { cpus, freemem, loadavg, totalmem } from "node:os";
import { promisify } from "node:util";
import { z } from "zod";
import type {
  HostMetrics,
  ResourceDefinition,
  ResourceLease,
  ResourceProbeSnapshot,
} from "../shared/resources.ts";

const execFileAsync = promisify(execFile);

const commandProbeOutputSchema = z.object({
  total: z.number().finite().min(0),
  available: z.number().finite().min(0),
  externalUsed: z.number().finite().min(0).optional(),
  resetAt: z.string().nullable().optional(),
  meta: z.record(z.string(), z.string()).optional(),
});

export interface ResourceProbeContext {
  managedUsed: number;
  openInboxCount: number;
  nowIso: string;
  agentProviders?: string[];
}

/**
 * Standard SPI for any resource probe (built-in or user plugin).
 */
export interface ResourceProbeProvider {
  sample(resource: ResourceDefinition, ctx: ResourceProbeContext): Promise<ResourceProbeSnapshot>;
}

/**
 * Standard SPI for optional lease lifecycle execution (acquire/release/pause/resume/spill/restore).
 */
export interface LeaseDriver {
  acquire?(lease: ResourceLease, resource: ResourceDefinition): Promise<void>;
  release?(lease: ResourceLease, resource: ResourceDefinition): Promise<void>;
  pause?(lease: ResourceLease, resource: ResourceDefinition): Promise<void>;
  resume?(lease: ResourceLease, resource: ResourceDefinition): Promise<void>;
  spill?(lease: ResourceLease, resource: ResourceDefinition, target: string): Promise<void>;
  restore?(lease: ResourceLease, resource: ResourceDefinition): Promise<void>;
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

/** Parses `df -k <path>` output (macOS & Linux POSIX) into GB. */
export function parseDfKilobytesOutput(stdout: string): { totalGb: number; availableGb: number } | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return null;
  // Last line holds the filesystem stats even if mount name wrapped on the previous line
  const parts = lines[lines.length - 1].split(/\s+/);
  // Standard POSIX `df -k`: Filesystem 1024-blocks Used Available Capacity ...
  // Find numeric columns for total (blocks) and available
  const nums: number[] = [];
  for (const part of parts) {
    if (/^\d+$/.test(part)) nums.push(Number(part));
  }
  if (nums.length < 3) return null;
  const totalKb = nums[0];
  const availKb = nums[2];
  return {
    totalGb: round1(totalKb / (1024 * 1024)),
    availableGb: round1(availKb / (1024 * 1024)),
  };
}

/** Parses `nvidia-smi --query-gpu=index,utilization.gpu,memory.used,memory.total --format=csv,noheader,nounits`. */
export function parseNvidiaSmiOutput(stdout: string): { total: number; available: number } | null {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  let total = 0;
  let available = 0;
  for (const line of lines) {
    const cols = line.split(",").map((c) => Number(c.trim()));
    if (cols.length < 4 || cols.some((n) => !Number.isFinite(n))) continue;
    total += 1;
    const utilPct = cols[1];
    const memUsed = cols[2];
    const memTotal = cols[3] > 0 ? cols[3] : 1;
    const memPct = (memUsed / memTotal) * 100;
    if (utilPct < 15 && memPct < 15) {
      available += 1;
    }
  }
  return total > 0 ? { total, available } : null;
}

/** Parses the last non-empty JSON line from a user-provided probe command. */
export function parseCommandProbeJson(stdout: string): z.infer<typeof commandProbeOutputSchema> {
  const lines = stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) throw new Error("探针命令未输出任何 JSON");
  const candidate = lines[lines.length - 1];
  return commandProbeOutputSchema.parse(JSON.parse(candidate));
}

function shellEscape(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function interpolateDriverTemplate(
  template: string,
  vars: Record<string, string>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => {
    const val = vars[key] ?? "";
    return shellEscape(val);
  });
}

export const builtinPaseoHostProbe: ResourceProbeProvider = {
  async sample(resource, ctx) {
    const targetPath = resource.probe.path?.trim() || "/";
    const timeout = resource.probe.timeoutMs ?? 8_000;
    const cpuCores = Math.max(1, cpus().length);
    const load1 = loadavg()[0] ?? 0;
    const cpuLoadPct = Math.min(100, Math.max(0, Math.round((load1 / cpuCores) * 100)));
    const memTotalGb = round1(totalmem() / (1024 ** 3));
    const memFreeGb = round1(freemem() / (1024 ** 3));

    let diskTotalGb = 0;
    let diskFreeGb = 0;
    try {
      const { stdout } = await execFileAsync("df", ["-k", targetPath], { timeout });
      const parsed = parseDfKilobytesOutput(stdout);
      if (parsed) {
        diskTotalGb = parsed.totalGb;
        diskFreeGb = parsed.availableGb;
      }
    } catch {
      // Non-fatal if df fails on non-POSIX environments
    }

    let gpuTotal: number | undefined;
    let gpuAvailable: number | undefined;
    try {
      const { stdout } = await execFileAsync(
        "nvidia-smi",
        ["--query-gpu=index,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"],
        { timeout: Math.min(timeout, 3_000) },
      );
      const gpu = parseNvidiaSmiOutput(stdout);
      if (gpu) {
        gpuTotal = gpu.total;
        gpuAvailable = gpu.available;
      }
    } catch {
      // Optional GPU: ignore ENOENT when host has no NVIDIA GPU
    }

    const providers = Array.from(
      new Set([...(resource.agentProviders ?? []), ...(ctx.agentProviders ?? [])]),
    );

    const hostMetrics: HostMetrics = {
      cpuCores,
      cpuLoadPct,
      memTotalGb,
      memFreeGb,
      diskTotalGb,
      diskFreeGb,
      ...(typeof gpuTotal === "number" ? { gpuTotal, gpuAvailable } : {}),
      ...(providers.length > 0 ? { agentProviders: providers } : {}),
    };

    const memUsedPct = memTotalGb > 0 ? Math.round(((memTotalGb - memFreeGb) / memTotalGb) * 100) : 0;
    const diskUsedPct = diskTotalGb > 0 ? Math.round(((diskTotalGb - diskFreeGb) / diskTotalGb) * 100) : 0;
    const pressurePct = Math.min(100, Math.max(cpuLoadPct, memUsedPct, diskUsedPct));

    // Align primary total/available with the resource's configured unit
    let total = 100;
    let available = Math.max(0, 100 - pressurePct);
    if (resource.unit === "GB" && diskTotalGb > 0) {
      total = diskTotalGb;
      available = diskFreeGb;
    } else if (resource.unit === "卡" && typeof gpuTotal === "number" && gpuTotal > 0) {
      total = gpuTotal;
      available = gpuAvailable ?? 0;
    }

    const externalUsed = Math.max(0, round1(total - available - ctx.managedUsed));
    return {
      total,
      available,
      externalUsed,
      sampledAt: ctx.nowIso,
      hostMetrics,
      meta: {
        path: targetPath,
        cpu: `${cpuCores}C (${cpuLoadPct}%)`,
        mem: `${round1(memTotalGb - memFreeGb)}/${memTotalGb}GB`,
        disk: `${round1(diskTotalGb - diskFreeGb)}/${diskTotalGb}GB`,
        ...(typeof gpuTotal === "number" ? { gpu: `${gpuTotal - (gpuAvailable ?? 0)}/${gpuTotal}` } : {}),
      },
    };
  },
};

export const builtinDiskProbe: ResourceProbeProvider = {
  async sample(resource, ctx) {
    const targetPath = resource.probe.path?.trim() || "/";
    const { stdout } = await execFileAsync("df", ["-k", targetPath], {
      timeout: resource.probe.timeoutMs ?? 8_000,
    });
    const parsed = parseDfKilobytesOutput(stdout);
    if (!parsed) throw new Error(`无法解析 df -k 输出 (${targetPath})`);
    const externalUsed = Math.max(0, round1(parsed.totalGb - parsed.availableGb - ctx.managedUsed));
    return {
      total: parsed.totalGb,
      available: parsed.availableGb,
      externalUsed,
      sampledAt: ctx.nowIso,
      meta: { path: targetPath },
    };
  },
};

export const builtinLocalGpuProbe: ResourceProbeProvider = {
  async sample(resource, ctx) {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=index,utilization.gpu,memory.used,memory.total", "--format=csv,noheader,nounits"],
      { timeout: resource.probe.timeoutMs ?? 8_000 },
    );
    const parsed = parseNvidiaSmiOutput(stdout);
    if (!parsed) throw new Error("无法解析 nvidia-smi 输出");
    const externalUsed = Math.max(0, parsed.total - parsed.available - ctx.managedUsed);
    return {
      total: parsed.total,
      available: parsed.available,
      externalUsed,
      sampledAt: ctx.nowIso,
    };
  },
};

export const builtinManualProbe: ResourceProbeProvider = {
  async sample(resource, ctx) {
    const total = Math.max(0, resource.capacity);
    const available = Math.max(0, round1(total - ctx.managedUsed));
    return {
      total,
      available,
      externalUsed: 0,
      sampledAt: ctx.nowIso,
    };
  },
};

export const builtinPaseoInboxProbe: ResourceProbeProvider = {
  async sample(resource, ctx) {
    const total = Math.max(1, resource.capacity || 1);
    const available = ctx.openInboxCount === 0 ? total : 0;
    return {
      total,
      available,
      externalUsed: 0,
      sampledAt: ctx.nowIso,
      meta: { openInboxCount: String(ctx.openInboxCount) },
    };
  },
};

export const commandProbeProvider: ResourceProbeProvider = {
  async sample(resource, ctx) {
    const cmd = resource.probe.command?.trim();
    if (!cmd) throw new Error("未配置自定义探针命令");
    const { stdout } = await execFileAsync("/bin/sh", ["-c", cmd], {
      timeout: resource.probe.timeoutMs ?? 8_000,
    });
    const parsed = parseCommandProbeJson(stdout);
    const externalUsed =
      typeof parsed.externalUsed === "number"
        ? parsed.externalUsed
        : Math.max(0, round1(parsed.total - parsed.available - ctx.managedUsed));
    return {
      total: parsed.total,
      available: parsed.available,
      externalUsed,
      resetAt: parsed.resetAt ?? null,
      sampledAt: ctx.nowIso,
      meta: parsed.meta,
    };
  },
};

export function createCommandLeaseDriver(): LeaseDriver {
  const runTemplate = async (
    cmdTemplate: string | undefined,
    lease: ResourceLease,
    resource: ResourceDefinition,
    target?: string,
  ) => {
    if (!cmdTemplate?.trim()) return;
    const vars: Record<string, string> = {
      leaseId: lease.id,
      issueId: lease.issueId,
      ownerId: lease.ownerId,
      ownerType: lease.ownerType,
      resourceId: resource.id,
      amount: String(lease.amount),
      target: target ?? lease.yieldHint?.target ?? resource.spillTarget ?? "",
      ...(lease.metadata ?? {}),
    };
    const interpolated = interpolateDriverTemplate(cmdTemplate, vars);
    await execFileAsync("/bin/sh", ["-c", interpolated], { timeout: 30_000 });
  };

  return {
    acquire: (lease, resource) => runTemplate(resource.driver?.acquireCmd, lease, resource),
    release: (lease, resource) => runTemplate(resource.driver?.releaseCmd, lease, resource),
    pause: (lease, resource) => runTemplate(resource.driver?.pauseCmd, lease, resource),
    resume: (lease, resource) => runTemplate(resource.driver?.resumeCmd, lease, resource),
    spill: (lease, resource, target) => runTemplate(resource.driver?.spillCmd, lease, resource, target),
    restore: (lease, resource) => runTemplate(resource.driver?.restoreCmd, lease, resource),
  };
}
