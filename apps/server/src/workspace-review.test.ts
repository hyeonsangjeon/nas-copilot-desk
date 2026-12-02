import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import { createWorkspaceReviewManager, parsePorcelainStatus } from "./workspace-review.js";

const execFileAsync = promisify(execFile);

describe("workspace Git review", () => {
  it("parses staged, unstaged, renamed, and untracked porcelain records", () => {
    assert.deepEqual(
      parsePorcelainStatus("M  src/a.ts\0 M src/b.ts\0R  src/new.ts\0src/old.ts\0?? notes.txt\0"),
      [
        { path: "src/a.ts", status: "modified", staged: true, unstaged: false },
        { path: "src/b.ts", status: "modified", staged: false, unstaged: true },
        { path: "src/new.ts", previousPath: "src/old.ts", status: "renamed", staged: true, unstaged: false },
        { path: "notes.txt", status: "untracked", staged: false, unstaged: true },
      ],
    );
  });

  it("returns a real bounded review without modifying the repository", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-review-"));
    await execFileAsync("git", ["-C", root, "init", "-q"]);
    await execFileAsync("git", ["-C", root, "config", "user.email", "desk@example.invalid"]);
    await execFileAsync("git", ["-C", root, "config", "user.name", "Desk Test"]);
    await fs.writeFile(path.join(root, "tracked.txt"), "one\n");
    await execFileAsync("git", ["-C", root, "add", "tracked.txt"]);
    await execFileAsync("git", ["-C", root, "commit", "-qm", "initial"]);
    await fs.writeFile(path.join(root, "tracked.txt"), "one\ntwo\n");
    await fs.writeFile(path.join(root, "new.txt"), "new line\n");

    const review = await createWorkspaceReviewManager([root]).review(root);
    assert.equal(review.isGit, true);
    assert.equal(review.clean, false);
    assert.equal(review.files.length, 2);
    assert.match(review.diff, /\+two/);
    assert.match(review.diff, /\+new line/);
    assert.equal(review.files.find((file) => file.path === "new.txt")?.additions, 1);
    const status = await execFileAsync("git", ["-C", root, "status", "--porcelain"]);
    assert.match(status.stdout, /tracked\.txt/);
    assert.match(status.stdout, /new\.txt/);
  });

  it("returns a clean non-Git view and rejects paths outside allowed roots", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-review-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "desk-review-outside-"));
    const manager = createWorkspaceReviewManager([root]);
    assert.equal((await manager.review(root)).isGit, false);
    await assert.rejects(
      () => manager.review(outside),
      (error) => error instanceof ClientSafeError && error.code === "project_root_not_allowed",
    );
  });
});
