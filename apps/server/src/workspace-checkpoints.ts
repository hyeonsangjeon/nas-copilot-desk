import { execFile, spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { ClientSafeError, redactForClient } from "@nas-copilot-desk/core";
import { resolveCanonicalWorkspaceDirectory, resolveWorkspaceDirectory } from "./workspace.js";

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 60_000;
const GIT_OUTPUT_LIMIT_BYTES = 64 * 1024 * 1024;
const MAX_CHECKPOINTS_PER_SESSION = 30;
const CHECKPOINT_REF_ROOT = "refs/nas-copilot-desk/checkpoints";

export interface WorkspaceCheckpoint {
  checkpointId: string;
  sessionId: string;
  commit: string;
  label: string;
  createdAt: string;
  automatic: boolean;
  changedFiles: number;
}

export interface WorkspaceCheckpointRestore {
  restored: WorkspaceCheckpoint;
  safetyCheckpoint: WorkspaceCheckpoint;
  checkpoints: WorkspaceCheckpoint[];
}

export interface WorkspaceCheckpointManager {
  list(candidate: unknown, sessionId: unknown): Promise<WorkspaceCheckpoint[]>;
  create(candidate: unknown, sessionId: unknown, label?: unknown): Promise<WorkspaceCheckpoint[]>;
  restore(candidate: unknown, sessionId: unknown, checkpointId: unknown): Promise<WorkspaceCheckpointRestore>;
  remove(candidate: unknown, sessionId: unknown, checkpointId: unknown): Promise<WorkspaceCheckpoint[]>;
}

export function createWorkspaceCheckpointManager(allowedRoots: string[]): WorkspaceCheckpointManager {
  return {
    async list(candidate, sessionId) {
      const root = await resolveRepository(candidate, allowedRoots);
      return listCheckpoints(root, validateSessionId(sessionId));
    },
    async create(candidate, sessionId, label) {
      const root = await resolveRepository(candidate, allowedRoots);
      const safeSessionId = validateSessionId(sessionId);
      await createCheckpoint(root, safeSessionId, validateLabel(label), false);
      await pruneCheckpoints(root, safeSessionId);
      return listCheckpoints(root, safeSessionId);
    },
    async restore(candidate, sessionId, checkpointId) {
      const root = await resolveRepository(candidate, allowedRoots);
      const safeSessionId = validateSessionId(sessionId);
      const safeCheckpointId = validateCheckpointId(checkpointId);
      const checkpoints = await listCheckpoints(root, safeSessionId);
      const restored = checkpoints.find((checkpoint) => checkpoint.checkpointId === safeCheckpointId);
      if (!restored) throw new ClientSafeError(404, "checkpoint_not_found", "Checkpoint was not found.");

      const safetyCheckpoint = await createCheckpoint(
        root,
        safeSessionId,
        `Before restoring ${restored.label}`,
        true,
      );
      const patch = await git(root, ["diff", "--binary", "--full-index", safetyCheckpoint.commit, restored.commit, "--"]);
      if (patch.stdout) await applyGitPatch(root, patch.stdout);
      await pruneCheckpoints(root, safeSessionId);
      return {
        restored,
        safetyCheckpoint,
        checkpoints: await listCheckpoints(root, safeSessionId),
      };
    },
    async remove(candidate, sessionId, checkpointId) {
      const root = await resolveRepository(candidate, allowedRoots);
      const safeSessionId = validateSessionId(sessionId);
      const safeCheckpointId = validateCheckpointId(checkpointId);
      const ref = checkpointRef(safeSessionId, safeCheckpointId);
      const existing = await git(root, ["show-ref", "--verify", "--hash", ref], true);
      if (existing.exitCode !== 0) throw new ClientSafeError(404, "checkpoint_not_found", "Checkpoint was not found.");
      await git(root, ["update-ref", "-d", ref]);
      return listCheckpoints(root, safeSessionId);
    },
  };
}

async function createCheckpoint(
  root: string,
  sessionId: string,
  label: string,
  automatic: boolean,
): Promise<WorkspaceCheckpoint> {
  const checkpointId = randomUUID();
  const indexFile = path.join(os.tmpdir(), `nas-copilot-desk-${checkpointId}.index`);
  const base = (await git(root, ["rev-parse", "HEAD"])).stdout.trim();
  const env = {
    GIT_INDEX_FILE: indexFile,
    GIT_AUTHOR_NAME: "NAS Copilot Desk",
    GIT_AUTHOR_EMAIL: "checkpoint@nas-copilot-desk.invalid",
    GIT_COMMITTER_NAME: "NAS Copilot Desk",
    GIT_COMMITTER_EMAIL: "checkpoint@nas-copilot-desk.invalid",
  };
  try {
    await git(root, ["read-tree", base], false, env);
    await git(root, ["add", "-A", "--", "."], false, env);
    const tree = (await git(root, ["write-tree"], false, env)).stdout.trim();
    const subject = `${automatic ? "Desk auto checkpoint" : "Desk checkpoint"}: ${label}`;
    const commit = (
      await git(root, ["-c", "commit.gpgsign=false", "commit-tree", tree, "-p", base, "-m", subject], false, env)
    ).stdout.trim();
    await git(root, ["update-ref", checkpointRef(sessionId, checkpointId), commit]);
    const changedFiles = countPaths((await git(root, ["diff", "--name-only", base, commit, "--"])).stdout);
    return {
      checkpointId,
      sessionId,
      commit,
      label,
      createdAt: new Date().toISOString(),
      automatic,
      changedFiles,
    };
  } finally {
    await fs.rm(indexFile, { force: true }).catch(() => undefined);
  }
}

async function listCheckpoints(root: string, sessionId: string): Promise<WorkspaceCheckpoint[]> {
  const prefix = `${CHECKPOINT_REF_ROOT}/${sessionId}/`;
  const result = await git(root, [
    "for-each-ref",
    "--sort=-creatordate",
    "--format=%(refname)%00%(objectname)%00%(creatordate:iso-strict)%00%(subject)",
    prefix,
  ]);
  const checkpoints: WorkspaceCheckpoint[] = [];
  for (const row of result.stdout.split(/\r?\n/)) {
    if (!row) continue;
    const [ref, commit, createdAt, subject] = row.split("\0");
    if (!ref?.startsWith(prefix) || !commit || !subject) continue;
    const checkpointId = ref.slice(prefix.length);
    if (!/^[0-9a-f-]{36}$/i.test(checkpointId)) continue;
    const automatic = subject.startsWith("Desk auto checkpoint: ");
    const label = subject.replace(/^Desk (?:auto )?checkpoint:\s*/, "") || "Checkpoint";
    const base = (await git(root, ["rev-parse", `${commit}^`], true)).stdout.trim();
    const changedFiles = base
      ? countPaths((await git(root, ["diff", "--name-only", base, commit, "--"])).stdout)
      : 0;
    checkpoints.push({ checkpointId, sessionId, commit, label, createdAt, automatic, changedFiles });
  }
  return checkpoints;
}

async function pruneCheckpoints(root: string, sessionId: string): Promise<void> {
  const checkpoints = await listCheckpoints(root, sessionId);
  await Promise.all(checkpoints.slice(MAX_CHECKPOINTS_PER_SESSION).map((checkpoint) => (
    git(root, ["update-ref", "-d", checkpointRef(sessionId, checkpoint.checkpointId)]).then(() => undefined)
  )));
}

async function resolveRepository(candidate: unknown, allowedRoots: string[]): Promise<string> {
  if (typeof candidate !== "string" || !candidate.trim()) {
    throw new ClientSafeError(400, "checkpoint_path_required", "A working directory is required.");
  }
  const requested = await resolveWorkspaceDirectory(candidate.trim(), allowedRoots);
  const topLevel = await git(requested.realPath, ["rev-parse", "--show-toplevel"], true);
  if (topLevel.exitCode !== 0 || !topLevel.stdout.trim()) {
    throw new ClientSafeError(409, "checkpoint_not_git", "Checkpoints require a Git repository.");
  }
  return (await resolveCanonicalWorkspaceDirectory(topLevel.stdout.trim(), allowedRoots)).realPath;
}

function validateSessionId(input: unknown): string {
  if (typeof input !== "string" || !/^[A-Za-z0-9-]{1,80}$/.test(input)) {
    throw new ClientSafeError(400, "invalid_checkpoint_session", "Checkpoint session id is invalid.");
  }
  return input;
}

function validateCheckpointId(input: unknown): string {
  if (typeof input !== "string" || !/^[0-9a-f-]{36}$/i.test(input)) {
    throw new ClientSafeError(400, "invalid_checkpoint_id", "Checkpoint id is invalid.");
  }
  return input;
}

function validateLabel(input: unknown): string {
  if (input === undefined) return `Manual ${new Date().toLocaleString("en-CA", { hour12: false })}`;
  if (typeof input !== "string") throw new ClientSafeError(400, "invalid_checkpoint_label", "Checkpoint label must be text.");
  const label = input.replace(/[\r\n]+/g, " ").trim();
  if (label.length === 0 || label.length > 100) {
    throw new ClientSafeError(400, "invalid_checkpoint_label", "Checkpoint label must be between 1 and 100 characters.");
  }
  return redactForClient(label);
}

function checkpointRef(sessionId: string, checkpointId: string): string {
  return `${CHECKPOINT_REF_ROOT}/${sessionId}/${checkpointId}`;
}

function countPaths(output: string): number {
  return output.split(/\r?\n/).filter(Boolean).length;
}

interface GitResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

async function git(
  cwd: string,
  args: string[],
  allowFailure = false,
  extraEnv: Record<string, string> = {},
): Promise<GitResult> {
  try {
    const result = await execFileAsync("git", ["-C", cwd, ...args], {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_OUTPUT_LIMIT_BYTES,
      env: { ...process.env, ...extraEnv, LC_ALL: "C" },
    });
    return { stdout: result.stdout, stderr: result.stderr, exitCode: 0 };
  } catch (error) {
    const commandError = error as Error & { code?: number | string; stdout?: string; stderr?: string };
    if (allowFailure && typeof commandError.code === "number") {
      return { stdout: commandError.stdout ?? "", stderr: commandError.stderr ?? "", exitCode: commandError.code };
    }
    throw new ClientSafeError(
      502,
      "checkpoint_git_failed",
      redactForClient(commandError.stderr?.trim() || commandError.message || "Git checkpoint command failed."),
    );
  }
}

async function applyGitPatch(root: string, patch: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const child = spawn("git", ["-C", root, "apply", "--binary", "--whitespace=nowarn", "-"], {
      stdio: ["pipe", "ignore", "pipe"],
      env: { ...process.env, LC_ALL: "C" },
    });
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), GIT_TIMEOUT_MS);
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 32_000) stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new ClientSafeError(502, "checkpoint_restore_failed", redactForClient(error.message)));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new ClientSafeError(409, "checkpoint_restore_failed", redactForClient(stderr.trim() || "Checkpoint could not be restored.")));
    });
    child.stdin.end(patch);
  });
}
