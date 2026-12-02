import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { ClientSafeError } from "@nas-copilot-desk/core";
import type { WorkspaceDirectory } from "./workspace.js";

const execFileAsync = promisify(execFile);
const GIT_CLONE_TIMEOUT_MS = 15 * 60 * 1000;
const GIT_OUTPUT_LIMIT_BYTES = 512 * 1024;
const MAX_PROJECT_NAME_LENGTH = 96;
const portableNameForbidden = /[<>:"/\\|?*\u0000-\u001F\u007F]/;
const githubSegment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

export interface WorkspaceProjectProvisionRequest {
  kind?: unknown;
  root?: unknown;
  name?: unknown;
  repository?: unknown;
}

export interface WorkspaceProjectProvisioner {
  provision(input: WorkspaceProjectProvisionRequest): Promise<WorkspaceDirectory>;
}

export type GitCloneRunner = (repository: string, destination: string) => Promise<void>;

export interface GitHubCloneCommand {
  executable: "gh";
  args: string[];
}

export function createWorkspaceProjectProvisioner(
  allowedRoots: string[],
  runGitClone: GitCloneRunner = createGitCloneRunner(),
): WorkspaceProjectProvisioner {
  const normalizedRoots = allowedRoots.map((root) => path.resolve(root));
  const pendingDestinations = new Set<string>();

  return {
    async provision(input) {
      if (input.kind !== "folder" && input.kind !== "clone") {
        throw new ClientSafeError(400, "invalid_project_kind", "Choose Git clone or a new folder.");
      }

      const requestedRoot = selectProjectRoot(input.root, normalizedRoots);
      const realRoot = await resolveProjectRoot(requestedRoot);
      const repository = input.kind === "clone" ? parseGitHubRepository(input.repository) : undefined;
      const name = validateProjectName(input.name, repository?.name);
      const destination = path.join(realRoot, name);
      const requestedDestination = path.join(requestedRoot, name);

      if (pendingDestinations.has(destination)) {
        throw new ClientSafeError(409, "project_creation_in_progress", "This project folder is already being created.");
      }
      pendingDestinations.add(destination);

      try {
        await assertProjectDestinationAvailable(destination);
        if (!repository) {
          await createProjectFolder(destination);
          return { name, path: requestedDestination, git: false };
        }

        return await cloneProject(repository.source, name, destination, requestedDestination, realRoot, runGitClone);
      } finally {
        pendingDestinations.delete(destination);
      }
    },
  };
}

export function inferGitHubProjectName(repository: unknown): string {
  return parseGitHubRepository(repository).name;
}

export function buildGitHubCloneCommand(repository: string, destination: string): GitHubCloneCommand {
  const target = parseGitHubRepository(repository);
  return {
    executable: "gh",
    args: ["repo", "clone", `${target.owner}/${target.name}`, destination, "--", "--origin", "origin"],
  };
}

async function cloneProject(
  repository: string,
  name: string,
  destination: string,
  requestedDestination: string,
  realRoot: string,
  runGitClone: GitCloneRunner,
): Promise<WorkspaceDirectory> {
  const temporaryDestination = path.join(realRoot, `.desk-clone-${randomUUID()}`);
  try {
    await runGitClone(repository, temporaryDestination);
    await assertClonedProject(temporaryDestination);
    await assertProjectDestinationAvailable(destination);
    await fs.rename(temporaryDestination, destination);
    return { name, path: requestedDestination, git: true };
  } catch (error) {
    if (error instanceof ClientSafeError) throw error;
    if (isNodeError(error, "EEXIST") || isNodeError(error, "ENOTEMPTY")) {
      throw new ClientSafeError(409, "project_already_exists", "A project folder with this name already exists.");
    }
    if (isNodeError(error, "ETIMEDOUT") || (error instanceof Error && "killed" in error && error.killed === true)) {
      throw new ClientSafeError(504, "project_clone_timed_out", "Git clone timed out before the repository was ready.");
    }
    throw new ClientSafeError(
      502,
      "project_clone_failed",
      "GitHub repository could not be cloned. Check repository access and the container GitHub login.",
    );
  } finally {
    await fs.rm(temporaryDestination, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function createProjectFolder(destination: string): Promise<void> {
  try {
    await fs.mkdir(destination);
  } catch (error) {
    if (isNodeError(error, "EEXIST")) {
      throw new ClientSafeError(409, "project_already_exists", "A project folder with this name already exists.");
    }
    if (isNodeError(error, "EACCES") || isNodeError(error, "EPERM")) {
      throw new ClientSafeError(403, "project_root_unwritable", "The project root cannot be written.");
    }
    throw new ClientSafeError(500, "project_folder_create_failed", "Project folder could not be created.");
  }
}

async function assertProjectDestinationAvailable(destination: string): Promise<void> {
  try {
    await fs.lstat(destination);
    throw new ClientSafeError(409, "project_already_exists", "A project folder with this name already exists.");
  } catch (error) {
    if (error instanceof ClientSafeError) throw error;
    if (isNodeError(error, "ENOENT")) return;
    if (isNodeError(error, "EACCES") || isNodeError(error, "EPERM")) {
      throw new ClientSafeError(403, "project_root_unreadable", "The project root cannot be inspected.");
    }
    throw new ClientSafeError(500, "project_destination_check_failed", "Project destination could not be checked.");
  }
}

async function assertClonedProject(destination: string): Promise<void> {
  try {
    const directory = await fs.stat(destination);
    if (!directory.isDirectory()) throw new Error("Clone destination is not a directory.");
    await fs.lstat(path.join(destination, ".git"));
  } catch {
    throw new ClientSafeError(502, "project_clone_incomplete", "Git clone finished without a usable repository.");
  }
}

function selectProjectRoot(value: unknown, allowedRoots: string[]): string {
  const root = value === undefined ? allowedRoots[0] : typeof value === "string" ? path.resolve(value) : undefined;
  if (!root) throw new ClientSafeError(400, "missing_project_root", "Project root is required.");
  const allowed = allowedRoots.find((candidate) => candidate === root);
  if (!allowed) throw new ClientSafeError(403, "project_root_not_allowed", "Project root is not allowed.");
  return allowed;
}

async function resolveProjectRoot(root: string): Promise<string> {
  try {
    const realRoot = await fs.realpath(root);
    const stat = await fs.stat(realRoot);
    if (!stat.isDirectory()) {
      throw new ClientSafeError(400, "project_root_not_directory", "Project root must be a directory.");
    }
    return realRoot;
  } catch (error) {
    if (error instanceof ClientSafeError) throw error;
    if (isNodeError(error, "ENOENT")) {
      throw new ClientSafeError(404, "project_root_not_found", "Project root was not found.");
    }
    if (isNodeError(error, "EACCES") || isNodeError(error, "EPERM")) {
      throw new ClientSafeError(403, "project_root_unreadable", "Project root cannot be read.");
    }
    throw new ClientSafeError(500, "project_root_resolve_failed", "Project root could not be resolved.");
  }
}

function validateProjectName(value: unknown, fallback?: string): string {
  const candidate = value === undefined || value === "" ? fallback : value;
  if (typeof candidate !== "string") {
    throw new ClientSafeError(400, "missing_project_name", "Project folder name is required.");
  }
  const name = candidate.normalize("NFC");
  if (
    name.length === 0
    || name.length > MAX_PROJECT_NAME_LENGTH
    || name.trim() !== name
    || name === "."
    || name === ".."
    || name.startsWith(".")
    || name.endsWith(".")
    || portableNameForbidden.test(name)
  ) {
    throw new ClientSafeError(400, "invalid_project_name", "Use a visible folder name without path separators or reserved characters.");
  }
  return name;
}

function parseGitHubRepository(value: unknown): { source: string; owner: string; name: string } {
  if (typeof value !== "string" || !value.trim()) {
    throw new ClientSafeError(400, "missing_repository", "GitHub repository URL is required.");
  }
  const source = value.trim();
  const ssh = /^git@github\.com:([^/]+)\/([^/]+)$/.exec(source);
  if (ssh) return parsedGitHubSource(source, ssh[1], ssh[2]);

  try {
    const url = new URL(source);
    const segments = url.pathname.split("/").filter(Boolean);
    if (
      url.protocol !== "https:"
      || url.hostname.toLowerCase() !== "github.com"
      || url.port
      || url.username
      || url.password
      || url.search
      || url.hash
      || segments.length !== 2
    ) {
      throw new Error("Not a supported GitHub URL.");
    }
    return parsedGitHubSource(source, segments[0], segments[1]);
  } catch (error) {
    if (error instanceof ClientSafeError) throw error;
    throw new ClientSafeError(
      400,
      "invalid_repository",
      "Use a GitHub SSH URL such as git@github.com:owner/repository.git or a GitHub HTTPS URL.",
    );
  }
}

function parsedGitHubSource(source: string, owner: string, repository: string): { source: string; owner: string; name: string } {
  const name = repository.endsWith(".git") ? repository.slice(0, -4) : repository;
  if (!githubSegment.test(owner) || !githubSegment.test(name)) {
    throw new ClientSafeError(400, "invalid_repository", "GitHub owner or repository name is invalid.");
  }
  return { source, owner, name };
}

function createGitCloneRunner(): GitCloneRunner {
  return async (repository, destination) => {
    const command = buildGitHubCloneCommand(repository, destination);
    try {
      await execFileAsync(command.executable, command.args, {
        encoding: "utf8",
        timeout: GIT_CLONE_TIMEOUT_MS,
        maxBuffer: GIT_OUTPUT_LIMIT_BYTES,
        env: {
          ...process.env,
          GH_PROMPT_DISABLED: "1",
          NO_COLOR: "1",
          LC_ALL: "C",
        },
      });
    } catch (error) {
      if (isNodeError(error, "ENOENT")) {
        throw new ClientSafeError(500, "gh_not_available", "GitHub CLI is not installed in the agent container.");
      }
      throw error;
    }
  };
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}
