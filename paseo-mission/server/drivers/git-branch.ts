import { mergeBranchIntoTarget, previewGitMerge, resolveRepoAndBranch } from "./git.ts";
import type { ResourceDriver } from "./types.ts";

export interface GitOps {
  resolveRepoAndBranch: typeof resolveRepoAndBranch;
  previewGitMerge: typeof previewGitMerge;
  mergeBranchIntoTarget: typeof mergeBranchIntoTarget;
}

const defaultGitOps: GitOps = {
  resolveRepoAndBranch,
  previewGitMerge,
  mergeBranchIntoTarget,
};

/**
 * Built-in `git-branch` resource driver:
 * - Creating a new branch & committing to the current task branch are completely FREE (`acquire(shared, persistent)` auto-approved).
 * - Merging a branch back into the target branch (e.g. `main`) is a `write` operation (`approval.write = "manual"` by default).
 */
export function createGitBranchDriver(git: GitOps = defaultGitOps): ResourceDriver {
  return {
    type: "git-branch",
    label: "Git 分支",
    description: "自由创建分支与提交（acquire 共享持久签出隔离 worktree）；合入目标分支（如 main）需发起 write 写操作审批。",
    acquireOrder: 10,
    defaultPolicy: {
      allowedModes: ["shared", "exclusive"],
      defaultMode: "shared",
      defaultLifetime: "persistent",
      defaultAcquire: false,
      approval: { shared: "auto", exclusive: "manual", write: "manual" },
    },

    async onAcquire({ resource, item, operation, goal, runtime }) {
      const rawRepoPath = String(item.config?.repoPath ?? resource.config.repoPath ?? "").trim();
      const rawTargetBranch = String(item.config?.targetBranch ?? item.name ?? "HEAD").trim();
      if (!rawRepoPath) throw new Error(`Git 分支资源「${resource.name}」缺少 repoPath 配置。`);

      const resolved = await git.resolveRepoAndBranch(rawRepoPath, rawTargetBranch);
      const shortKey = runtime.id().slice(0, 12);
      const branch = `mission/${shortKey}`;
      const ws = await runtime.adapter.createWorktree({
        repoPath: resolved.repoPath,
        targetBranch: resolved.targetBranch,
        branchName: branch,
        slug: `mission-${shortKey}`,
        title: (goal?.title ?? operation.ownerLabel ?? branch).slice(0, 60),
      });

      const grantState = {
        repoPath: resolved.repoPath,
        targetBranch: resolved.targetBranch,
        branch,
        baseCommit: resolved.baseCommit,
        workspaceId: ws.workspaceId,
        worktreePath: ws.worktreePath,
      };

      return {
        grantState,
        context: {
          workspaceId: ws.workspaceId,
          cwd: ws.worktreePath,
          promptHints: [
            `Git workspace (${resource.name}): you are on a fresh branch \`${branch}\` branched off \`${resolved.targetBranch}\` (resourceId: \`${resource.id}\`, handleId: \`${operation.id}\`). Creating branches and committing on your branch are completely free. Do NOT merge into \`${resolved.targetBranch}\` directly — when ready to merge into \`${resolved.targetBranch}\`, call \`resource_write\` with \`resourceId: "${resource.id}"\`, \`sourceHandleId: "${operation.id}"\`, and a summary/checks payload.`,
          ],
        },
      };
    },

    async previewWrite({ resource, item, operation, sourceHandle, payload }) {
      const handleState = (sourceHandle?.grantState ?? {}) as Record<string, unknown>;
      const repoPath = String(payload.repoPath ?? handleState.repoPath ?? item?.config?.repoPath ?? resource.config.repoPath ?? "").trim();
      const targetBranch = String(payload.targetBranch ?? handleState.targetBranch ?? item?.config?.targetBranch ?? item?.name ?? "HEAD").trim();
      const branch = String(payload.branch ?? handleState.branch ?? "").trim();
      const worktreePath = typeof (payload.worktreePath ?? handleState.worktreePath) === "string"
        ? String(payload.worktreePath ?? handleState.worktreePath)
        : null;
      const baseCommit = typeof (payload.baseCommit ?? handleState.baseCommit) === "string"
        ? String(payload.baseCommit ?? handleState.baseCommit)
        : null;

      if (!repoPath || !branch) {
        return {
          opId: operation.id,
          driverType: "git-branch",
          summary: operation.reason || "缺少 repoPath 或源分支名，无法预览 Diff。",
          details: { repoPath, targetBranch, branch },
          warnings: ["缺少 Git 仓库路径或源分支信息"],
          canApply: false,
        };
      }

      const details = await git.previewGitMerge({ repoPath, worktreePath, branch, targetBranch, baseCommit });
      const warnings: string[] = [];
      if (details.hasConflict) warnings.push(`存在合并冲突：${details.conflictDetail ?? "请先解决冲突"}`);
      if (details.dirtyWorktree) warnings.push("工作区还有未提交改动");
      if (details.dirtyTargetRepo) warnings.push("主仓库存在未提交改动");
      if (details.behindCount > 0) warnings.push(`落后 ${details.targetBranch} 基线 ${details.behindCount} 个提交`);

      return {
        opId: operation.id,
        driverType: "git-branch",
        summary: `${details.branch} → ${details.targetBranch}（+${details.aheadCount} 提交，${details.filesChanged} 个文件）`,
        details: details as unknown as Record<string, unknown>,
        warnings,
        canApply: !details.hasConflict && !details.dirtyWorktree,
      };
    },

    async applyWrite({ resource, item, operation, sourceHandle, payload }) {
      const handleState = (sourceHandle?.grantState ?? {}) as Record<string, unknown>;
      const repoPath = String(payload.repoPath ?? handleState.repoPath ?? item?.config?.repoPath ?? resource.config.repoPath ?? "").trim();
      const targetBranch = String(payload.targetBranch ?? handleState.targetBranch ?? item?.config?.targetBranch ?? item?.name ?? "HEAD").trim();
      const branch = String(payload.branch ?? handleState.branch ?? "").trim();
      const worktreePath = typeof (payload.worktreePath ?? handleState.worktreePath) === "string"
        ? String(payload.worktreePath ?? handleState.worktreePath)
        : null;
      const rawMode = payload.mode;
      const mode: "squash" | "merge" | "external" = rawMode === "merge" || rawMode === "external" ? rawMode : "squash";
      const commitMessage = typeof payload.commitMessage === "string" && payload.commitMessage.trim()
        ? payload.commitMessage.trim()
        : `mission: ${operation.ownerLabel || branch}`;

      if (!repoPath || !branch) {
        throw new Error("缺少 repoPath 或源分支，无法执行 Git 写入合入。");
      }

      const { mergedCommit } = await git.mergeBranchIntoTarget({
        repoPath,
        worktreePath,
        branch,
        targetBranch,
        mode,
        commitMessage,
      });
      return { mergedCommit, mode, branch, targetBranch };
    },
  };
}

export const gitBranchDriver = createGitBranchDriver();
