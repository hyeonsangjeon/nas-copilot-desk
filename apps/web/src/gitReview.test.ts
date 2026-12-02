import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { annotateDiff, buildReviewFeedbackPrompt, diffForFile, diffLineKind, reviewTotals } from "./gitReview.js";
import type { WorkspaceReview } from "./types.js";

const review: WorkspaceReview = {
  requestedPath: "/workspace/project",
  isGit: true,
  clean: false,
  files: [
    { path: "a.ts", status: "modified", staged: false, unstaged: true, additions: 2, deletions: 1 },
    { path: "b.png", status: "added", staged: true, unstaged: false, binary: true },
  ],
  diff: "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-old\n+new\ndiff --git a/b.png b/b.png\nBinary file b.png",
  diffTruncated: false,
  refreshedAt: "2026-07-16T00:00:00.000Z",
};

describe("Git review presentation", () => {
  it("calculates totals and isolates a file diff", () => {
    assert.deepEqual(reviewTotals(review.files), { additions: 2, deletions: 1, binaryFiles: 1 });
    assert.match(diffForFile(review, "a.ts"), /\+new/);
    assert.doesNotMatch(diffForFile(review, "a.ts"), /b\.png/);
  });

  it("classifies diff lines for syntax treatment", () => {
    assert.equal(diffLineKind("+new"), "added");
    assert.equal(diffLineKind("-old"), "deleted");
    assert.equal(diffLineKind("@@ -1 +1 @@"), "hunk");
  });

  it("tracks old and new line numbers and builds editable review feedback", () => {
    const lines = annotateDiff(diffForFile(review, "a.ts"));
    const deleted = lines.find((line) => line.text === "-old");
    const added = lines.find((line) => line.text === "+new");
    assert.deepEqual({ old: deleted?.oldLine, next: deleted?.newLine }, { old: 1, next: undefined });
    assert.deepEqual({ old: added?.oldLine, next: added?.newLine }, { old: undefined, next: 1 });
    assert.match(buildReviewFeedbackPrompt([{
      commentId: "comment-1",
      filePath: "a.ts",
      newLine: 1,
      kind: "added",
      text: "Handle the empty case.",
    }]), /a\.ts:line 1 \(added\): Handle the empty case/);
  });
});
