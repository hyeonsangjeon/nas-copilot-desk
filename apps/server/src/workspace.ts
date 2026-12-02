import fs from "node:fs/promises";
import type { Dirent } from "node:fs";
import path from "node:path";
import { assertAllowedProjectRoot, ClientSafeError } from "@nas-copilot-desk/core";

export interface WorkspaceDirectory {
  name: string;
  path: string;
  git: boolean;
}

export interface WorkspaceDirectoryListing {
  parent: string;
  directories: WorkspaceDirectory[];
}

export interface ResolvedWorkspaceDirectory {
  requestedPath: string;
  realPath: string;
}

const ignoredDirectoryNames = new Set(["node_modules"]);

export async function listWorkspaceProjects(allowedRoots: string[]): Promise<WorkspaceDirectory[]> {
  const projects: WorkspaceDirectory[] = [];
  for (const root of allowedRoots) {
    try {
      const listing = await listWorkspaceDirectories(root, allowedRoots);
      projects.push(...listing.directories);
    } catch (error) {
      if (error instanceof ClientSafeError && error.code === "workspace_path_not_found") continue;
      throw error;
    }
  }

  return uniqueDirectories(projects).sort(compareDirectories);
}

export async function listWorkspaceDirectories(candidate: string, allowedRoots: string[]): Promise<WorkspaceDirectoryListing> {
  const { requestedPath, realPath } = await resolveWorkspaceDirectory(candidate, allowedRoots);

  let entries: Dirent[];
  try {
    entries = await fs.readdir(realPath, { withFileTypes: true });
  } catch (error) {
    throw workspaceFsError(error);
  }

  const directories = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith(".") && !ignoredDirectoryNames.has(entry.name))
      .map(async (entry) => ({
        name: entry.name,
        path: path.join(requestedPath, entry.name),
        git: await hasGitMetadata(path.join(realPath, entry.name)),
      })),
  );

  return {
    parent: requestedPath,
    directories: directories.sort(compareDirectories),
  };
}

export async function resolveWorkspaceDirectory(candidate: string, allowedRoots: string[]): Promise<ResolvedWorkspaceDirectory> {
  const requestedPath = assertAllowedProjectRoot(candidate, allowedRoots);
  const realPath = await resolveExistingDirectory(requestedPath);
  const realRoots = await resolveExistingRoots(allowedRoots);
  if (realRoots.length === 0) {
    throw new ClientSafeError(404, "workspace_path_not_found", "Workspace root was not found.");
  }
  assertAllowedProjectRoot(realPath, realRoots);
  return { requestedPath, realPath };
}

export async function resolveCanonicalWorkspaceDirectory(
  canonicalCandidate: string,
  allowedRoots: string[],
): Promise<ResolvedWorkspaceDirectory> {
  const realRoots = await resolveExistingRoots(allowedRoots);
  if (realRoots.length === 0) {
    throw new ClientSafeError(404, "workspace_path_not_found", "Workspace root was not found.");
  }
  const realPath = await resolveExistingDirectory(canonicalCandidate);
  assertAllowedProjectRoot(realPath, realRoots);
  return { requestedPath: realPath, realPath };
}

async function resolveExistingDirectory(candidate: string): Promise<string> {
  try {
    const realPath = await fs.realpath(candidate);
    const stat = await fs.stat(realPath);
    if (!stat.isDirectory()) {
      throw new ClientSafeError(400, "workspace_path_not_directory", "Workspace path must be a directory.");
    }
    return realPath;
  } catch (error) {
    if (error instanceof ClientSafeError) throw error;
    throw workspaceFsError(error);
  }
}

async function resolveExistingRoots(roots: string[]): Promise<string[]> {
  const resolved = await Promise.all(
    roots.map(async (root) => {
      try {
        return await fs.realpath(root);
      } catch (error) {
        if (isNodeError(error, "ENOENT")) return undefined;
        throw workspaceFsError(error);
      }
    }),
  );
  return resolved.filter((root): root is string => Boolean(root));
}

async function hasGitMetadata(directory: string): Promise<boolean> {
  try {
    await fs.lstat(path.join(directory, ".git"));
    return true;
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return false;
    return false;
  }
}

function workspaceFsError(error: unknown): ClientSafeError {
  if (isNodeError(error, "ENOENT")) {
    return new ClientSafeError(404, "workspace_path_not_found", "Workspace path was not found.");
  }
  if (isNodeError(error, "EACCES") || isNodeError(error, "EPERM")) {
    return new ClientSafeError(403, "workspace_path_unreadable", "Workspace path cannot be read.");
  }
  return new ClientSafeError(500, "workspace_read_failed", "Workspace directory could not be read.");
}

function isNodeError(error: unknown, code: string): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error && error.code === code;
}

function uniqueDirectories(directories: WorkspaceDirectory[]): WorkspaceDirectory[] {
  return [...new Map(directories.map((directory) => [directory.path, directory])).values()];
}

function compareDirectories(left: WorkspaceDirectory, right: WorkspaceDirectory): number {
  return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
}
