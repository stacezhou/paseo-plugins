import { execFile } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isAllowlistedMissionToolPermission } from "./allowlist.ts";

export type PaseoApi = PluginHandlerContext["paseo"];

const exec = promisify(execFile);

export type AgentInspection = "running" | "idle" | "permission" | "error" | "missing";

export interface PaseoAgentAdapter {
  createWorktree(input: {
    repoPath: string;
    targetBranch: string;
    branchName: string;
    slug: string;
    title: string;
  }): Promise<{ workspaceId: string; worktreePath: string }>;
  createLocalWorkspace(input: {
    cwd: string;
    title: string;
  }): Promise<{ workspaceId: string; cwd: string }>;
  runInWorkspace(input: {
    workspaceId: string;
    title: string;
    provider: string;
    labels: Record<string, string>;
    env: Record<string, string>;
    prompt: string;
  }): Promise<{ agentId: string }>;
  sendPrompt(agentId: string, prompt: string, paseo?: PaseoApi): Promise<void>;
  inspectAgent(agentId: string, paseo?: PaseoApi): Promise<AgentInspection>;
  approveAllowlistedPermissions(agentId: string, paseo?: PaseoApi): Promise<boolean>;
  stopAgent(agentId: string): Promise<void>;
  openStudioSession(
    input: {
      studioDir: string;
      workspaceTitle: string;
      sessionTitle: string;
      provider?: string;
      labels: Record<string, string>;
      systemPrompt: string;
      prompt: string;
    },
    paseo?: PaseoApi,
  ): Promise<{ workspaceId: string; agentId: string }>;
}

export type CliRunner = (args: string[], options?: { timeout?: number }) => Promise<unknown>;

class MissingAgentError extends Error {}

export function createCliRunner(home: string, signal: AbortSignal): CliRunner {
  const env: NodeJS.ProcessEnv = { ...process.env, PASEO_HOME: home };
  for (const key of Object.keys(env)) {
    if (/^PASEO_(AGENT|WORKSPACE|PARENT|CALLER)(_|$)/.test(key) || key === "PASEO_HOST") {
      delete env[key];
    }
  }
  return async (args, options) => {
    let stdout: string;
    try {
      ({ stdout } = await exec(process.env.PASEO_CLI || "paseo", ["--home", home, "--json", ...args], {
        env,
        signal,
        timeout: options?.timeout ?? 30_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      }));
    } catch (error) {
      const failure = error as { stdout?: string; stderr?: string; code?: string | number };
      let message = `Paseo command failed (${failure.code ?? "interrupted"}).`;
      try {
        const output = failure.stdout?.trim() || failure.stderr?.trim() || "";
        const body = JSON.parse(output.slice(output.indexOf("{"), output.lastIndexOf("}") + 1));
        if (typeof body?.error?.message === "string") message = body.error.message;
        if (body?.error?.code === "AGENT_NOT_FOUND") throw new MissingAgentError();
      } catch (inner) {
        if (inner instanceof MissingAgentError) throw inner;
      }
      throw new Error(message);
    }
    return JSON.parse(stdout);
  };
}

const cliWorkspaceRow = z.object({ workspaceId: z.string(), cwd: z.string() });
const cliAgentDetails = z.object({
  Id: z.string(),
  Status: z.enum(["initializing", "idle", "running", "error", "closed"]),
  Archived: z.boolean(),
  PendingPermissions: z.array(z.unknown()),
});

export class PaseoCliAdapter implements PaseoAgentAdapter {
  private readonly cli: CliRunner;
  private cachedPaseo: PaseoApi | null = null;

  constructor(cli: CliRunner) {
    this.cli = cli;
  }

  attachPaseo(paseo: PaseoApi | undefined) {
    if (paseo) this.cachedPaseo = paseo;
  }

  private api(paseo?: PaseoApi): PaseoApi | null {
    return paseo ?? this.cachedPaseo;
  }

  async createWorktree(input: {
    repoPath: string;
    targetBranch: string;
    branchName: string;
    slug: string;
    title: string;
  }) {
    const ws = cliWorkspaceRow.parse(
      await this.cli(
        [
          "workspace", "create",
          "--isolation", "worktree",
          "--path", input.repoPath,
          "--mode", "branch-off",
          "--base", input.targetBranch,
          "--new-branch", input.branchName,
          "--worktree-slug", input.slug,
          "--title", input.title.slice(0, 60),
          "--no-background",
        ],
        { timeout: 60_000 },
      ),
    );
    return { workspaceId: ws.workspaceId, worktreePath: ws.cwd };
  }

  async createLocalWorkspace(input: { cwd: string; title: string }) {
    await mkdir(input.cwd, { recursive: true });
    const ws = cliWorkspaceRow.parse(
      await this.cli(
        [
          "workspace", "create",
          "--isolation", "local",
          "--path", input.cwd,
          "--title", input.title.slice(0, 60),
          "--no-background",
        ],
        { timeout: 60_000 },
      ),
    );
    return { workspaceId: ws.workspaceId, cwd: ws.cwd };
  }

  async runInWorkspace(input: {
    workspaceId: string;
    title: string;
    provider: string;
    labels: Record<string, string>;
    env: Record<string, string>;
    prompt: string;
  }) {
    const res = z.object({ agentId: z.string() }).parse(
      await this.cli(
        [
          "run",
          "--workspace", input.workspaceId,
          "--provider", input.provider,
          "--title", input.title.slice(0, 60),
          ...Object.entries(input.labels).flatMap(([k, v]) => ["--label", `${k}=${v}`]),
          ...Object.entries(input.env).flatMap(([k, v]) => ["--env", `${k}=${v}`]),
          "--no-wait",
          "--",
          input.prompt,
        ],
        { timeout: 120_000 },
      ),
    );
    return { agentId: res.agentId };
  }

  async sendPrompt(agentId: string, prompt: string, paseo?: PaseoApi): Promise<void> {
    const api = this.api(paseo);
    if (api) {
      await api.agents.ref(agentId).send(prompt, { activeTurnBehavior: "queue" });
      return;
    }
    await this.cli(["agent", "send", agentId, prompt, "--no-wait"], { timeout: 60_000 });
  }

  async inspectAgent(agentId: string, paseo?: PaseoApi): Promise<AgentInspection> {
    const api = this.api(paseo);
    if (api) {
      try {
        const handle = api.agents.ref(agentId);
        await handle.refresh();
        if (handle.archivedAt || handle.status === "closed") return "missing";
        if ((handle.pendingPermissions?.length ?? 0) > 0) return "permission";
        if (handle.status === "running" || handle.status === "initializing") return "running";
        if (handle.status === "error") return "error";
        if (handle.status === "idle") return "idle";
      } catch {
        // Fallback to CLI
      }
    }
    try {
      const detail = cliAgentDetails.parse(await this.cli(["agent", "get", agentId], { timeout: 20_000 }));
      if (detail.Archived || detail.Status === "closed") return "missing";
      if (detail.PendingPermissions.length > 0) return "permission";
      if (detail.Status === "running" || detail.Status === "initializing") return "running";
      if (detail.Status === "error") return "error";
      return "idle";
    } catch (error) {
      if (error instanceof MissingAgentError) return "missing";
      throw error;
    }
  }

  async approveAllowlistedPermissions(agentId: string, paseo?: PaseoApi): Promise<boolean> {
    const api = this.api(paseo);
    if (!api) return false;
    try {
      const handle = api.agents.ref(agentId);
      await handle.refresh();
      const pending = handle.pendingPermissions ?? [];
      if (pending.length === 0) return false;
      let approvedAny = false;
      let remaining = false;
      for (const req of pending) {
        if (isAllowlistedMissionToolPermission(req)) {
          await handle.respondToPermission({ requestId: req.id, response: { behavior: "allow" } });
          approvedAny = true;
        } else {
          remaining = true;
        }
      }
      return approvedAny && !remaining;
    } catch {
      return false;
    }
  }

  async stopAgent(agentId: string): Promise<void> {
    await this.cli(["agent", "cancel", agentId], { timeout: 20_000 }).catch(() => undefined);
  }

  async openStudioSession(
    input: {
      studioDir: string;
      workspaceTitle: string;
      sessionTitle: string;
      provider?: string;
      labels: Record<string, string>;
      systemPrompt: string;
      prompt: string;
    },
    paseo?: PaseoApi,
  ): Promise<{ workspaceId: string; agentId: string }> {
    await mkdir(input.studioDir, { recursive: true });
    const api = this.api(paseo);
    const preferredOrder = ["codex", "claude", "antigravity", "cursor"];

    if (api) {
      const ws = await api.workspaces.open(input.studioDir);
      if (!ws.name || ws.name === "mission-studio") {
        await ws.setTitle(input.workspaceTitle).catch(() => undefined);
      }

      let chosenProvider = input.provider?.trim() || "";
      try {
        const availRes = await api.providers.listAvailable();
        const available = availRes.providers.filter((p) => p.available).map((p) => String(p.provider));
        if (!chosenProvider || !available.includes(chosenProvider)) {
          chosenProvider = preferredOrder.find((p) => available.includes(p)) ?? available[0] ?? chosenProvider;
        }
      } catch {
        // Use requested or fallback provider
      }
      chosenProvider = chosenProvider || "codex";

      try {
        const modelsRes = await api.providers.listModels(chosenProvider);
        const models = modelsRes.models ?? [];
        const pickedModel =
          models.find((m) => m.isDefault && m.isSelectable !== false)?.id ??
          models.find((m) => m.isSelectable !== false)?.id ??
          models[0]?.id;
        if (pickedModel) {
          const agent = await ws.agents.create({
            config: {
              provider: `${chosenProvider}/${pickedModel}`,
              systemPrompt: input.systemPrompt,
            },
            title: input.sessionTitle.slice(0, 60),
            labels: input.labels,
            prompt: input.prompt,
          });
          return { workspaceId: ws.id, agentId: agent.id };
        }
      } catch {
        // Fall through to CLI launch in the opened studio workspace
      }

      const { agentId } = await this.runInWorkspace({
        workspaceId: ws.id,
        title: input.sessionTitle,
        provider: chosenProvider,
        labels: input.labels,
        env: {},
        prompt: `${input.systemPrompt}\n\n${input.prompt}`,
      });
      return { workspaceId: ws.id, agentId };
    }

    const ws = await this.createLocalWorkspace({ cwd: input.studioDir, title: input.workspaceTitle });
    const { agentId } = await this.runInWorkspace({
      workspaceId: ws.workspaceId,
      title: input.sessionTitle,
      provider: input.provider?.trim() || "codex",
      labels: input.labels,
      env: {},
      prompt: `${input.systemPrompt}\n\n${input.prompt}`,
    });
    return { workspaceId: ws.workspaceId, agentId };
  }
}
