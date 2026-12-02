import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, it } from "node:test";
import { ClientSafeError } from "@nas-copilot-desk/core";
import { createWorkspaceCheckpointManager } from "./workspace-checkpoints.js";

const execFileAsync = promisify(execFile);

describe("workspace checkpoints", () => {
  it("captures and restores tracked and untracked files without moving HEAD", async () => {
    const root = await createRepository();
    const manager = createWorkspaceCheckpointManager([root]);
    const sessionId = "11111111-1111-4111-8111-111111111111";
    const head = (await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim();

    await fs.writeFile(path.join(root, "tracked.txt"), "checkpoint version\n");
    await fs.writeFile(path.join(root, "new.txt"), "new at checkpoint\n");
    const created = await manager.create(root, sessionId, "Before refactor");
    assert.equal(created[0]?.label, "Before refactor");
    assert.equal(created[0]?.changedFiles, 2);

    await fs.writeFile(path.join(root, "tracked.txt"), "later version\n");
    await fs.writeFile(path.join(root, "later.txt"), "remove me\n");
    await fs.rm(path.join(root, "new.txt"));
    const restored = await manager.restore(root, sessionId, created[0]!.checkpointId);

    assert.equal(await fs.readFile(path.join(root, "tracked.txt"), "utf8"), "checkpoint version\n");
    assert.equal(await fs.readFile(path.join(root, "new.txt"), "utf8"), "new at checkpoint\n");
    await assert.rejects(() => fs.stat(path.join(root, "later.txt")), /ENOENT/);
    assert.equal((await execFileAsync("git", ["-C", root, "rev-parse", "HEAD"])).stdout.trim(), head);
    assert.equal(restored.safetyCheckpoint.automatic, true);
    assert.match(restored.safetyCheckpoint.label, /Before restoring/);
    assert.ok(restored.checkpoints.length >= 2);
  });

  it("keeps checkpoint refs session-scoped and validates inputs", async () => {
    const root = await createRepository();
    const manager = createWorkspaceCheckpointManager([root]);
    const firstSession = "22222222-2222-4222-8222-222222222222";
    const secondSession = "33333333-3333-4333-8333-333333333333";
    const first = await manager.create(root, firstSession, "First session");
    assert.equal((await manager.list(root, secondSession)).length, 0);
    assert.equal((await manager.remove(root, firstSession, first[0]!.checkpointId)).length, 0);
    await assert.rejects(
      () => manager.create(root, "../unsafe", "bad"),
      (error) => error instanceof ClientSafeError && error.code === "invalid_checkpoint_session",
    );
  });
});

async function createRepository(): Promise<string> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-checkpoint-"));
  await execFileAsync("git", ["-C", root, "init", "-q"]);
  await execFileAsync("git", ["-C", root, "config", "user.email", "desk@example.invalid"]);
  await execFileAsync("git", ["-C", root, "config", "user.name", "Desk Test"]);
  await fs.writeFile(path.join(root, "tracked.txt"), "initial\n");
  await execFileAsync("git", ["-C", root, "add", "tracked.txt"]);
  await execFileAsync("git", ["-C", root, "commit", "-qm", "initial"]);
  return root;
}
