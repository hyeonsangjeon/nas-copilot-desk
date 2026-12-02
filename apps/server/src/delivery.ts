import { spawnSync } from "node:child_process";
import fs from "node:fs";
import type { DeliveryCheck, DeliveryPullRequest, DeliveryStatus, SessionWorkspace } from "@nas-copilot-desk/core";
import { ClientSafeError } from "@nas-copilot-desk/core";

const COMMAND_TIMEOUT_MS = 120_000;
const STATUS_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

export interface DeliveryCommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type DeliveryCommandRunner = (
  executable: string,
  args: string[],
  cwd: string,
  timeoutMs: number,
) => DeliveryCommandResult;

export interface DeliveryManagerOptions {
  gitExecutable?: string;
  ghExecutable?: string;
  run?: DeliveryCommandRunner;
}

export class DeliveryManager {
  private readonly gitExecutable: string;
  private readonly ghExecutable: string;
  private readonly runCommand: DeliveryCommandRunner;

  constructor(options: DeliveryManagerOptions = {}) {
    this.gitExecutable = options.gitExecutable ?? "git";
    this.ghExecutable = options.ghExecutable ?? "gh";
    this.runCommand = options.run ?? defaultCommandRunner;
  }

  status(workspace: SessionWorkspace): DeliveryStatus {
    const eligibility = deliveryEligibility(workspace);
    if (!eligibility.eligible) return emptyStatus(eligibility.reason);
    const cwd = eligibility.cwd!;
    const branch = workspace.branch!;
    const baseBranch = workspace.baseBranch ?? "main";
    const lines = this.git(["status", "--porcelain=v1", "--untracked-files=all"], cwd).stdout
      .split("\n")
      .filter(Boolean);
    const stagedFiles = lines.filter((line) => line[0] !== " " && line[0] !== "?").length;
    const untrackedFiles = lines.filter((line) => line.startsWith("??")).length;
    const remoteConfigured = this.gitOptional(["remote", "get-url", "origin"], cwd).status === 0;
    const remoteRef = `refs/remotes/origin/${branch}`;
    const pushed = remoteConfigured && this.gitOptional(["rev-parse", "--verify", "--quiet", remoteRef], cwd).status === 0;
    const counts = pushed
      ? parseAheadBehind(this.gitOptional(["rev-list", "--left-right", "--count", `${remoteRef}...HEAD`], cwd).stdout)
      : { ahead: countCommits(this.gitOptional(["rev-list", "--count", `${workspace.baseCommit ?? baseBranch}..HEAD`], cwd).stdout), behind: 0 };
    const ghInstalled = this.runCommand(this.ghExecutable, ["--version"], cwd, STATUS_TIMEOUT_MS).status === 0;
    const ghAvailable = ghInstalled
      && this.runCommand(this.ghExecutable, ["auth", "status", "--hostname", "github.com"], cwd, STATUS_TIMEOUT_MS).status === 0;
    const pr = ghAvailable ? this.readPullRequest(cwd, branch) : undefined;
    const checks = pr?.checks ?? [];
    const checksPassed = checks.every((check) => check.status === "passed" || check.status === "skipped");
    return {
      eligible: true,
      branch,
      baseBranch,
      baseCommit: workspace.baseCommit,
      dirtyFiles: lines.length,
      stagedFiles,
      untrackedFiles,
      ahead: counts.ahead,
      behind: counts.behind,
      remoteConfigured,
      pushed,
      ghAvailable,
      pullRequest: pr?.pullRequest,
      checks,
      checksPassed,
      mergeConfirmation: pr?.pullRequest ? `MERGE #${pr.pullRequest.number}` : undefined,
      refreshedAt: new Date().toISOString(),
    };
  }

  commit(workspace: SessionWorkspace, messageInput: unknown): DeliveryStatus {
    const { cwd } = requireDeliveryWorkspace(workspace);
    const message = validateCommitMessage(messageInput);
    this.git(["add", "--all"], cwd);
    const cached = this.gitOptional(["diff", "--cached", "--quiet"], cwd);
    if (cached.status === 0) throw new ClientSafeError(409, "nothing_to_commit", "There are no changes to commit.");
    if (cached.status !== 1) throw commandError("git_diff_failed", cached);
    this.git(["commit", "-m", message], cwd, COMMAND_TIMEOUT_MS);
    return this.status(workspace);
  }

  push(workspace: SessionWorkspace): DeliveryStatus {
    const { cwd, branch } = requireDeliveryWorkspace(workspace);
    if (this.git(["status", "--porcelain=v1", "--untracked-files=all"], cwd).stdout.trim()) {
      throw new ClientSafeError(409, "uncommitted_changes", "Commit or discard worktree changes before pushing.");
    }
    if (this.gitOptional(["remote", "get-url", "origin"], cwd).status !== 0) {
      throw new ClientSafeError(409, "origin_missing", "This repository has no origin remote.");
    }
    this.git(["push", "--set-upstream", "origin", `HEAD:refs/heads/${branch}`], cwd, COMMAND_TIMEOUT_MS);
    return this.status(workspace);
  }

  createPullRequest(
    workspace: SessionWorkspace,
    titleInput: unknown,
    bodyInput: unknown,
    draftInput: unknown,
  ): DeliveryStatus {
    const { cwd, branch } = requireDeliveryWorkspace(workspace);
    const current = this.status(workspace);
    if (!current.ghAvailable) throw new ClientSafeError(409, "gh_unavailable", "GitHub CLI is not installed or authenticated.");
    if (current.dirtyFiles > 0) throw new ClientSafeError(409, "uncommitted_changes", "Commit worktree changes before opening a pull request.");
    if (!current.pushed) throw new ClientSafeError(409, "branch_not_pushed", "Push the isolated branch before opening a pull request.");
    if (current.pullRequest) throw new ClientSafeError(409, "pull_request_exists", "This branch already has a pull request.");
    const title = validateSingleLine(titleInput, "pull_request_title", 120, "Pull request title");
    const body = validateBody(bodyInput);
    if (typeof draftInput !== "boolean") throw new ClientSafeError(400, "invalid_pull_request_draft", "Draft must be true or false.");
    const args = [
      "pr", "create",
      "--title", title,
      "--body", body,
      "--base", workspace.baseBranch ?? "main",
      "--head", branch,
      ...(draftInput ? ["--draft"] : []),
    ];
    this.gh(args, cwd, COMMAND_TIMEOUT_MS);
    return this.status(workspace);
  }

  merge(workspace: SessionWorkspace, confirmationInput: unknown, methodInput: unknown): DeliveryStatus {
    const { cwd } = requireDeliveryWorkspace(workspace);
    const current = this.status(workspace);
    const pullRequest = current.pullRequest;
    if (!pullRequest || pullRequest.state !== "OPEN") {
      throw new ClientSafeError(409, "pull_request_not_open", "An open pull request is required before merging.");
    }
    if (pullRequest.draft) throw new ClientSafeError(409, "pull_request_is_draft", "Mark the pull request ready before merging.");
    if (!current.checksPassed) throw new ClientSafeError(409, "checks_not_passed", "Required checks are not all complete and passing.");
    if (pullRequest.mergeState !== "CLEAN") {
      throw new ClientSafeError(409, "pull_request_not_mergeable", `GitHub reports merge state ${pullRequest.mergeState || "UNKNOWN"}.`);
    }
    if (current.dirtyFiles > 0) throw new ClientSafeError(409, "uncommitted_changes", "The worktree must be clean before merging.");
    const confirmation = typeof confirmationInput === "string" ? confirmationInput.trim() : "";
    if (confirmation !== current.mergeConfirmation) {
      throw new ClientSafeError(400, "merge_confirmation_mismatch", `Type ${current.mergeConfirmation} to confirm this merge.`);
    }
    const method = methodInput ?? "squash";
    if (method !== "merge" && method !== "squash" && method !== "rebase") {
      throw new ClientSafeError(400, "invalid_merge_method", "Merge method must be merge, squash, or rebase.");
    }
    this.gh(["pr", "merge", String(pullRequest.number), `--${method}`], cwd, COMMAND_TIMEOUT_MS);
    return this.status(workspace);
  }

  private readPullRequest(cwd: string, branch: string): { pullRequest: DeliveryPullRequest; checks: DeliveryCheck[] } | undefined {
    const result = this.runCommand(this.ghExecutable, [
      "pr", "view", branch,
      "--json", "number,url,state,isDraft,mergeStateStatus,headRefName,baseRefName,statusCheckRollup",
    ], cwd, STATUS_TIMEOUT_MS);
    if (result.status !== 0) return undefined;
    try {
      const value = JSON.parse(result.stdout) as Record<string, unknown>;
      const number = Number(value.number);
      if (!Number.isSafeInteger(number) || number <= 0 || typeof value.url !== "string") return undefined;
      return {
        pullRequest: {
          number,
          url: value.url,
          state: typeof value.state === "string" ? value.state : "UNKNOWN",
          draft: value.isDraft === true,
          mergeState: typeof value.mergeStateStatus === "string" ? value.mergeStateStatus : "UNKNOWN",
          headBranch: typeof value.headRefName === "string" ? value.headRefName : branch,
          baseBranch: typeof value.baseRefName === "string" ? value.baseRefName : "main",
        },
        checks: parseChecks(value.statusCheckRollup),
      };
    } catch {
      return undefined;
    }
  }

  private git(args: string[], cwd: string, timeout = STATUS_TIMEOUT_MS): DeliveryCommandResult {
    const result = this.runCommand(this.gitExecutable, ["-C", cwd, ...args], cwd, timeout);
    if (result.status !== 0) throw commandError("git_command_failed", result);
    return result;
  }

  private gitOptional(args: string[], cwd: string): DeliveryCommandResult {
    return this.runCommand(this.gitExecutable, ["-C", cwd, ...args], cwd, STATUS_TIMEOUT_MS);
  }

  private gh(args: string[], cwd: string, timeout = STATUS_TIMEOUT_MS): DeliveryCommandResult {
    const result = this.runCommand(this.ghExecutable, args, cwd, timeout);
    if (result.status !== 0) throw commandError("github_command_failed", result);
    return result;
  }
}

function deliveryEligibility(workspace: SessionWorkspace): { eligible: boolean; reason?: string; cwd?: string } {
  if (workspace.strategy !== "worktree" || !workspace.managed || !workspace.worktreeRoot) {
    return { eligible: false, reason: "Review & Ship is available only for Desk-managed isolated worktrees." };
  }
  if (workspace.removedAt) return { eligible: false, reason: "This isolated worktree has been removed." };
  if (!workspace.branch || !/^desk\/[A-Za-z0-9._/-]+$/.test(workspace.branch)) {
    return { eligible: false, reason: "The managed branch name is invalid." };
  }
  let cwd: string;
  try {
    cwd = fs.realpathSync(workspace.worktreeRoot);
  } catch {
    return { eligible: false, reason: "The isolated worktree folder is unavailable." };
  }
  return { eligible: true, cwd };
}

function requireDeliveryWorkspace(workspace: SessionWorkspace): { cwd: string; branch: string } {
  const eligibility = deliveryEligibility(workspace);
  if (!eligibility.eligible || !eligibility.cwd || !workspace.branch) {
    throw new ClientSafeError(409, "delivery_not_eligible", eligibility.reason ?? "This session cannot be shipped.");
  }
  return { cwd: eligibility.cwd, branch: workspace.branch };
}

function emptyStatus(reason: string | undefined): DeliveryStatus {
  return {
    eligible: false,
    reason,
    dirtyFiles: 0,
    stagedFiles: 0,
    untrackedFiles: 0,
    ahead: 0,
    behind: 0,
    remoteConfigured: false,
    pushed: false,
    ghAvailable: false,
    checks: [],
    checksPassed: false,
    refreshedAt: new Date().toISOString(),
  };
}

function validateCommitMessage(input: unknown): string {
  return validateSingleLine(input, "invalid_commit_message", 120, "Commit message");
}

function validateSingleLine(input: unknown, code: string, maxLength: number, label: string): string {
  if (typeof input !== "string") throw new ClientSafeError(400, code, `${label} is required.`);
  const value = input.trim().replace(/\s+/g, " ");
  if (!value || value.length > maxLength) throw new ClientSafeError(400, code, `${label} must be 1 to ${maxLength} characters.`);
  return value;
}

function validateBody(input: unknown): string {
  if (input === undefined || input === null || input === "") return "Created from a NAS Copilot Desk isolated worktree.";
  if (typeof input !== "string" || input.length > 10_000 || /\0/.test(input)) {
    throw new ClientSafeError(400, "invalid_pull_request_body", "Pull request body must be 10,000 characters or fewer.");
  }
  return input;
}

function parseAheadBehind(output: string): { ahead: number; behind: number } {
  const [behindValue, aheadValue] = output.trim().split(/\s+/).map(Number);
  return {
    ahead: Number.isSafeInteger(aheadValue) && aheadValue >= 0 ? aheadValue : 0,
    behind: Number.isSafeInteger(behindValue) && behindValue >= 0 ? behindValue : 0,
  };
}

function countCommits(output: string): number {
  const value = Number(output.trim());
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

function parseChecks(input: unknown): DeliveryCheck[] {
  if (!Array.isArray(input)) return [];
  return input.slice(0, 100).flatMap((item, index) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const check = item as Record<string, unknown>;
    const name = [check.name, check.context, check.workflowName].find((value) => typeof value === "string" && value.trim());
    const state = String(check.conclusion ?? check.state ?? check.status ?? "").toUpperCase();
    const status: DeliveryCheck["status"] =
      ["SUCCESS", "COMPLETED"].includes(state) ? "passed"
        : ["NEUTRAL", "SKIPPED"].includes(state) ? "skipped"
          : ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED"].includes(state) ? "failed"
            : ["EXPECTED", "IN_PROGRESS", "QUEUED", "PENDING", "WAITING", "REQUESTED"].includes(state) ? "pending"
              : "unknown";
    const link = [check.detailsUrl, check.targetUrl, check.link].find((value) => typeof value === "string") as string | undefined;
    return [{ name: typeof name === "string" ? name : `Check ${index + 1}`, status, link }];
  });
}

function commandError(code: string, result: DeliveryCommandResult): ClientSafeError {
  const detail = (result.stderr || result.stdout).trim().replace(/https?:\/\/[^\s@]+@/g, "https://").slice(0, 500);
  return new ClientSafeError(409, code, detail || "The delivery command failed.");
}

function defaultCommandRunner(executable: string, args: string[], cwd: string, timeoutMs: number): DeliveryCommandResult {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: MAX_OUTPUT_BYTES,
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    status: result.status ?? (result.error ? 1 : 0),
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? result.error?.message ?? "",
  };
}
