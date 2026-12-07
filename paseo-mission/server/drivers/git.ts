import { execFile } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

async function runGit(cwd: string, args: string[], timeout = 15_000): Promise<string> {
  const { stdout } = await exec("git", ["-C", cwd, ...args], {
    timeout,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return stdout;
}

export async function resolveRepoAndBranch(
  rawRepoPath: string,
  rawTargetBranch: string,
): Promise<{ repoPath: string; targetBranch: string; baseCommit: string }> {
  if (!isAbsolute(rawRepoPath)) {
    throw new Error("仓库路径必须是绝对路径。");
  }
  const repoPath = await realpath(rawRepoPath).catch(() => {
    throw new Error(`找不到仓库目录：${rawRepoPath}`);
  });
  const info = await stat(repoPath).catch(() => null);
  if (!info?.isDirectory()) {
    throw new Error(`仓库路径不是有效目录：${repoPath}`);
  }
  const inside = await runGit(repoPath, ["rev-parse", "--is-inside-work-tree"]).catch(() => {
    throw new Error(`目录不是有效的 Git 仓库：${repoPath}`);
  });
  if (inside.trim() !== "true") {
    throw new Error(`目录不是有效的 Git 工作树：${repoPath}`);
  }

  let targetBranch = rawTargetBranch.trim() || "HEAD";
  if (targetBranch === "HEAD") {
    const symbolic = await runGit(repoPath, ["symbolic-ref", "--short", "HEAD"]).catch(() => "");
    if (symbolic.trim()) targetBranch = symbolic.trim();
  }

  const baseCommit = (
    await runGit(repoPath, ["rev-parse", "--verify", "--end-of-options", `${targetBranch}^{commit}`]).catch(() => {
      throw new Error(`无法解析目标 Git 分支或引用：${targetBranch}`);
    })
  ).trim();

  return { repoPath, targetBranch, baseCommit };
}

export async function hasDirtyWorktree(cwd: string): Promise<boolean> {
  const status = await runGit(cwd, ["status", "--porcelain"]).catch(() => "");
  return status.trim().length > 0;
}

export async function worktreeProgressSummary(worktreePath: string, baseCommit: string | null): Promise<string> {
  const parts: string[] = [];
  const status = (await runGit(worktreePath, ["status", "--short"]).catch(() => "")).trim();
  if (status) parts.push(`Uncommitted changes:\n${status.slice(0, 1500)}`);
  const range = baseCommit ? `${baseCommit}..HEAD` : "-n 5";
  const logArgs = baseCommit ? ["log", range, "--oneline", "-n", "10"] : ["log", "-n", "5", "--oneline"];
  const log = (await runGit(worktreePath, logArgs).catch(() => "")).trim();
  if (log) parts.push(`Existing commits on this branch:\n${log.slice(0, 1500)}`);
  return parts.length > 0 ? parts.join("\n\n") : "No commits or modified files yet in this worktree.";
}

async function checkMergeConflict(
  repoPath: string,
  targetRef: string,
  sourceRef: string,
): Promise<{ hasConflict: boolean; conflictDetail: string | null; treeOid: string | null }> {
  try {
    const stdout = await runGit(repoPath, ["merge-tree", "--write-tree", targetRef, sourceRef]);
    const firstLine = stdout.trim().split("\n")[0]?.trim() || null;
    return { hasConflict: false, conflictDetail: null, treeOid: firstLine };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string };
    const output = `${failure.stdout ?? ""}\n${failure.stderr ?? ""}`.trim();
    if (failure.code === 1) {
      const conflictLines = output
        .split("\n")
        .filter((line) => line.includes("CONFLICT") || line.trim().length > 0)
        .slice(1, 8)
        .join("\n");
      return { hasConflict: true, conflictDetail: conflictLines || "与目标分支存在合并冲突。", treeOid: null };
    }
    return { hasConflict: false, conflictDetail: null, treeOid: null };
  }
}

export interface GitWritePreviewDetails {
  branch: string;
  targetBranch: string;
  baseCommit: string | null;
  headCommit: string | null;
  aheadCount: number;
  behindCount: number;
  commits: { sha: string; subject: string }[];
  diffStat: string;
  filesChanged: number;
  hasConflict: boolean;
  conflictDetail: string | null;
  dirtyWorktree: boolean;
  dirtyTargetRepo: boolean;
}

export async function previewGitMerge(input: {
  repoPath: string;
  worktreePath: string | null;
  branch: string;
  targetBranch: string;
  baseCommit: string | null;
}): Promise<GitWritePreviewDetails> {
  const { repoPath, targetBranch } = await resolveRepoAndBranch(input.repoPath, input.targetBranch);
  const branch = input.branch;

  const headCommit = (
    await runGit(repoPath, ["rev-parse", "--verify", "--end-of-options", `${branch}^{commit}`]).catch(() => "")
  ).trim() || null;

  const counts = (
    await runGit(repoPath, ["rev-list", "--left-right", "--count", `${targetBranch}...${branch}`]).catch(() => "0\t0")
  ).trim().split(/\s+/);
  const behindCount = Number.parseInt(counts[0] ?? "0", 10) || 0;
  const aheadCount = Number.parseInt(counts[1] ?? "0", 10) || 0;

  const logOut = (
    await runGit(repoPath, ["log", `${targetBranch}..${branch}`, "--format=%h\t%s", "-n", "20"]).catch(() => "")
  ).trim();
  const commits = logOut
    ? logOut.split("\n").map((line) => {
        const [sha, ...rest] = line.split("\t");
        return { sha: sha || "", subject: rest.join("\t") || "" };
      })
    : [];

  const diffStat = (await runGit(repoPath, ["diff", "--stat", `${targetBranch}...${branch}`]).catch(() => "")).trim();
  const numStat = (await runGit(repoPath, ["diff", "--numstat", `${targetBranch}...${branch}`]).catch(() => "")).trim();
  const filesChanged = numStat ? numStat.split("\n").filter(Boolean).length : 0;

  const [dirtyWorktree, dirtyTargetRepo, conflict] = await Promise.all([
    input.worktreePath ? hasDirtyWorktree(input.worktreePath) : Promise.resolve(false),
    hasDirtyWorktree(repoPath),
    headCommit ? checkMergeConflict(repoPath, targetBranch, branch) : Promise.resolve({ hasConflict: false, conflictDetail: null, treeOid: null }),
  ]);

  return {
    branch,
    targetBranch,
    baseCommit: input.baseCommit,
    headCommit,
    aheadCount,
    behindCount,
    commits,
    diffStat,
    filesChanged,
    hasConflict: conflict.hasConflict,
    conflictDetail: conflict.conflictDetail,
    dirtyWorktree,
    dirtyTargetRepo,
  };
}

export async function mergeBranchIntoTarget(input: {
  repoPath: string;
  worktreePath: string | null;
  branch: string;
  targetBranch: string;
  mode: "squash" | "merge" | "external";
  commitMessage: string;
}): Promise<{ mergedCommit: string | null }> {
  const { repoPath, targetBranch } = await resolveRepoAndBranch(input.repoPath, input.targetBranch);

  if (input.mode === "external") {
    const currentHead = (await runGit(repoPath, ["rev-parse", "--verify", `${targetBranch}^{commit}`]).catch(() => "")).trim() || null;
    return { mergedCommit: currentHead };
  }

  if (input.worktreePath && (await hasDirtyWorktree(input.worktreePath))) {
    throw new Error("工作区还有未提交的改动，请先在分支提交后再执行写入合入。");
  }

  const branchHead = (
    await runGit(repoPath, ["rev-parse", "--verify", "--end-of-options", `${input.branch}^{commit}`]).catch(() => {
      throw new Error(`找不到源分支：${input.branch}`);
    })
  ).trim();

  const targetHead = (
    await runGit(repoPath, ["rev-parse", "--verify", "--end-of-options", `${targetBranch}^{commit}`]).catch(() => {
      throw new Error(`找不到目标分支：${targetBranch}`);
    })
  ).trim();

  if (branchHead === targetHead) return { mergedCommit: targetHead };

  const conflict = await checkMergeConflict(repoPath, targetBranch, input.branch);
  if (conflict.hasConflict) {
    throw new Error(`分支 ${input.branch} 与 ${targetBranch} 存在合并冲突：\n${conflict.conflictDetail ?? ""}`);
  }

  const checkedOut = (await runGit(repoPath, ["symbolic-ref", "--short", "HEAD"]).catch(() => "")).trim();
  if (checkedOut === targetBranch) {
    if (await hasDirtyWorktree(repoPath)) {
      throw new Error(`主仓库当前检出在 ${targetBranch} 且存在未提交改动，为防覆盖已拒绝自动合入。`);
    }
    if (input.mode === "squash") {
      await runGit(repoPath, ["merge", "--squash", "--", input.branch]);
      const staged = (await runGit(repoPath, ["diff", "--cached", "--name-only"])).trim();
      if (staged) await runGit(repoPath, ["commit", "-m", input.commitMessage]);
    } else {
      await runGit(repoPath, ["merge", "--no-ff", "-m", input.commitMessage, "--", input.branch]);
    }
    return { mergedCommit: (await runGit(repoPath, ["rev-parse", "HEAD"])).trim() };
  }

  if (!conflict.treeOid) {
    throw new Error(`目标分支 ${targetBranch} 未检出且当前 Git 不支持无工作区合并，请先切换分支或选外部已合入。`);
  }
  const parents = input.mode === "merge" ? ["-p", targetHead, "-p", branchHead] : ["-p", targetHead];
  const newCommit = (await runGit(repoPath, ["commit-tree", conflict.treeOid, ...parents, "-m", input.commitMessage])).trim();
  await runGit(repoPath, ["update-ref", `refs/heads/${targetBranch}`, newCommit, targetHead]);
  return { mergedCommit: newCommit };
}
