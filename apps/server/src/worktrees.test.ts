import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import { GitWorkspaceManager } from "./worktrees.js";

describe("GitWorkspaceManager", () => {
  it("creates an isolated branch and preserves a nested selected project path", async () => {
    const fixture = await gitFixture();
    const nested = path.join(fixture.repository, "apps", "web");
    const manager = new GitWorkspaceManager({
      projectRoots: [fixture.root],
      worktreeRoot: path.join(fixture.root, ".desk-worktrees"),
      now: () => new Date("2026-07-19T01:02:03.000Z"),
    });

    const inspection = manager.inspect(nested);
    assert.equal(inspection.isGit, true);
    assert.equal(inspection.dirty, false);
    assert.equal(inspection.recommendedStrategy, "worktree");
    assert.equal(inspection.relativePath, path.join("apps", "web"));

    const workspace = manager.prepare(nested, "abcd1234-session", "worktree");
    assert.equal(workspace.strategy, "worktree");
    assert.equal(workspace.branch, "desk/20260719-project-abcd1234");
    assert.equal(await fs.readFile(path.join(workspace.workingRoot, "index.txt"), "utf8"), "hello\n");
    assert.equal(git(fixture.repository, "status", "--porcelain"), "");

    await fs.writeFile(path.join(workspace.workingRoot, "index.txt"), "changed\n");
    assert.throws(
      () => manager.cleanup(workspace),
      (error) => error instanceof ClientSafeError && error.code === "worktree_has_changes",
    );
    const removed = manager.cleanup(workspace, true);
    assert.ok(removed.removedAt);
    await assert.rejects(() => fs.stat(workspace.worktreeRoot!));
  });

  it("uses direct mode for a dirty source in auto mode but permits an explicit isolated HEAD worktree", async () => {
    const fixture = await gitFixture();
    await fs.writeFile(path.join(fixture.repository, "README.md"), "dirty\n");
    const manager = new GitWorkspaceManager({
      projectRoots: [fixture.root],
      worktreeRoot: path.join(fixture.root, ".desk-worktrees"),
      now: () => new Date("2026-07-19T01:02:03.000Z"),
    });

    const direct = manager.prepare(fixture.repository, "direct000-session", "auto");
    assert.equal(direct.strategy, "direct");
    assert.equal(direct.sourceDirty, true);

    const isolated = manager.prepare(fixture.repository, "isolated-session", "worktree");
    assert.equal(isolated.strategy, "worktree");
    assert.equal(isolated.sourceDirty, true);
    assert.equal(await fs.readFile(path.join(isolated.workingRoot, "README.md"), "utf8"), "base\n");
    manager.cleanup(isolated, true);
  });

  it("keeps non-Git folders direct and rejects unknown strategies", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-worktree-non-git-"));
    const project = path.join(root, "project");
    await fs.mkdir(project);
    const manager = new GitWorkspaceManager({ projectRoots: [root], worktreeRoot: path.join(root, ".desk-worktrees") });
    assert.equal(manager.prepare(project, "session", "auto").strategy, "direct");
    assert.throws(
      () => manager.prepare(project, "session", "unknown"),
      (error) => error instanceof ClientSafeError && error.code === "invalid_workspace_strategy",
    );
  });
});

async function gitFixture(): Promise<{ root: string; repository: string }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-worktree-"));
  const repository = path.join(root, "project");
  await fs.mkdir(path.join(repository, "apps", "web"), { recursive: true });
  await fs.writeFile(path.join(repository, "README.md"), "base\n");
  await fs.writeFile(path.join(repository, "apps", "web", "index.txt"), "hello\n");
  git(repository, "init", "-b", "main");
  git(repository, "config", "user.name", "Desk Test");
  git(repository, "config", "user.email", "desk@example.test");
  git(repository, "add", ".");
  git(repository, "commit", "-m", "base");
  return { root, repository };
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}
