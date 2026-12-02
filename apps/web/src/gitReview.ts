import type { WorkspaceReview, WorkspaceReviewFile } from "./types.js";

export interface ReviewTotals {
  additions: number;
  deletions: number;
  binaryFiles: number;
}

export interface ReviewDiffLine {
  id: string;
  text: string;
  kind: ReturnType<typeof diffLineKind>;
  filePath?: string;
  oldLine?: number;
  newLine?: number;
  commentable: boolean;
}

export interface ReviewComment {
  commentId: string;
  filePath: string;
  oldLine?: number;
  newLine?: number;
  kind: ReviewDiffLine["kind"];
  text: string;
}

export function reviewTotals(files: WorkspaceReviewFile[]): ReviewTotals {
  return files.reduce<ReviewTotals>((total, file) => ({
    additions: total.additions + (file.additions ?? 0),
    deletions: total.deletions + (file.deletions ?? 0),
    binaryFiles: total.binaryFiles + (file.binary ? 1 : 0),
  }), { additions: 0, deletions: 0, binaryFiles: 0 });
}

export function diffForFile(review: WorkspaceReview, filePath: string | null): string {
  if (!filePath) return review.diff;
  const sections = review.diff.split(/(?=^diff --git )/m).filter(Boolean);
  return sections.find((section) => {
    const header = section.split("\n", 1)[0] ?? "";
    return header.includes(` b/${filePath}`) || header.endsWith(filePath);
  }) ?? `No textual diff is available for ${filePath}.`;
}

export function diffLineKind(line: string): "meta" | "hunk" | "added" | "deleted" | "context" {
  if (line.startsWith("diff --git") || line.startsWith("index ") || line.startsWith("--- ") || line.startsWith("+++ ")) return "meta";
  if (line.startsWith("@@")) return "hunk";
  if (line.startsWith("+")) return "added";
  if (line.startsWith("-")) return "deleted";
  return "context";
}

export function annotateDiff(diff: string): ReviewDiffLine[] {
  let filePath: string | undefined;
  let oldLine: number | undefined;
  let newLine: number | undefined;
  return diff.split("\n").map((text, index) => {
    const header = text.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) filePath = header[2];
    const target = text.match(/^\+\+\+ b\/(.+)$/);
    if (target) filePath = target[1];
    const hunk = text.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
    }

    const kind = diffLineKind(text);
    const line: ReviewDiffLine = {
      id: `${filePath ?? "diff"}:${oldLine ?? ""}:${newLine ?? ""}:${index}`,
      text,
      kind,
      filePath,
      commentable: false,
    };
    if (oldLine !== undefined && newLine !== undefined) {
      if (kind === "added") {
        line.newLine = newLine;
        newLine += 1;
        line.commentable = true;
      } else if (kind === "deleted") {
        line.oldLine = oldLine;
        oldLine += 1;
        line.commentable = true;
      } else if (kind === "context") {
        line.oldLine = oldLine;
        line.newLine = newLine;
        oldLine += 1;
        newLine += 1;
        line.commentable = true;
      }
    }
    return line;
  });
}

export function buildReviewFeedbackPrompt(comments: ReviewComment[]): string {
  const lines = comments.map((comment) => {
    const location = comment.newLine !== undefined
      ? `line ${comment.newLine}`
      : comment.oldLine !== undefined ? `deleted line ${comment.oldLine}` : "file";
    return `- ${comment.filePath}:${location} (${comment.kind}): ${comment.text.trim()}`;
  });
  return [
    "Address these inline review comments in the current worktree:",
    "",
    ...lines,
    "",
    "Make the smallest coherent changes, run relevant verification, and report how each comment was resolved. Do not discard unrelated worktree changes.",
  ].join("\n");
}
