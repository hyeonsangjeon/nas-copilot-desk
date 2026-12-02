import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { ClientSafeError, type SessionWorkspace } from "@nas-copilot-desk/core";
import { DeliveryManager, type DeliveryCommandResult } from "./delivery.js";

describe("DeliveryManager", () => {
  it("refuses direct workspaces without running Git or GitHub commands", () => {
    let called = false;
    const manager = new DeliveryManager({ run: () => { called = true; return ok(); } });
    const status = manager.status({ strategy: "direct", sourceRoot: "/workspace/project", workingRoot: "/workspace/project", managed: false });
    assert.equal(status.eligible, false);
    assert.equal(called, false);
  });

  it("runs a gated fixed-argv commit, push, PR, checks, and squash merge flow", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "desk-delivery-"));
    const calls: Array<{ executable: string; args: string[] }> = [];
    let dirty = true;
    let pushed = false;
    let pullRequest = false;
    let merged = false;
    const run = (executable: string, args: string[]): DeliveryCommandResult => {
      calls.push({ executable, args: [...args] });
      const command = executable === "git" ? args.slice(2) : args;
      if (executable === "gh" && command[0] === "--version") return ok("gh version 2");
      if (executable === "gh" && command[0] === "auth") return ok("Logged in to github.com");
      if (executable === "git" && command[0] === "status") return ok(dirty ? " M src/app.ts\n?? notes.txt\n" : "");
      if (executable === "git" && command[0] === "remote") return ok("git@github.com:example/repo.git\n");
      if (executable === "git" && command[0] === "rev-parse") return pushed ? ok("abc123\n") : fail();
      if (executable === "git" && command[0] === "rev-list" && command.includes("--count")) return ok("1\n");
      if (executable === "git" && command[0] === "rev-list") return ok("0\t0\n");
      if (executable === "git" && command[0] === "add") return ok();
      if (executable === "git" && command[0] === "diff") return fail(1);
      if (executable === "git" && command[0] === "commit") { dirty = false; return ok("committed"); }
      if (executable === "git" && command[0] === "push") { pushed = true; return ok("pushed"); }
      if (executable === "gh" && command[0] === "pr" && command[1] === "create") { pullRequest = true; return ok("https://github.com/example/repo/pull/42"); }
      if (executable === "gh" && command[0] === "pr" && command[1] === "merge") { merged = true; return ok("merged"); }
      if (executable === "gh" && command[0] === "pr" && command[1] === "view") {
        if (!pullRequest) return fail();
        return ok(JSON.stringify({
          number: 42,
          url: "https://github.com/example/repo/pull/42",
          state: merged ? "MERGED" : "OPEN",
          isDraft: false,
          mergeStateStatus: "CLEAN",
          headRefName: workspace.branch,
          baseRefName: "main",
          statusCheckRollup: [{ name: "tests", conclusion: "SUCCESS", detailsUrl: "https://github.com/example/check" }],
        }));
      }
      return ok();
    };
    const workspace: SessionWorkspace = {
      strategy: "worktree",
      sourceRoot: "/workspace/project",
      workingRoot: cwd,
      worktreeRoot: cwd,
      repositoryRoot: "/workspace/project",
      managed: true,
      branch: "desk/20260719-project-abcdef",
      baseBranch: "main",
      baseCommit: "base123",
    };
    const manager = new DeliveryManager({ run });
    assert.equal(manager.status(workspace).dirtyFiles, 2);
    assert.equal(manager.commit(workspace, "Ship V5").dirtyFiles, 0);
    assert.equal(manager.push(workspace).pushed, true);
    const prStatus = manager.createPullRequest(workspace, "Ship V5", "Validated in isolated worktree.", false);
    assert.equal(prStatus.pullRequest?.number, 42);
    assert.equal(prStatus.checksPassed, true);
    assert.throws(
      () => manager.merge(workspace, "MERGE wrong", "squash"),
      (error) => error instanceof ClientSafeError && error.code === "merge_confirmation_mismatch",
    );
    assert.equal(manager.merge(workspace, "MERGE #42", "squash").pullRequest?.state, "MERGED");
    assert.ok(calls.some((call) => call.executable === "git" && call.args.includes("HEAD:refs/heads/desk/20260719-project-abcdef")));
    assert.ok(calls.some((call) => call.executable === "gh" && call.args.join(" ") === "pr merge 42 --squash"));
    await fs.rm(cwd, { recursive: true, force: true });
  });

  it("does not advertise Review & Ship when GitHub CLI is installed but signed out", async () => {
    const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "desk-delivery-auth-"));
    const run = (executable: string, args: string[]): DeliveryCommandResult => {
      const command = executable === "git" ? args.slice(2) : args;
      if (executable === "git" && command[0] === "status") return ok("");
      if (executable === "git" && command[0] === "remote") return ok("git@github.com:example/repo.git\n");
      if (executable === "git" && command[0] === "rev-parse") return fail();
      if (executable === "git" && command[0] === "rev-list") return ok("0\n");
      if (executable === "gh" && command[0] === "--version") return ok("gh version 2");
      if (executable === "gh" && command[0] === "auth") return fail();
      return ok();
    };
    const workspace: SessionWorkspace = {
      strategy: "worktree",
      sourceRoot: "/workspace/project",
      workingRoot: cwd,
      worktreeRoot: cwd,
      repositoryRoot: "/workspace/project",
      managed: true,
      branch: "desk/20260719-project-signed-out",
      baseBranch: "main",
      baseCommit: "base123",
    };

    assert.equal(new DeliveryManager({ run }).status(workspace).ghAvailable, false);
    await fs.rm(cwd, { recursive: true, force: true });
  });
});

function ok(stdout = ""): DeliveryCommandResult {
  return { status: 0, stdout, stderr: "" };
}

function fail(status = 1): DeliveryCommandResult {
  return { status, stdout: "", stderr: "not found" };
}
