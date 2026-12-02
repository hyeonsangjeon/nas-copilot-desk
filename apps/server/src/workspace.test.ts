import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import { listWorkspaceDirectories, listWorkspaceProjects } from "./workspace.js";

describe("workspace directory discovery", () => {
  it("lists visible real directories and marks Git projects", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-workspace-"));
    await fs.mkdir(path.join(root, "project-a", ".git"), { recursive: true });
    await fs.mkdir(path.join(root, "project-a", "src"), { recursive: true });
    await fs.mkdir(path.join(root, "project-a", "docs"), { recursive: true });
    await fs.mkdir(path.join(root, "project-a", ".cache"), { recursive: true });
    await fs.mkdir(path.join(root, "project-a", "node_modules"), { recursive: true });
    await fs.mkdir(path.join(root, "project-b"), { recursive: true });
    await fs.mkdir(path.join(root, ".hidden"), { recursive: true });
    await fs.mkdir(path.join(root, "node_modules"), { recursive: true });

    const projects = await listWorkspaceProjects([root]);
    assert.deepEqual(projects, [
      { name: "project-a", path: path.join(root, "project-a"), git: true },
      { name: "project-b", path: path.join(root, "project-b"), git: false },
    ]);

    const listing = await listWorkspaceDirectories(path.join(root, "project-a"), [root]);
    assert.equal(listing.parent, path.join(root, "project-a"));
    assert.deepEqual(listing.directories.map((directory) => directory.name), ["docs", "src"]);
  });

  it("rejects traversal outside allowed roots, including symlink escapes", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-workspace-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "desk-outside-"));
    await fs.symlink(outside, path.join(root, "escape"));

    await assert.rejects(
      () => listWorkspaceDirectories(outside, [root]),
      (error) => error instanceof ClientSafeError && error.code === "project_root_not_allowed",
    );
    await assert.rejects(
      () => listWorkspaceDirectories(path.join(root, "escape"), [root]),
      (error) => error instanceof ClientSafeError && error.code === "project_root_not_allowed",
    );
  });

  it("reports missing paths without exposing filesystem details", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-workspace-"));
    await assert.rejects(
      () => listWorkspaceDirectories(path.join(root, "missing"), [root]),
      (error) => error instanceof ClientSafeError && error.code === "workspace_path_not_found" && error.statusCode === 404,
    );
  });
});
