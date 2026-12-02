import { ExternalLink, FileCode2, Globe2, Plus, RefreshCw, Server, Trash2, X } from "lucide-react";
import { useMemo, useState } from "react";
import type { RuntimeCenterSnapshot } from "@nas-copilot-desk/core";

export function RuntimeCenterDialog({
  open,
  snapshot,
  busy,
  error,
  onClose,
  onRefresh,
  onCreate,
  onDelete,
}: {
  open: boolean;
  snapshot: RuntimeCenterSnapshot | null;
  busy: boolean;
  error: string | null;
  onClose: () => void;
  onRefresh: () => void;
  onCreate: (port: number, label?: string) => Promise<void>;
  onDelete: (previewId: string) => Promise<void>;
}) {
  const onlinePorts = useMemo(() => snapshot?.ports.filter((port) => port.online) ?? [], [snapshot]);
  const [port, setPort] = useState<number | "">("");
  const [label, setLabel] = useState("");
  const selectedPort = port || onlinePorts[0]?.port || "";
  if (!open) return null;

  return (
    <div className="runtime-center-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="runtime-center" role="dialog" aria-modal="true" aria-labelledby="runtime-center-title">
        <header>
          <div>
            <h2 id="runtime-center-title"><Globe2 size={18} /> Preview Hub</h2>
            <p>{snapshot?.previewEnabled ? "Private services and build artifacts" : "Separate preview origin is not configured"}</p>
          </div>
          <div>
            <button className="icon-button" type="button" disabled={busy} aria-label="Refresh runtime center" title="Refresh" onClick={onRefresh}>
              <RefreshCw size={17} className={busy ? "spin" : undefined} />
            </button>
            <button className="icon-button" type="button" aria-label="Close Preview Hub" onClick={onClose}><X size={18} /></button>
          </div>
        </header>

        {error ? <div className="runtime-error" role="alert">{error}</div> : null}
        {!snapshot && busy ? <div className="runtime-loading"><RefreshCw size={18} className="spin" /> Inspecting allowed localhost ports and artifacts</div> : null}
        {snapshot ? (
          <div className="runtime-content">
            <section>
              <div className="runtime-section-title"><Server size={15} /><span>Services</span><small>{onlinePorts.length} online</small></div>
              {snapshot.previewEnabled ? (
                <form
                  className="preview-register"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!selectedPort) return;
                    void onCreate(Number(selectedPort), label).then(() => setLabel(""));
                  }}
                >
                  <label>
                    <span>Port</span>
                    <select value={selectedPort} disabled={busy || onlinePorts.length === 0} onChange={(event) => setPort(Number(event.target.value))}>
                      {onlinePorts.length === 0 ? <option value="">No allowed service detected</option> : null}
                      {onlinePorts.map((item) => <option key={item.port} value={item.port}>{item.port} · HTTP {item.statusCode ?? "ready"}</option>)}
                    </select>
                  </label>
                  <label>
                    <span>Label</span>
                    <input value={label} maxLength={60} placeholder="Development server" onChange={(event) => setLabel(event.target.value)} />
                  </label>
                  <button className="primary-button" type="submit" disabled={busy || !selectedPort}><Plus size={15} /> Add</button>
                </form>
              ) : (
                <p className="runtime-empty">Set a dedicated HTTPS Preview Origin before exposing generated web content.</p>
              )}
              <div className="preview-service-list">
                {snapshot.services.length ? snapshot.services.map((service) => (
                  <article key={service.previewId}>
                    <span className={service.online ? "runtime-dot online" : "runtime-dot"} />
                    <div><strong>{service.label}</strong><small>localhost:{service.port}{service.responseMs !== undefined ? ` · ${service.responseMs} ms` : ""}</small></div>
                    <a href={service.openUrl} target="_blank" rel="noreferrer" aria-label={`Open ${service.label}`} title="Open preview"><ExternalLink size={16} /></a>
                    <button type="button" disabled={busy} aria-label={`Remove ${service.label}`} title="Remove from Preview Hub" onClick={() => void onDelete(service.previewId)}><Trash2 size={15} /></button>
                  </article>
                )) : <p className="runtime-empty">Start a server on an allowed port, refresh, then add it here.</p>}
              </div>
              <div className="allowed-port-strip" aria-label="Allowed preview ports">
                {snapshot.ports.map((item) => <span key={item.port} className={item.online ? "online" : ""}>{item.port}</span>)}
              </div>
            </section>

            <section>
              <div className="runtime-section-title"><FileCode2 size={15} /><span>Artifacts</span><small>{snapshot.artifacts.length} found</small></div>
              <div className="artifact-list">
                {snapshot.artifacts.length ? snapshot.artifacts.map((artifact) => (
                  <a key={artifact.relativePath} href={artifact.openUrl} target="_blank" rel="noreferrer" title={artifact.relativePath}>
                    <FileCode2 size={15} />
                    <span><strong>{artifact.name}</strong><small>{artifact.relativePath} · {formatBytes(artifact.size)}</small></span>
                    <ExternalLink size={15} />
                  </a>
                )) : <p className="runtime-empty">Build reports, screenshots, HTML, and documents will appear here.</p>}
              </div>
            </section>
          </div>
        ) : null}
      </section>
    </div>
  );
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
