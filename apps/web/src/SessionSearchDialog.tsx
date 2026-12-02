import { Bot, ChevronRight, Search, Terminal, User, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { searchSessionEntries, type SessionSearchEntry, type SessionSearchKind } from "./sessionSearch.js";

export function SessionSearchDialog({
  open,
  entries,
  onClose,
  onJump,
}: {
  open: boolean;
  entries: SessionSearchEntry[];
  onClose: () => void;
  onJump: (targetId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const inputRef = useRef<HTMLInputElement | null>(null);
  const results = useMemo(() => searchSessionEntries(entries, query), [entries, query]);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) setQuery("");
  }, [open]);

  if (!open) return null;
  return (
    <div className="mobile-sheet-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="session-search-dialog" role="dialog" aria-modal="true" aria-labelledby="session-search-title">
        <header>
          <div>
            <h2 id="session-search-title"><Search size={18} /> Find in session</h2>
            <p>Search messages and recent work log entries.</p>
          </div>
          <button className="icon-button" type="button" aria-label="Close session search" onClick={onClose}><X size={18} /></button>
        </header>
        <label className="session-search-input">
          <Search size={16} />
          <input
            ref={inputRef}
            type="search"
            value={query}
            placeholder="Search this conversation"
            aria-label="Search this conversation"
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? <button type="button" aria-label="Clear conversation search" onClick={() => setQuery("")}><X size={14} /></button> : null}
        </label>
        <div className="session-search-results" aria-live="polite">
          {!query.trim() ? (
            <div className="session-search-empty"><Search size={22} /><strong>{entries.length} searchable entries</strong><span>Find a decision, command, file, or earlier answer.</span></div>
          ) : results.length === 0 ? (
            <div className="session-search-empty"><Search size={22} /><strong>No matches</strong><span>Try a shorter term or filename.</span></div>
          ) : (
            <>
              <div className="session-search-count">{results.length} result{results.length === 1 ? "" : "s"}</div>
              {results.map((result) => (
                <button key={`${result.targetId}-${result.eventSeq}`} type="button" onClick={() => onJump(result.targetId)}>
                  <span className={`session-search-kind ${result.kind}`}>{searchIcon(result.kind)}</span>
                  <span><strong>{result.title}</strong><small>{result.snippet}</small></span>
                  <ChevronRight size={16} />
                </button>
              ))}
            </>
          )}
        </div>
      </section>
    </div>
  );
}

function searchIcon(kind: SessionSearchKind): React.ReactNode {
  if (kind === "user") return <User size={15} />;
  if (kind === "assistant") return <Bot size={15} />;
  return <Terminal size={15} />;
}
