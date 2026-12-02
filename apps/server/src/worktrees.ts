import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  ClientSafeError,
  assertAllowedProjectRoot,
  validateWorkspaceStrategy,
  type SessionWorkspace,
  type WorkspaceStrategy,
} from "@nas-copilot-desk/core";

const MAX_GIT_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface ProjectWorkspaceInspection {
  sourceRoot: string;
  isGit: boolean;
  repositoryRoot?: string;
  relativePath?: string;
  branch?: string;
  head?: string;
  dirty: boolean;
  recommendedStrategy: "direct" | "worktree";
}

export interface WorkspaceManager {
  inspect(sourceRoot: string): ProjectWorkspaceInspection;
  prepare(sourceRoot: string, sessionId: string, strategy?: unknown): SessionWorkspace;
  validate(workspace: SessionWorkspace): SessionWorkspace;
  cleanup(workspace: SessionWorkspace, force?: boolean): SessionWorkspace;
}

export interface GitWorkspaceManagerOptions {
  projectRoots: string[];
  worktreeRoot?: string;
  gitExecutable?: string;
  now?: () => Date;
}

export class GitWorkspaceManager implements WorkspaceManager {
  private readonly gitExecutable: string;
  private readonly now: () => Date;
  private readonly worktreeRoot?: string;

  constructor(private readonly options: GitWorkspaceManagerOptions) {
    this.gitExecutable = options.gitExecutable ?? "git";
    this.now = options.now ?? (() => new Date());
    if (options.worktreeRoot && !path.isAbsolute(options.worktreeRoot)) {
      throw new ClientSafeError(500, "invalid_worktree_root", "Managed worktree root must be absolute.");
    }
    this.worktreeRoot = options.worktreeRoot ? path.resolve(options.worktreeRoot) : undefined;
  }

  inspect(sourceRoot: string): ProjectWorkspaceInspection {
    const allowedSource = assertAllowedProjectRoot(sourceRoot, this.options.projectRoots);
    if (!fs.existsSync(allowedSource)) return directInspection(allowedSource);
    const repositoryResult = this.git(allowedSource, ["rev-parse", "--show-toplevel"], true);
    if (!repositoryResult.ok) return directInspection(allowedSource);
    const allowedRoots = expandRealRoots(this.options.projectRoots);
    const repositoryRoot = assertAllowedProjectRoot(
      realPathOrResolve(repositoryResult.stdout.trim()),
      allowedRoots,
    );
    const head = this.git(repositoryRoot, ["rev-parse", "HEAD"]).stdout.trim();
    const branchResult = this.git(repositoryRoot, ["symbolic-ref", "--quiet", "--short", "HEAD"], true);
    const status = this.git(repositoryRoot, ["status", "--porcelain=v1", "--untracked-files=normal"]).stdout;
    const dirty = status.trim().length > 0;
    const realSource = realPathOrResolve(allowedSource);
    const relativePath = path.relative(repositoryRoot, realSource);
    return {
      sourceRoot: allowedSource,
      isGit: true,
      repositoryRoot,
      relativePath: relativePath || undefined,
      branch: branchResult.ok ? branchResult.stdout.trim() : undefined,
      head,
      dirty,
      recommendedStrategy: !dirty && this.worktreeRoot ? "worktree" : "direct",
    };
  }

  prepare(sourceRoot: string, sessionId: string, strategyInput?: unknown): SessionWorkspace {
    const strategy = validateWorkspaceStrategy(strategyInput);
    const inspection = this.inspect(sourceRoot);
    if (strategy === "direct" || !inspection.isGit || (strategy === "auto" && inspection.dirty)) {
      return directWorkspace(inspection);
    }
    if (!this.worktreeRoot || !inspection.repositoryRoot || !inspection.head) {
      if (strategy === "auto") return directWorkspace(inspection);
      throw new ClientSafeError(409, "worktree_unavailable", "An isolated worktree is not available for this project.");
    }

    const repositoryName = safeSlug(path.basename(inspection.repositoryRoot)) || "project";
    const shortId = sessionId.replace(/[^a-zA-Z0-9]/g, "").slice(0, 8).toLowerCase();
    const date = this.now().toISOString().slice(0, 10).replaceAll("-", "");
    const branch = `desk/${date}-${repositoryName}-${shortId}`;
    const worktreeRoot = path.join(this.worktreeRoot, repositoryName, shortId);
    fs.mkdirSync(path.dirname(worktreeRoot), { recursive: true, mode: 0o700 });
    if (fs.existsSync(worktreeRoot)) {
      throw new ClientSafeError(409, "worktree_path_exists", "The isolated worktree path already exists.");
    }
    this.git(inspection.repositoryRoot, [
      "worktree",
      "add",
      "--no-track",
      "-b",
      branch,
      worktreeRoot,
      inspection.head,
    ]);
    const workingRoot = inspection.relativePath
      ? path.join(worktreeRoot, inspection.relativePath)
      : worktreeRoot;
    if (!fs.existsSync(workingRoot)) {
      this.git(inspection.repositoryRoot, ["worktree", "remove", "--force", worktreeRoot], true);
      throw new ClientSafeError(409, "worktree_subdirectory_missing", "The selected project path is not present in the worktree.");
    }
    return {
      strategy: "worktree",
      sourceRoot: inspection.sourceRoot,
      workingRoot,
      managed: true,
      repositoryRoot: inspection.repositoryRoot,
      worktreeRoot,
      relativePath: inspection.relativePath,
      branch,
      baseBranch: inspection.branch,
      baseCommit: inspection.head,
      sourceDirty: inspection.dirty,
      createdAt: this.now().toISOString(),
    };
  }

  validate(workspace: SessionWorkspace): SessionWorkspace {
    const sourceRoot = assertAllowedProjectRoot(workspace.sourceRoot, this.options.projectRoots);
    if (workspace.strategy === "direct") {
      const workingRoot = assertAllowedProjectRoot(workspace.workingRoot, this.options.projectRoots);
      return { ...workspace, sourceRoot, workingRoot, managed: false };
    }
    if (!this.worktreeRoot || !workspace.managed || !workspace.repositoryRoot || !workspace.worktreeRoot) {
      throw new ClientSafeError(500, "invalid_stored_workspace", "Stored managed worktree metadata is incomplete.");
    }
    const repositoryRoot = assertAllowedProjectRoot(
      workspace.repositoryRoot,
      expandRealRoots(this.options.projectRoots),
    );
    const worktreeRoot = path.resolve(workspace.worktreeRoot);
    const workingRoot = path.resolve(workspace.workingRoot);
    if (!isWithin(worktreeRoot, this.worktreeRoot) || !isWithin(workingRoot, worktreeRoot)) {
      throw new ClientSafeError(500, "invalid_stored_workspace", "Stored managed worktree path is outside the configured root.");
    }
    return { ...workspace, sourceRoot, repositoryRoot, worktreeRoot, workingRoot };
  }

  cleanup(workspace: SessionWorkspace, force = false): SessionWorkspace {
    if (workspace.strategy !== "worktree" || !workspace.managed || !workspace.repositoryRoot || !workspace.worktreeRoot) {
      throw new ClientSafeError(409, "workspace_not_managed", "This session does not own an isolated worktree.");
    }
    if (workspace.removedAt) return workspace;
    const status = this.git(workspace.worktreeRoot, ["status", "--porcelain=v1", "--untracked-files=normal"], true);
    if (!status.ok && !fs.existsSync(workspace.worktreeRoot)) {
      return { ...workspace, removedAt: this.now().toISOString() };
    }
    if (status.stdout.trim() && !force) {
      throw new ClientSafeError(409, "worktree_has_changes", "Review or ship the worktree changes before removing it.");
    }
    const args = ["worktree", "remove"];
    if (force) args.push("--force");
    args.push(workspace.worktreeRoot);
    this.git(workspace.repositoryRoot, args);
    return { ...workspace, removedAt: this.now().toISOString() };
  }

  private git(cwd: string, args: string[], allowFailure = false): GitResult {
    const result = spawnSync(this.gitExecutable, ["-C", cwd, ...args], {
      encoding: "utf8",
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const output: GitResult = {
      ok: result.status === 0 && !result.error,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
    if (!output.ok && !allowFailure) {
      throw new ClientSafeError(409, "git_worktree_failed", safeGitError(output.stderr || result.error?.message));
    }
    return output;
  }
}

function directInspection(sourceRoot: string): ProjectWorkspaceInspection {
  return {
    sourceRoot,
    isGit: false,
    dirty: false,
    recommendedStrategy: "direct",
  };
}

function directWorkspace(inspection: ProjectWorkspaceInspection): SessionWorkspace {
  return {
    strategy: "direct",
    sourceRoot: inspection.sourceRoot,
    workingRoot: inspection.sourceRoot,
    managed: false,
    repositoryRoot: inspection.repositoryRoot,
    relativePath: inspection.relativePath,
    branch: inspection.branch,
    baseBranch: inspection.branch,
    baseCommit: inspection.head,
    sourceDirty: inspection.dirty,
  };
}

function safeSlug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 36);
}

function safeGitError(value: string | undefined): string {
  const firstLine = value?.split(/\r?\n/, 1)[0]?.trim();
  return firstLine ? `Git could not prepare the isolated worktree: ${firstLine.slice(0, 240)}` : "Git could not prepare the isolated worktree.";
}

interface GitResult {
  ok: boolean;
  stdout: string;
  stderr: string;
}

function isWithin(candidate: string, root: string): boolean {
  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`);
}

function realPathOrResolve(candidate: string): string {
  try {
    return fs.realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

function expandRealRoots(roots: string[]): string[] {
  const expanded = new Set<string>();
  for (const root of roots) {
    expanded.add(path.resolve(root));
    expanded.add(realPathOrResolve(root));
  }
  return [...expanded];
}
