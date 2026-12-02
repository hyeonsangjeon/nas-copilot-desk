import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ClientSafeError, redactForClient } from "@nas-copilot-desk/core";
import { resolveCanonicalWorkspaceDirectory, resolveWorkspaceDirectory } from "./workspace.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const GIT_OUTPUT_LIMIT_BYTES = 2 * 1024 * 1024;
const REVIEW_DIFF_LIMIT_CHARS = 750_000;
const UNTRACKED_PREVIEW_LIMIT_BYTES = 48 * 1024;
const MAX_CHANGED_FILES = 300;

export type WorkspaceFileStatus = "added" | "modified" | "deleted" | "renamed" | "copied" | "unmerged" | "untracked";

export interface WorkspaceReviewFile {
  path: string;
  previousPath?: string;
  status: WorkspaceFileStatus;
  staged: boolean;
  unstaged: boolean;
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

export interface WorkspaceReview {
  requestedPath: string;
  repositoryRoot?: string;
  isGit: boolean;
  branch?: string;
  head?: string;
  clean: boolean;
  files: WorkspaceReviewFile[];
  diff: string;
  diffTruncated: boolean;
  refreshedAt: string;
}

export interface GitCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface GitCommandRunner {
  (args: string[]): Promise<GitCommandResult>;
}

export interface WorkspaceReviewManager {
  review(candidate: unknown): Promise<WorkspaceReview>;
}

export function createWorkspaceReviewManager(
  allowedRoots: string[],
  commandRunner: GitCommandRunner = createGitCommandRunner("git"),
): WorkspaceReviewManager {
  return {
    async review(candidate) {
      if (typeof candidate !== "string" || !candidate.trim()) {
        throw new ClientSafeError(400, "workspace_review_path_required", "A working directory is required.");
      }
      const requested = await resolveWorkspaceDirectory(candidate.trim(), allowedRoots);
      const repoResult = await commandRunner(["-C", requested.realPath, "rev-parse", "--show-toplevel"]);
      if (repoResult.exitCode !== 0) return emptyReview(requested.requestedPath);

      const repositoryRoot = repoResult.stdout.trim();
      if (!path.isAbsolute(repositoryRoot)) {
        throw new ClientSafeError(502, "git_review_failed", "Git returned an invalid repository root.");
      }
      const resolvedRepo = await resolveCanonicalWorkspaceDirectory(repositoryRoot, allowedRoots);
      const baseArgs = ["-C", resolvedRepo.realPath];
      const [statusResult, branchResult, headResult, diffResult, numstatResult] = await Promise.all([
        commandRunner([...baseArgs, "status", "--porcelain=v1", "-z", "--untracked-files=all"]),
        commandRunner([...baseArgs, "rev-parse", "--abbrev-ref", "HEAD"]),
        commandRunner([...baseArgs, "rev-parse", "--short", "HEAD"]),
        commandRunner([...baseArgs, "diff", "--no-ext-diff", "--no-color", "--unified=3", "HEAD", "--"]),
        commandRunner([...baseArgs, "diff", "--no-ext-diff", "--no-color", "--numstat", "HEAD", "--"]),
      ]);
      if (statusResult.exitCode !== 0) throw gitReviewError(statusResult);

      const files = parsePorcelainStatus(statusResult.stdout).slice(0, MAX_CHANGED_FILES);
      applyNumstat(files, numstatResult.exitCode === 0 ? numstatResult.stdout : "");
      const untrackedDiff = await buildUntrackedDiff(resolvedRepo.realPath, files);
      const combinedDiff = [diffResult.exitCode === 0 ? diffResult.stdout.trimEnd() : "", untrackedDiff]
        .filter(Boolean)
        .join("\n\n");
      const { value: diff, truncated: diffTruncated } = truncateDiff(combinedDiff, REVIEW_DIFF_LIMIT_CHARS);

      return {
        requestedPath: requested.requestedPath,
        repositoryRoot: resolvedRepo.requestedPath,
        isGit: true,
        branch: cleanRef(branchResult.stdout),
        head: cleanRef(headResult.stdout),
        clean: files.length === 0,
        files,
        diff,
        diffTruncated,
        refreshedAt: new Date().toISOString(),
      };
    },
  };
}

export function parsePorcelainStatus(raw: string): WorkspaceReviewFile[] {
  const records = raw.split("\0");
  const files: WorkspaceReviewFile[] = [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (!record || record.length < 4) continue;
    const x = record[0];
    const y = record[1];
    const relativePath = record.slice(3);
    const renameLike = x === "R" || x === "C" || y === "R" || y === "C";
    const previousPath = renameLike ? records[index + 1] : undefined;
    if (renameLike) index += 1;
    const file: WorkspaceReviewFile = {
      path: sanitizeGitPath(relativePath),
      status: mapStatus(x, y),
      staged: x !== " " && x !== "?",
      unstaged: y !== " " || x === "?",
    };
    if (previousPath) file.previousPath = sanitizeGitPath(previousPath);
    files.push(file);
  }
  return files;
}

function createGitCommandRunner(executable: string): GitCommandRunner {
  return async (args) => {
    try {
      const result = await execFileAsync(executable, args, {
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: GIT_OUTPUT_LIMIT_BYTES,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
      });
      return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
    } catch (error) {
      const commandError = error as Error & { code?: number | string; stdout?: string; stderr?: string };
      if (typeof commandError.code === "number") {
        return {
          stdout: commandError.stdout ?? "",
          stderr: commandError.stderr ?? commandError.message,
          exitCode: commandError.code,
        };
      }
      throw new ClientSafeError(502, "git_review_failed", "Git review could not be completed.");
    }
  };
}

function emptyReview(requestedPath: string): WorkspaceReview {
  return {
    requestedPath,
    isGit: false,
    clean: true,
    files: [],
    diff: "",
    diffTruncated: false,
    refreshedAt: new Date().toISOString(),
  };
}

function mapStatus(x: string, y: string): WorkspaceFileStatus {
  if (x === "?" && y === "?") return "untracked";
  const code = x !== " " ? x : y;
  if (code === "A") return "added";
  if (code === "D") return "deleted";
  if (code === "R") return "renamed";
  if (code === "C") return "copied";
  if (code === "U" || x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) return "unmerged";
  return "modified";
}

function applyNumstat(files: WorkspaceReviewFile[], raw: string): void {
  const stats = new Map<string, { additions?: number; deletions?: number; binary: boolean }>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line) continue;
    const [added, deleted, ...pathParts] = line.split("\t");
    const filePath = pathParts.at(-1);
    if (!filePath) continue;
    const binary = added === "-" || deleted === "-";
    stats.set(filePath, {
      additions: binary ? undefined : Number(added),
      deletions: binary ? undefined : Number(deleted),
      binary,
    });
  }
  for (const file of files) Object.assign(file, stats.get(file.path));
}

async function buildUntrackedDiff(repositoryRoot: string, files: WorkspaceReviewFile[]): Promise<string> {
  const sections: string[] = [];
  for (const file of files.filter((item) => item.status === "untracked")) {
    const candidate = path.resolve(repositoryRoot, file.path);
    if (!candidate.startsWith(`${repositoryRoot}${path.sep}`)) continue;
    try {
      const realPath = await fs.realpath(candidate);
      if (!realPath.startsWith(`${repositoryRoot}${path.sep}`)) continue;
      const stat = await fs.stat(realPath);
      if (!stat.isFile()) continue;
      const handle = await fs.open(realPath, "r");
      try {
        const previewBytes = Math.min(stat.size, UNTRACKED_PREVIEW_LIMIT_BYTES);
        const buffer = Buffer.alloc(previewBytes);
        await handle.read(buffer, 0, previewBytes, 0);
        if (buffer.includes(0)) {
          file.binary = true;
          sections.push(`diff --git a/${file.path} b/${file.path}\nnew file mode 100644\nBinary file ${file.path}`);
          continue;
        }
        const content = buffer.toString("utf8").replace(/\r\n/g, "\n");
        const lines = content.split("\n");
        if (lines.at(-1) === "") lines.pop();
        file.additions = lines.length;
        file.deletions = 0;
        const suffix = stat.size > previewBytes ? "\n+... preview truncated ..." : "";
        sections.push([
          `diff --git a/${file.path} b/${file.path}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${file.path}`,
          `@@ -0,0 +1,${lines.length} @@`,
          `${lines.map((line) => `+${line}`).join("\n")}${suffix}`,
        ].join("\n"));
      } finally {
        await handle.close();
      }
    } catch {
      // A status entry can disappear while the agent is writing. Refresh will reconcile it.
    }
  }
  return sections.join("\n\n");
}

function truncateDiff(value: string, limit: number): { value: string; truncated: boolean } {
  if (value.length <= limit) return { value, truncated: false };
  const boundary = value.lastIndexOf("\n", limit);
  return {
    value: `${value.slice(0, boundary > 0 ? boundary : limit)}\n\n... diff truncated; refresh after narrowing the worktree ...`,
    truncated: true,
  };
}

function cleanRef(value: string): string | undefined {
  const cleaned = value.trim();
  return cleaned && cleaned !== "HEAD" ? cleaned : cleaned || undefined;
}

function sanitizeGitPath(value: string): string {
  return value.replace(/[\r\n\0]/g, "");
}

function gitReviewError(result: GitCommandResult): ClientSafeError {
  const detail = redactForClient(result.stderr || result.stdout).trim();
  return new ClientSafeError(502, "git_review_failed", detail || "Git review could not be completed.");
}
