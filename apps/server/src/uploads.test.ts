import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { MAX_UPLOAD_FILES, sanitizeUploadName, saveWorkspaceUploads } from "./uploads.js";

describe("workspace uploads", () => {
  it("sanitizes filenames, preserves content, and avoids overwriting collisions", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-upload-"));
    const worktree = path.join(root, "project");
    await fs.mkdir(worktree);
    try {
      const uploaded = await saveWorkspaceUploads(worktree, [root], [
        { name: "../notes.txt", type: "text/plain", data: Buffer.from("first") },
        { name: "../notes.txt", type: "text/plain", data: Buffer.from("second") },
      ]);

      assert.deepEqual(uploaded.map((file) => file.name), ["_notes.txt", "_notes (1).txt"]);
      assert.equal(await fs.readFile(path.join(worktree, uploaded[0].name), "utf8"), "first");
      assert.equal(await fs.readFile(path.join(worktree, uploaded[1].name), "utf8"), "second");
      assert.equal(uploaded[0].path, path.join(worktree, "_notes.txt"));
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("rejects too many files before writing", async () => {
    const files = Array.from({ length: MAX_UPLOAD_FILES + 1 }, (_, index) => ({
      name: `${index}.txt`,
      data: new Uint8Array(),
    }));
    await assert.rejects(() => saveWorkspaceUploads("/missing", ["/missing"], files), /Upload up to/);
  });

  it("rejects a working directory symlink that escapes the configured root", async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "desk-upload-root-"));
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "desk-upload-outside-"));
    const linked = path.join(root, "linked");
    await fs.symlink(outside, linked);
    try {
      await assert.rejects(
        () => saveWorkspaceUploads(linked, [root], [{ name: "escape.txt", data: Buffer.from("no") }]),
        /not allowed/,
      );
      await assert.rejects(() => fs.stat(path.join(outside, "escape.txt")), /ENOENT/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
      await fs.rm(outside, { recursive: true, force: true });
    }
  });

  it("keeps useful unicode while removing path and control characters", () => {
    assert.equal(sanitizeUploadName(" ../\u0000자료/메모.md "), "_자료_메모.md");
  });
});
