import { Check, FileCode2, GitBranch, MessageSquarePlus, RefreshCw, Send, ShieldAlert, Trash2, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  annotateDiff,
  buildReviewFeedbackPrompt,
  diffForFile,
  reviewTotals,
  type ReviewComment,
  type ReviewDiffLine,
} from "./gitReview.js";
import type { WorkspaceReview } from "./types.js";

export function ChangeReviewDialog({
  open,
  review,
  busy,
  error,
  selectedFile,
  onSelectFile,
  onRefresh,
  onAskReview,
  onPrepareFeedback,
  onClose,
}: {
  open: boolean;
  review: WorkspaceReview | null;
  busy: boolean;
  error: string | null;
  selectedFile: string | null;
  onSelectFile: (path: string | null) => void;
  onRefresh: () => void;
  onAskReview: () => void;
  onPrepareFeedback: (prompt: string) => void;
  onClose: () => void;
}) {
  const [selectedLineId, setSelectedLineId] = useState<string | null>(null);
  const [commentDraft, setCommentDraft] = useState("");
  const [comments, setComments] = useState<ReviewComment[]>([]);
  const totals = reviewTotals(review?.files ?? []);
  const diff = review ? diffForFile(review, selectedFile) : "";
  const lines = useMemo(() => annotateDiff(diff), [diff]);
  const selectedLine = lines.find((line) => line.id === selectedLineId);

  useEffect(() => {
    if (open) return;
    setSelectedLineId(null);
    setCommentDraft("");
    setComments([]);
  }, [open]);

  if (!open) return null;

  function selectLine(line: ReviewDiffLine): void {
    if (!line.commentable) return;
    setSelectedLineId(line.id);
    setCommentDraft("");
  }

  function addComment(): void {
    const text = commentDraft.trim();
    if (!selectedLine?.filePath || !text) return;
    const comment: ReviewComment = {
      commentId: `${selectedLine.id}:${Date.now()}`,
      filePath: selectedLine.filePath,
      oldLine: selectedLine.oldLine,
      newLine: selectedLine.newLine,
      kind: selectedLine.kind,
      text,
    };
    setComments((current) => [...current, comment]);
    setCommentDraft("");
    setSelectedLineId(null);
  }

  function prepareFeedback(): void {
    if (comments.length === 0) return;
    onPrepareFeedback(buildReviewFeedbackPrompt(comments));
    setComments([]);
    setSelectedLineId(null);
  }

  return (
    <div className="change-review-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="change-review" role="dialog" aria-modal="true" aria-labelledby="change-review-title">
        <header>
          <div>
            <h2 id="change-review-title"><FileCode2 size={18} /> Changes</h2>
            <p>{review?.isGit ? <><GitBranch size={13} /> {review.branch ?? "detached"} · {review.head ?? "no commit"}</> : "Read-only worktree review"}</p>
          </div>
          <div>
            <button className="icon-button" type="button" disabled={busy} aria-label="Refresh changes" onClick={onRefresh}>
              <RefreshCw size={17} className={busy ? "spin" : undefined} />
            </button>
            <button className="icon-button" type="button" aria-label="Close changes" onClick={onClose}><X size={18} /></button>
          </div>
        </header>

        <div className="review-status-slot">
          {error ? <div className="review-error"><ShieldAlert size={16} /> {error}</div> : null}
          {!review && busy ? <div className="review-loading"><RefreshCw size={17} className="spin" /> Reading Git worktree</div> : null}
        </div>
        {review && !review.isGit ? <div className="review-empty"><ShieldAlert size={18} /><strong>This folder is not a Git repository.</strong></div> : null}
        {review?.isGit ? (
          <div className="review-main">
            <div className="review-summary">
              <button type="button" className={selectedFile === null ? "selected" : ""} onClick={() => onSelectFile(null)}>
                <strong>{review.files.length}</strong><span>files</span>
              </button>
              <span className="additions">+{totals.additions}</span>
              <span className="deletions">-{totals.deletions}</span>
              {comments.length > 0 ? <span className="review-comment-count"><MessageSquarePlus size={13} /> {comments.length}</span> : null}
              {review.clean ? <span className="clean"><Check size={14} /> Clean</span> : null}
              {review.diffTruncated ? <span className="truncated">Diff truncated</span> : null}
            </div>
            <div className="review-layout">
              <nav className="review-files" aria-label="Changed files">
                {review.files.length === 0 ? <p>No local changes.</p> : review.files.map((file) => (
                  <button key={file.path} type="button" className={file.path === selectedFile ? "selected" : ""} onClick={() => { onSelectFile(file.path); setSelectedLineId(null); }}>
                    <span className={`file-status ${file.status}`}>{fileStatusLetter(file.status)}</span>
                    <span><strong>{file.path}</strong><small>{stageLabel(file.staged, file.unstaged)}</small></span>
                    <span className="file-lines"><b>+{file.additions ?? 0}</b><i>-{file.deletions ?? 0}</i></span>
                  </button>
                ))}
              </nav>
              <div className="review-diff-pane">
                <div className="real-diff" aria-label={selectedFile ? `Diff for ${selectedFile}` : "Full diff"}>
                  {diff ? lines.map((line) => (
                    <button
                      type="button"
                      className={`${line.kind}${line.id === selectedLineId ? " selected" : ""}`}
                      key={line.id}
                      disabled={!line.commentable}
                      title={line.commentable ? "Add a review comment" : undefined}
                      onClick={() => selectLine(line)}
                    >
                      <span className="diff-old-line">{line.oldLine ?? ""}</span>
                      <span className="diff-new-line">{line.newLine ?? ""}</span>
                      <code>{line.text || " "}</code>
                      {comments.some((comment) => comment.filePath === line.filePath && comment.oldLine === line.oldLine && comment.newLine === line.newLine) ? <MessageSquarePlus size={13} /> : null}
                    </button>
                  )) : <p>No textual diff available.</p>}
                </div>
                {selectedLine ? (
                  <form className="review-comment-editor" onSubmit={(event) => { event.preventDefault(); addComment(); }}>
                    <label htmlFor="review-comment-input"><MessageSquarePlus size={14} /> {lineLocation(selectedLine)}</label>
                    <textarea id="review-comment-input" autoFocus value={commentDraft} maxLength={500} placeholder="Describe the issue or requested change..." onChange={(event) => setCommentDraft(event.target.value)} />
                    <div><button type="button" onClick={() => setSelectedLineId(null)}>Cancel</button><button className="primary-button" type="submit" disabled={!commentDraft.trim()}><PlusIcon /> Add comment</button></div>
                  </form>
                ) : null}
              </div>
            </div>
            {comments.length > 0 ? (
              <div className="review-comment-tray">
                <strong>{comments.length} inline {comments.length === 1 ? "comment" : "comments"}</strong>
                <div>{comments.map((comment) => (
                  <span key={comment.commentId}><small>{comment.filePath}:{comment.newLine ?? comment.oldLine}</small><b>{comment.text}</b><button type="button" aria-label="Remove review comment" onClick={() => setComments((current) => current.filter((entry) => entry.commentId !== comment.commentId))}><Trash2 size={13} /></button></span>
                ))}</div>
              </div>
            ) : null}
          </div>
        ) : null}
        <footer>
          <span>Click a changed line to attach feedback. Nothing runs until you send the prepared prompt.</span>
          {comments.length > 0 ? <button className="primary-button" type="button" onClick={prepareFeedback}><Send size={15} /> Send {comments.length} to composer</button> : <button className="primary-button" type="button" disabled={!review?.isGit || review.clean} onClick={onAskReview}>Ask Copilot to review</button>}
        </footer>
      </section>
    </div>
  );
}

function PlusIcon() {
  return <MessageSquarePlus size={15} />;
}

function lineLocation(line: ReviewDiffLine): string {
  const number = line.newLine ?? line.oldLine;
  return `${line.filePath ?? "file"}:${number ?? "line"}`;
}

function fileStatusLetter(status: WorkspaceReview["files"][number]["status"]): string {
  if (status === "untracked") return "?";
  if (status === "added") return "A";
  if (status === "deleted") return "D";
  if (status === "renamed") return "R";
  if (status === "copied") return "C";
  if (status === "unmerged") return "U";
  return "M";
}

function stageLabel(staged: boolean, unstaged: boolean): string {
  if (staged && unstaged) return "staged + working tree";
  if (staged) return "staged";
  return "working tree";
}
