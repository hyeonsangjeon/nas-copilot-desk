import { Brain, Command, Search, ShieldCheck, Terminal, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { filterQuickActions, type QuickAction } from "./quickActions.js";

export function CommandPalette({
  open,
  query,
  onQueryChange,
  onClose,
  onSelect,
}: {
  open: boolean;
  query: string;
  onQueryChange: (query: string) => void;
  onClose: () => void;
  onSelect: (action: QuickAction) => void;
}) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    if (open) window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);
  if (!open) return null;
  const actions = filterQuickActions(query);
  return (
    <div className="command-palette-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="command-palette" role="dialog" aria-modal="true" aria-labelledby="command-palette-title">
        <header>
          <Command size={18} />
          <h2 id="command-palette-title">Quick actions</h2>
          <button className="icon-button" type="button" aria-label="Close quick actions" onClick={onClose}><X size={17} /></button>
        </header>
        <label className="command-search">
          <Search size={16} />
          <input ref={inputRef} value={query} placeholder="Search actions" onChange={(event) => onQueryChange(event.target.value)} />
        </label>
        <div className="command-results">
          {actions.length === 0 ? <p>No matching action.</p> : actions.map((action) => (
            <button key={action.id} type="button" onClick={() => onSelect(action)}>
              {actionIcon(action.category)}
              <span><strong>{action.title}</strong><small>{action.detail}</small></span>
              <kbd>{action.mode}</kbd>
            </button>
          ))}
        </div>
        <footer>Selecting an action prepares the prompt. Nothing runs until you send it.</footer>
      </section>
    </div>
  );
}

function actionIcon(category: QuickAction["category"]): React.ReactNode {
  if (category === "review") return <ShieldCheck size={17} />;
  if (category === "context") return <Brain size={17} />;
  return <Terminal size={17} />;
}
