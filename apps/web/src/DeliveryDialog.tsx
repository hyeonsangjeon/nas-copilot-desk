import { Check, Circle, ExternalLink, GitCommitHorizontal, GitMerge, GitPullRequest, RefreshCw, Rocket, ShieldCheck, Upload, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { DeliveryStatus } from "@nas-copilot-desk/core";

export function DeliveryDialog({
  open,
  status,
  busy,
  error,
  sessionActive,
  defaultTitle,
  onClose,
  onRefresh,
  onCommit,
  onPush,
  onCreatePullRequest,
  onMerge,
}: {
  open: boolean;
  status: DeliveryStatus | null;
  busy: string | null;
  error: string | null;
  sessionActive: boolean;
  defaultTitle: string;
  onClose: () => void;
  onRefresh: () => void;
  onCommit: (message: string) => Promise<void>;
  onPush: () => Promise<void>;
  onCreatePullRequest: (input: { title: string; body: string; draft: boolean }) => Promise<void>;
  onMerge: (input: { confirmation: string; method: "merge" | "squash" | "rebase" }) => Promise<void>;
}) {
  const [commitMessage, setCommitMessage] = useState("");
  const [title, setTitle] = useState(defaultTitle);
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(true);
  const [confirmation, setConfirmation] = useState("");
  const [mergeMethod, setMergeMethod] = useState<"merge" | "squash" | "rebase">("squash");
  useEffect(() => setTitle(defaultTitle), [defaultTitle, open]);
  useEffect(() => setConfirmation(""), [status?.pullRequest?.number]);
  if (!open) return null;

  const pullRequest = status?.pullRequest;
  const steps = [
    { label: "Review", done: Boolean(status?.eligible) },
    { label: "Commit", done: Boolean(status?.eligible && status.dirtyFiles === 0 && (status.ahead > 0 || status.pushed)) },
    { label: "Push", done: Boolean(status?.pushed) },
    { label: "PR", done: Boolean(pullRequest) },
    { label: "Checks", done: Boolean(pullRequest && status?.checksPassed) },
  ];
  const mutationDisabled = Boolean(busy) || sessionActive || !status?.eligible;
  const mergeReady = Boolean(
    pullRequest
    && pullRequest.state === "OPEN"
    && !pullRequest.draft
    && pullRequest.mergeState === "CLEAN"
    && status?.checksPassed
    && status.dirtyFiles === 0,
  );

  return (
    <div className="delivery-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="delivery-dialog" role="dialog" aria-modal="true" aria-labelledby="delivery-title">
        <header>
          <div>
            <h2 id="delivery-title"><Rocket size={18} /> Review &amp; Ship</h2>
            <p>{status?.branch ?? "Isolated worktree delivery"}</p>
          </div>
          <div>
            <button className="icon-button" type="button" disabled={Boolean(busy)} aria-label="Refresh delivery status" onClick={onRefresh}><RefreshCw size={17} className={busy === "refresh" ? "spin" : undefined} /></button>
            <button className="icon-button" type="button" aria-label="Close Review and Ship" onClick={onClose}><X size={18} /></button>
          </div>
        </header>

        {error ? <div className="delivery-error" role="alert">{error}</div> : null}
        {sessionActive ? <div className="delivery-warning">Stop the live Copilot session before committing, pushing, opening a PR, or merging.</div> : null}
        {!status && busy ? <div className="delivery-loading"><RefreshCw size={18} className="spin" /> Reading Git and GitHub state</div> : null}
        {status ? (
          <div className="delivery-content">
            <div className="delivery-steps" aria-label="Delivery progress">
              {steps.map((step) => <span key={step.label} className={step.done ? "done" : ""}>{step.done ? <Check size={13} /> : <Circle size={11} />} {step.label}</span>)}
            </div>
            {!status.eligible ? <div className="delivery-ineligible">{status.reason}</div> : (
              <>
                <section className="delivery-summary">
                  <div><span>Branch</span><strong>{status.branch}</strong></div>
                  <div><span>Base</span><strong>{status.baseBranch}</strong></div>
                  <div><span>Changes</span><strong>{status.dirtyFiles}</strong></div>
                  <div><span>Ahead / behind</span><strong>{status.ahead} / {status.behind}</strong></div>
                </section>

                <section className="delivery-action">
                  <header><GitCommitHorizontal size={16} /><div><strong>Commit changes</strong><small>Stages all files in this isolated worktree only.</small></div></header>
                  <form onSubmit={(event) => { event.preventDefault(); void onCommit(commitMessage).then(() => setCommitMessage("")); }}>
                    <input value={commitMessage} maxLength={120} placeholder="Commit message" onChange={(event) => setCommitMessage(event.target.value)} />
                    <button className="primary-button" type="submit" disabled={mutationDisabled || status.dirtyFiles === 0 || !commitMessage.trim()}>
                      {busy === "commit" ? <RefreshCw size={15} className="spin" /> : <GitCommitHorizontal size={15} />} Commit
                    </button>
                  </form>
                </section>

                <section className="delivery-action">
                  <header><Upload size={16} /><div><strong>Push branch</strong><small>{status.remoteConfigured ? "Publishes the Desk branch to origin." : "No origin remote is configured."}</small></div></header>
                  <button className="secondary-button" type="button" disabled={mutationDisabled || status.dirtyFiles > 0 || !status.remoteConfigured || status.pushed} onClick={() => void onPush()}>
                    {busy === "push" ? <RefreshCw size={15} className="spin" /> : <Upload size={15} />} {status.pushed ? "Pushed" : "Push to origin"}
                  </button>
                </section>

                <section className="delivery-action pr-action">
                  <header><GitPullRequest size={16} /><div><strong>Pull request</strong><small>{status.ghAvailable ? "GitHub CLI is ready." : "GitHub CLI is unavailable or not authenticated."}</small></div></header>
                  {pullRequest ? (
                    <a className="delivery-pr-link" href={pullRequest.url} target="_blank" rel="noreferrer">
                      <span><strong>PR #{pullRequest.number}</strong><small>{pullRequest.state} · {pullRequest.draft ? "Draft" : pullRequest.mergeState}</small></span><ExternalLink size={15} />
                    </a>
                  ) : (
                    <form onSubmit={(event) => { event.preventDefault(); void onCreatePullRequest({ title, body, draft }); }}>
                      <input value={title} maxLength={120} placeholder="Pull request title" onChange={(event) => setTitle(event.target.value)} />
                      <textarea value={body} maxLength={10_000} rows={3} placeholder="Summary and validation notes" onChange={(event) => setBody(event.target.value)} />
                      <label className="delivery-draft"><input type="checkbox" checked={draft} onChange={(event) => setDraft(event.target.checked)} /> Open as draft</label>
                      <button className="primary-button" type="submit" disabled={mutationDisabled || !status.pushed || !status.ghAvailable || !title.trim()}>
                        {busy === "pull-request" ? <RefreshCw size={15} className="spin" /> : <GitPullRequest size={15} />} Create PR
                      </button>
                    </form>
                  )}
                </section>

                {pullRequest ? (
                  <section className="delivery-checks">
                    <header><ShieldCheck size={16} /><div><strong>Checks</strong><small>{status.checksPassed ? "All reported checks passed." : "Pending or failing checks block merge."}</small></div></header>
                    <div>
                      {status.checks.length ? status.checks.map((check) => (
                        check.link ? <a key={`${check.name}:${check.link}`} href={check.link} target="_blank" rel="noreferrer"><span className={check.status} />{check.name}<small>{check.status}</small></a>
                          : <p key={check.name}><span className={check.status} />{check.name}<small>{check.status}</small></p>
                      )) : <p><span className="passed" />No checks reported<small>passed</small></p>}
                    </div>
                  </section>
                ) : null}

                {pullRequest?.state === "OPEN" ? (
                  <section className="delivery-merge">
                    <header><GitMerge size={16} /><div><strong>Merge pull request</strong><small>{mergeReady ? `Type ${status.mergeConfirmation} to unlock merge.` : "Ready state and passing checks are required."}</small></div></header>
                    <div className="delivery-merge-method" role="group" aria-label="Merge method">
                      {(["squash", "merge", "rebase"] as const).map((method) => <button key={method} type="button" className={mergeMethod === method ? "active" : ""} aria-pressed={mergeMethod === method} onClick={() => setMergeMethod(method)}>{method}</button>)}
                    </div>
                    <form onSubmit={(event) => { event.preventDefault(); void onMerge({ confirmation, method: mergeMethod }); }}>
                      <input value={confirmation} placeholder={status.mergeConfirmation} onChange={(event) => setConfirmation(event.target.value)} />
                      <button type="submit" disabled={mutationDisabled || !mergeReady || confirmation.trim() !== status.mergeConfirmation}>
                        {busy === "merge" ? <RefreshCw size={15} className="spin" /> : <GitMerge size={15} />} Merge
                      </button>
                    </form>
                  </section>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </section>
    </div>
  );
}
