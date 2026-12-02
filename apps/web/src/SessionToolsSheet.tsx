import {
  Brain,
  ChevronRight,
  Copy,
  Download,
  FileDiff,
  Folder,
  MoreHorizontal,
  Search,
  Settings2,
  X,
} from "lucide-react";

export interface SessionToolsSummary {
  title: string;
  status: string;
  statusTone: "active" | "attention" | "ready" | "idle" | "error";
  project: string;
  runtimeLabel?: string;
  model: string;
  mode: string;
  turns: number;
  queued: number;
  changedFiles: number;
}

export function SessionToolsSheet({
  open,
  summary,
  searchableCount,
  compactDisabled,
  compactBusy,
  onClose,
  onSearch,
  onCopyLink,
  onExport,
  onReview,
  onCompact,
  onManage,
}: {
  open: boolean;
  summary: SessionToolsSummary;
  searchableCount: number;
  compactDisabled: boolean;
  compactBusy: boolean;
  onClose: () => void;
  onSearch: () => void;
  onCopyLink: () => void;
  onExport: () => void;
  onReview: () => void;
  onCompact: () => void;
  onManage: () => void;
}) {
  if (!open) return null;
  return (
    <div className="mobile-sheet-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="session-tools-sheet" role="dialog" aria-modal="true" aria-labelledby="session-tools-title">
        <header>
          <div>
            <h2 id="session-tools-title"><MoreHorizontal size={18} /> Session tools</h2>
            <p title={summary.title}>{summary.title}</p>
          </div>
          <button className="icon-button" type="button" aria-label="Close session tools" onClick={onClose}><X size={18} /></button>
        </header>
        <div className="session-tools-summary">
          <div className={`session-tools-status ${summary.statusTone}`}><span /> <strong>{summary.status}</strong></div>
          <div><Folder size={14} /><span>{summary.project}</span></div>
          <dl>
            {summary.runtimeLabel ? <div><dt>Agent</dt><dd>{summary.runtimeLabel}</dd></div> : null}
            <div><dt>Model</dt><dd>{summary.model}</dd></div>
            <div><dt>Mode</dt><dd>{summary.mode}</dd></div>
            <div><dt>Turns</dt><dd>{summary.turns}</dd></div>
            <div><dt>Queue</dt><dd>{summary.queued}</dd></div>
          </dl>
        </div>
        <div className="session-tool-actions">
          <ToolAction icon={<Search size={17} />} title="Find in session" detail={`${searchableCount} messages and work entries`} disabled={searchableCount === 0} onClick={onSearch} />
          <ToolAction icon={<Copy size={17} />} title="Copy session link" detail="Open this exact session on another device" onClick={onCopyLink} />
          <ToolAction icon={<Download size={17} />} title="Export Markdown" detail="Download the conversation and work log" onClick={onExport} />
          <ToolAction icon={<FileDiff size={17} />} title="Review changes" detail={`${summary.changedFiles} changed file${summary.changedFiles === 1 ? "" : "s"}`} onClick={onReview} />
          <ToolAction icon={<Brain size={17} />} title={compactBusy ? "Compacting context" : "Compact context"} detail={summary.runtimeLabel ? `Run ${summary.runtimeLabel} context compaction` : "Run native context compaction"} disabled={compactDisabled} onClick={onCompact} />
          <ToolAction icon={<Settings2 size={17} />} title="Manage session" detail="Rename, pin, or delete saved history" onClick={onManage} />
        </div>
      </section>
    </div>
  );
}

function ToolAction({
  icon,
  title,
  detail,
  disabled,
  onClick,
}: {
  icon: React.ReactNode;
  title: string;
  detail: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" disabled={disabled} onClick={onClick}>
      <span className="session-tool-icon">{icon}</span>
      <span><strong>{title}</strong><small>{detail}</small></span>
      <ChevronRight size={16} />
    </button>
  );
}
