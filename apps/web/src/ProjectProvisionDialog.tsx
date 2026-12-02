import { useEffect, useMemo, useState, type FormEvent } from "react";
import { Check, FolderPlus, GitBranch, LoaderCircle, X } from "lucide-react";
import { projectDestination, suggestedProjectName } from "./projectProvisionForm.js";
import type { WorkspaceProjectProvisionInput } from "./types.js";

interface ProjectProvisionDialogProps {
  open: boolean;
  roots: string[];
  busy: boolean;
  error?: string;
  onClose: () => void;
  onSubmit: (input: WorkspaceProjectProvisionInput) => Promise<void>;
}

export function ProjectProvisionDialog({
  open,
  roots,
  busy,
  error,
  onClose,
  onSubmit,
}: ProjectProvisionDialogProps) {
  const [kind, setKind] = useState<WorkspaceProjectProvisionInput["kind"]>("clone");
  const [root, setRoot] = useState(roots[0] ?? "");
  const [repository, setRepository] = useState("");
  const [name, setName] = useState("");

  useEffect(() => {
    if (!open) return;
    setKind("clone");
    setRoot(roots[0] ?? "");
    setRepository("");
    setName("");
  }, [open, roots]);

  useEffect(() => {
    if (!open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [busy, onClose, open]);

  const inferredName = useMemo(() => suggestedProjectName(repository), [repository]);
  const destinationName = name.trim() || (kind === "clone" ? inferredName : "");
  const canSubmit = Boolean(root && destinationName && (kind === "folder" || repository.trim()));

  if (!open) return null;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canSubmit || busy) return;
    void onSubmit({
      kind,
      root,
      name: name.trim() || undefined,
      repository: kind === "clone" ? repository.trim() : undefined,
    });
  };

  return (
    <div className="project-provision-backdrop" onMouseDown={(event) => event.target === event.currentTarget && !busy && onClose()}>
      <form className="project-provision-dialog" role="dialog" aria-modal="true" aria-labelledby="project-provision-title" onSubmit={submit}>
        <header>
          <div>
            <h2 id="project-provision-title">Add project</h2>
            <p>Create in workspace and open it here.</p>
          </div>
          <button className="icon-button" type="button" aria-label="Close add project dialog" disabled={busy} onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        <div className="project-provision-kind" role="group" aria-label="Project source">
          <button type="button" className={kind === "clone" ? "active" : ""} aria-pressed={kind === "clone"} disabled={busy} onClick={() => setKind("clone")}>
            <GitBranch size={16} />
            Clone repository
          </button>
          <button type="button" className={kind === "folder" ? "active" : ""} aria-pressed={kind === "folder"} disabled={busy} onClick={() => setKind("folder")}>
            <FolderPlus size={16} />
            New folder
          </button>
        </div>

        <div className="project-provision-fields">
          {kind === "clone" ? (
            <label>
              <span>GitHub repository</span>
              <input
                autoFocus
                type="text"
                inputMode="url"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={repository}
                disabled={busy}
                placeholder="git@github.com:owner/repository.git"
                onChange={(event) => setRepository(event.target.value)}
              />
            </label>
          ) : null}

          <label>
            <span>{kind === "clone" ? "Folder name (optional)" : "Folder name"}</span>
            <input
              autoFocus={kind === "folder"}
              type="text"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              value={name}
              disabled={busy}
              placeholder={kind === "clone" ? inferredName || "repository-name" : "new-workspace"}
              onChange={(event) => setName(event.target.value)}
            />
          </label>

          <label>
            <span>Location</span>
            {roots.length > 1 ? (
              <select value={root} disabled={busy} onChange={(event) => setRoot(event.target.value)}>
                {roots.map((candidate) => <option key={candidate} value={candidate}>{candidate}</option>)}
              </select>
            ) : <code>{root}</code>}
          </label>

          <div className="project-destination" aria-live="polite">
            <span>Destination</span>
            <code title={projectDestination(root, destinationName)}>{projectDestination(root, destinationName)}</code>
          </div>

          {error ? <p className="project-provision-error" role="alert">{error}</p> : null}
        </div>

        <footer>
          <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>Cancel</button>
          <button type="submit" className="primary-button" disabled={!canSubmit || busy}>
            {busy ? <LoaderCircle className="spin" size={16} /> : kind === "clone" ? <GitBranch size={16} /> : <Check size={16} />}
            {busy ? "Creating..." : kind === "clone" ? "Clone and open" : "Create and open"}
          </button>
        </footer>
      </form>
    </div>
  );
}
