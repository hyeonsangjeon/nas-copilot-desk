import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import {
  buildGitHubCloneCommand,
  createWorkspaceProjectProvisioner,
  inferGitHubProjectName,
  type GitCloneRunner,
} from "./workspace-provision.js";

describe("workspace project provisioning", () => {
  it("creates a visible empty folder directly under an allowed project root", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-provision-"));
    try {
      const provisioner = createWorkspaceProjectProvisioner([root]);
      const project = await provisioner.provision({ kind: "folder", root, name: "새 작업 폴더" });

      assert.deepEqual(project, {
        name: "새 작업 폴더",
        path: path.join(root, "새 작업 폴더"),
        git: false,
      });
      assert.equal((await fs.stat(project.path)).isDirectory(), true);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("clones a GitHub SSH repository through an isolated temporary destination", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-provision-"));
    const calls: Array<{ repository: string; destination: string }> = [];
    const runner: GitCloneRunner = async (repository, destination) => {
      calls.push({ repository, destination });
      await fs.mkdir(path.join(destination, ".git"), { recursive: true });
      await fs.writeFile(path.join(destination, "README.md"), "ready");
    };
    try {
      const provisioner = createWorkspaceProjectProvisioner([root], runner);
      const project = await provisioner.provision({
        kind: "clone",
        root,
        repository: "git@github.com:example/sample-app.git",
      });

      assert.deepEqual(project, {
        name: "sample-app",
        path: path.join(root, "sample-app"),
        git: true,
      });
      assert.equal(calls.length, 1);
      assert.equal(calls[0].repository, "git@github.com:example/sample-app.git");
      assert.match(path.basename(calls[0].destination), /^\.desk-clone-/);
      assert.equal(await fs.readFile(path.join(project.path, "README.md"), "utf8"), "ready");
      assert.deepEqual((await fs.readdir(root)).sort(), ["sample-app"]);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("accepts GitHub HTTPS repositories and derives their folder names", () => {
    assert.equal(inferGitHubProjectName("https://github.com/example/sample-app.git"), "sample-app");
    assert.equal(inferGitHubProjectName("git@github.com:example/sample-app.git"), "sample-app");
    assert.deepEqual(
      buildGitHubCloneCommand("git@github.com:example/sample-app.git", "/workspace/.desk-clone-id"),
      {
        executable: "gh",
        args: [
          "repo",
          "clone",
          "example/sample-app",
          "/workspace/.desk-clone-id",
          "--",
          "--origin",
          "origin",
        ],
      },
    );
  });

  it("rejects non-GitHub sources, traversal names, roots outside the allowlist, and collisions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-provision-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "desk-provision-outside-"));
    const provisioner = createWorkspaceProjectProvisioner([root], async () => undefined);
    try {
      await assert.rejects(
        () => provisioner.provision({ kind: "clone", root, repository: "file:///tmp/repository" }),
        hasClientError("invalid_repository", 400),
      );
      await assert.rejects(
        () => provisioner.provision({ kind: "folder", root, name: "../escape" }),
        hasClientError("invalid_project_name", 400),
      );
      await assert.rejects(
        () => provisioner.provision({ kind: "folder", root: outside, name: "blocked" }),
        hasClientError("project_root_not_allowed", 403),
      );

      await fs.mkdir(path.join(root, "existing"));
      await assert.rejects(
        () => provisioner.provision({ kind: "folder", root, name: "existing" }),
        hasClientError("project_already_exists", 409),
      );
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("removes an incomplete temporary clone when Git fails", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-provision-"));
    const runner: GitCloneRunner = async (_repository, destination) => {
      await fs.mkdir(destination, { recursive: true });
      await fs.writeFile(path.join(destination, "partial"), "incomplete");
      throw new Error("private command details");
    };
    try {
      const provisioner = createWorkspaceProjectProvisioner([root], runner);
      await assert.rejects(
        () => provisioner.provision({
          kind: "clone",
          root,
          repository: "git@github.com:example/sample-app.git",
        }),
        hasClientError("project_clone_failed", 502),
      );
      assert.deepEqual(await fs.readdir(root), []);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});

function hasClientError(code: string, statusCode: number): (error: unknown) => boolean {
  return (error) => error instanceof ClientSafeError
    && error.code === code
    && error.statusCode === statusCode;
}
