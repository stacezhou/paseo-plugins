import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { promisify } from "node:util";
import { mergeBranchIntoTarget, previewGitMerge, resolveRepoAndBranch, worktreeProgressSummary } from "./git.ts";

const exec = promisify(execFile);

async function git(cwd: string, args: string[]) {
  const { stdout } = await exec("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

async function initTempRepo(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "paseo-mission-git-"));
  await git(dir, ["init", "-b", "main"]);
  await git(dir, ["config", "user.email", "test@paseo.local"]);
  await git(dir, ["config", "user.name", "Paseo Test"]);
  await writeFile(join(dir, "README.md"), "base\n", "utf8");
  await git(dir, ["add", "README.md"]);
  await git(dir, ["commit", "-m", "initial commit"]);
  return dir;
}

describe("git-branch driver helpers", () => {
  it("resolves HEAD / branch, previews clean commits & merges via squash into checked-out main", async () => {
    const repo = await initTempRepo();
    try {
      const resolved = await resolveRepoAndBranch(repo, "HEAD");
      assert.equal(resolved.targetBranch, "main");
      assert.match(resolved.baseCommit, /^[0-9a-f]{40}$/);

      // Create task branch freely and commit two changes
      await git(repo, ["checkout", "-b", "mission/feat-1"]);
      await writeFile(join(repo, "feature.txt"), "hello v4\n", "utf8");
      await git(repo, ["add", "feature.txt"]);
      await git(repo, ["commit", "-m", "add feature"]);
      await writeFile(join(repo, "feature.txt"), "hello v4 updated\n", "utf8");
      await git(repo, ["add", "feature.txt"]);
      await git(repo, ["commit", "-m", "update feature"]);

      const progress = await worktreeProgressSummary(repo, resolved.baseCommit);
      assert.match(progress, /update feature/);

      // Switch back to main
      await git(repo, ["checkout", "main"]);

      const preview = await previewGitMerge({
        repoPath: repo,
        worktreePath: null,
        branch: "mission/feat-1",
        targetBranch: "main",
        baseCommit: resolved.baseCommit,
      });
      assert.equal(preview.aheadCount, 2);
      assert.equal(preview.behindCount, 0);
      assert.equal(preview.filesChanged, 1);
      assert.equal(preview.hasConflict, false);

      const { mergedCommit } = await mergeBranchIntoTarget({
        repoPath: repo,
        worktreePath: null,
        branch: "mission/feat-1",
        targetBranch: "main",
        mode: "squash",
        commitMessage: "mission: feat-1",
      });
      assert.ok(mergedCommit);
      assert.equal(await readFile(join(repo, "feature.txt"), "utf8"), "hello v4 updated\n");
      assert.equal(await git(repo, ["log", "-1", "--format=%s"]), "mission: feat-1");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("merges cleanly into a non-checked-out target branch without disturbing the working tree", async () => {
    const repo = await initTempRepo();
    try {
      // Create target branch `release` and task branch `mission/rel-1`
      await git(repo, ["branch", "release"]);
      await git(repo, ["checkout", "-b", "mission/rel-1", "release"]);
      await writeFile(join(repo, "rel.txt"), "release payload\n", "utf8");
      await git(repo, ["add", "rel.txt"]);
      await git(repo, ["commit", "-m", "release change"]);

      // Stay checked out on main with a dirty untracked/modified file!
      await git(repo, ["checkout", "main"]);
      await writeFile(join(repo, "README.md"), "dirty main edit\n", "utf8");

      const { mergedCommit } = await mergeBranchIntoTarget({
        repoPath: repo,
        worktreePath: null,
        branch: "mission/rel-1",
        targetBranch: "release",
        mode: "merge",
        commitMessage: "mission: merge into release",
      });
      assert.ok(mergedCommit);
      assert.equal(await git(repo, ["rev-parse", "release"]), mergedCommit);
      // Verify working tree on main was untouched
      assert.equal(await readFile(join(repo, "README.md"), "utf8"), "dirty main edit\n");
      // Verify release branch has the merged file
      assert.equal(await git(repo, ["show", "release:rel.txt"]), "release payload");
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });

  it("detects merge conflicts in previewGitMerge and supports external mode pass-through", async () => {
    const repo = await initTempRepo();
    try {
      await git(repo, ["checkout", "-b", "mission/conflict"]);
      await writeFile(join(repo, "README.md"), "branch version\n", "utf8");
      await git(repo, ["add", "README.md"]);
      await git(repo, ["commit", "-m", "branch edit"]);

      await git(repo, ["checkout", "main"]);
      await writeFile(join(repo, "README.md"), "main version\n", "utf8");
      await git(repo, ["add", "README.md"]);
      await git(repo, ["commit", "-m", "main edit"]);

      const preview = await previewGitMerge({
        repoPath: repo,
        worktreePath: null,
        branch: "mission/conflict",
        targetBranch: "main",
        baseCommit: null,
      });
      assert.equal(preview.hasConflict, true);
      assert.equal(preview.behindCount, 1);

      await assert.rejects(
        () =>
          mergeBranchIntoTarget({
            repoPath: repo,
            worktreePath: null,
            branch: "mission/conflict",
            targetBranch: "main",
            mode: "squash",
            commitMessage: "should fail",
          }),
        /合并冲突/,
      );

      // External mode always succeeds (soft enforcement!)
      const ext = await mergeBranchIntoTarget({
        repoPath: repo,
        worktreePath: null,
        branch: "mission/conflict",
        targetBranch: "main",
        mode: "external",
        commitMessage: "external",
      });
      assert.ok(ext.mergedCommit);
    } finally {
      await rm(repo, { recursive: true, force: true });
    }
  });
});
