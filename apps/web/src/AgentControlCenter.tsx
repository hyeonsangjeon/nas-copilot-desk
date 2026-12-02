import {
  Blocks,
  Bot,
  Brain,
  Check,
  ChevronRight,
  Database,
  Download,
  History,
  Network,
  PackageCheck,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import { useState } from "react";
import type { CopilotRuntimeStatus, ProjectMemoryEntry } from "@nas-copilot-desk/core";
import { QUICK_ACTIONS, type QuickAction } from "./quickActions.js";
import { runtimeKindBadge } from "./runtimeUi.js";
import type { AgentRuntimeAvailability, CopilotPluginInventory, SessionSnapshot, WorkspaceCheckpoint } from "./types.js";

type CenterTab = "tools" | "memory" | "checkpoints";
type ToolTab = "plugins" | "skills" | "mcp";

export function AgentControlCenter({
  session,
  inventory,
  runtime,
  runtimes,
  memory,
  checkpoints,
  busy,
  error,
  reauthRequired,
  onClose,
  onReauthenticate,
  onRefresh,
  onInstall,
  onCheckRuntime,
  onUpdateRuntime,
  onUpdate,
  onUninstall,
  onAddMemory,
  onDeleteMemory,
  onCreateCheckpoint,
  onRestoreCheckpoint,
  onDeleteCheckpoint,
  onPrepareAction,
}: {
  session: SessionSnapshot | null;
  inventory: CopilotPluginInventory | null;
  runtime: CopilotRuntimeStatus | null;
  runtimes?: AgentRuntimeAvailability[];
  memory: ProjectMemoryEntry[];
  checkpoints: WorkspaceCheckpoint[];
  busy: string | null;
  error: string | null;
  reauthRequired: boolean;
  onClose: () => void;
  onReauthenticate: () => void;
  onRefresh: () => void;
  onInstall: (source: string) => Promise<boolean>;
  onCheckRuntime: () => Promise<void>;
  onUpdateRuntime: () => Promise<void>;
  onUpdate: (name?: string) => Promise<void>;
  onUninstall: (name: string) => Promise<void>;
  onAddMemory: (text: string) => Promise<boolean>;
  onDeleteMemory: (memoryId: string) => Promise<void>;
  onCreateCheckpoint: (label?: string) => Promise<boolean>;
  onRestoreCheckpoint: (checkpointId: string) => Promise<void>;
  onDeleteCheckpoint: (checkpointId: string) => Promise<void>;
  onPrepareAction: (action: QuickAction) => void;
}) {
  const [tab, setTab] = useState<CenterTab>("tools");
  const [toolTab, setToolTab] = useState<ToolTab>("plugins");
  const [pluginSource, setPluginSource] = useState("");
  const [memoryDraft, setMemoryDraft] = useState("");
  const [checkpointLabel, setCheckpointLabel] = useState("");
  const [restoreTarget, setRestoreTarget] = useState<string | null>(null);
  const operationBusy = Boolean(busy);
  const agentActions = QUICK_ACTIONS.filter((action) => ["review", "security", "delegate", "research", "tests", "progress"].includes(action.id));

  async function installPlugin(): Promise<void> {
    const source = pluginSource.trim();
    if (!source) return;
    if (await onInstall(source)) setPluginSource("");
  }

  async function addMemory(): Promise<void> {
    const text = memoryDraft.trim();
    if (!text) return;
    if (await onAddMemory(text)) setMemoryDraft("");
  }

  async function createCheckpoint(): Promise<void> {
    if (await onCreateCheckpoint(checkpointLabel.trim() || undefined)) setCheckpointLabel("");
  }

  return (
    <div className="agent-center-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="agent-center" role="dialog" aria-modal="true" aria-labelledby="agent-center-title">
        <header>
          <div>
            <h2 id="agent-center-title"><PackageCheck size={19} /> Agent &amp; CLI Tools</h2>
            <p>{session ? session.workspace.sourceRoot : "Open a session to manage project memory and checkpoints."}</p>
          </div>
          <div>
            <button className="icon-button" type="button" disabled={operationBusy} aria-label="Refresh agent tools" title="Refresh" onClick={onRefresh}>
              <RefreshCw size={17} className={busy === "refresh" ? "spin" : undefined} />
            </button>
            <button className="icon-button" type="button" aria-label="Close Agent Control Center" onClick={onClose}><X size={18} /></button>
          </div>
        </header>

        <div className="agent-health" aria-label="Agent capability summary">
          <span className="healthy"><Brain size={14} /><strong>Native memory</strong><small>On</small></span>
          <span><Sparkles size={14} /><strong>Skills</strong><small>{inventory?.skills.length ?? 0}</small></span>
          <span><Network size={14} /><strong>MCP</strong><small>{inventory?.mcpServers.length ?? 0}</small></span>
          <span><History size={14} /><strong>Checkpoints</strong><small>{checkpoints.length}</small></span>
        </div>

        <nav className="agent-tabs" aria-label="Agent Control Center sections">
          <button type="button" className={tab === "tools" ? "active" : ""} onClick={() => setTab("tools")}><Blocks size={15} /> Tools</button>
          <button type="button" className={tab === "memory" ? "active" : ""} onClick={() => setTab("memory")} disabled={!session}><Brain size={15} /> Memory</button>
          <button type="button" className={tab === "checkpoints" ? "active" : ""} onClick={() => setTab("checkpoints")} disabled={!session}><History size={15} /> Checkpoints</button>
        </nav>

        {error ? (
          <div className="agent-error" role="alert">
            <ShieldAlert size={15} />
            <span>{error}</span>
            {reauthRequired ? <button type="button" onClick={onReauthenticate}>Sign in again</button> : null}
          </div>
        ) : null}

        <div className="agent-center-body">
          {tab === "tools" ? (
            <>
              {runtimes && runtimes.length > 0 ? (
                <section className="runtime-adapters-panel">
                  <div className="agent-section-heading">
                    <span><Terminal size={15} /> Official Agent Runtimes</span>
                    <small>{runtimes.filter((item) => item.available && item.authenticated).length}/{runtimes.length} ready</small>
                  </div>
                  <div className="runtime-adapter-grid">
                    {runtimes.map((adapter) => {
                      const ready = adapter.available && adapter.authenticated;
                      return (
                        <div className={`runtime-adapter-row ${ready ? "ready" : "unavailable"}`} key={adapter.id}>
                          <span className={`runtime-adapter-dot ${ready ? "ready" : "unavailable"}`} />
                          <span>
                            <strong>{adapter.label} <em>{runtimeKindBadge(adapter.kind)}</em></strong>
                            <small>{adapter.detail ?? adapter.endpointLabel ?? (ready ? "Ready" : "Unavailable")}</small>
                          </span>
                          <small className="runtime-adapter-meta">
                            {adapter.version ? `v${adapter.version.replace(/^v/, "")}` : adapter.supportsTools ? "Tools" : "Chat"}
                          </small>
                        </div>
                      );
                    })}
                  </div>
                </section>
              ) : null}

              <section className="copilot-runtime-panel">
                <div className="agent-section-heading">
                  <span><PackageCheck size={15} /> Copilot CLI</span>
                  <small className={runtime?.updateAvailable ? "runtime-update-ready" : "runtime-current"}>
                    {runtime ? runtime.updateAvailable ? "Update available" : "Up to date" : "Not checked"}
                  </small>
                </div>
                <div className="copilot-runtime-summary">
                  <div><small>Installed</small><strong>{runtime ? `v${runtime.currentVersion}` : "Unknown"}</strong></div>
                  <div><small>Latest stable</small><strong>{runtime ? `v${runtime.latestVersion}` : "Check now"}</strong></div>
                  <div className="copilot-runtime-actions">
                    <button className="secondary-button" type="button" disabled={operationBusy || reauthRequired} onClick={() => void onCheckRuntime()}>
                      <RefreshCw size={15} className={busy === "runtime:check" ? "spin" : undefined} />
                      Check for updates
                    </button>
                    <button className="primary-button" type="button" disabled={operationBusy || reauthRequired || !runtime?.updateAvailable} onClick={() => void onUpdateRuntime()}>
                      {busy === "runtime:update" ? <RefreshCw size={15} className="spin" /> : <Download size={15} />}
                      {runtime?.updateAvailable ? `Update to v${runtime.latestVersion}` : "Up to date"}
                    </button>
                  </div>
                </div>
                <p>Manual updates persist in the shared Copilot user cache. Active sessions keep their current process; new sessions use the updated CLI.</p>
              </section>

              <section className="agent-actions">
                <div className="agent-section-heading"><span><Bot size={15} /> Agent actions</span><small>Prepared in the composer before anything runs</small></div>
                <div>
                  {agentActions.map((action) => (
                    <button key={action.id} type="button" onClick={() => { onPrepareAction(action); onClose(); }}>
                      <span><strong>{action.title}</strong><small>{action.detail}</small></span><ChevronRight size={15} />
                    </button>
                  ))}
                </div>
              </section>

              <div className="tool-tabs" role="tablist" aria-label="Agent tool inventory">
                <button type="button" role="tab" aria-selected={toolTab === "plugins"} className={toolTab === "plugins" ? "active" : ""} onClick={() => setToolTab("plugins")}>Plugins <span>{inventory?.plugins.length ?? 0}</span></button>
                <button type="button" role="tab" aria-selected={toolTab === "skills"} className={toolTab === "skills" ? "active" : ""} onClick={() => setToolTab("skills")}>Skills <span>{inventory?.skills.length ?? 0}</span></button>
                <button type="button" role="tab" aria-selected={toolTab === "mcp"} className={toolTab === "mcp" ? "active" : ""} onClick={() => setToolTab("mcp")}>MCP <span>{inventory?.mcpServers.length ?? 0}</span></button>
              </div>

              {toolTab === "plugins" ? (
                <section className="agent-tool-section">
                  <form className="agent-inline-form" onSubmit={(event) => { event.preventDefault(); void installPlugin(); }}>
                    <label htmlFor="agent-plugin-source">Install plugin</label>
                    <div><input id="agent-plugin-source" value={pluginSource} disabled={operationBusy || reauthRequired} placeholder="owner/repo or plugin@marketplace" onChange={(event) => setPluginSource(event.target.value)} /><button className="primary-button" type="submit" disabled={operationBusy || reauthRequired || !pluginSource.trim()}><Plus size={15} /> Install</button></div>
                  </form>
                  <div className="agent-inventory-list" aria-live="polite">
                    {!inventory && operationBusy ? <p><RefreshCw size={15} className="spin" /> Reading agent tools</p> : null}
                    {inventory && inventory.plugins.length === 0 ? <p>No plugins installed.</p> : null}
                    {inventory?.plugins.map((plugin) => (
                      <div className="agent-inventory-row" key={plugin.name}>
                        <Blocks size={16} /><span><strong>{plugin.name}</strong><small>{plugin.detail}</small></span>
                        <div><button className="icon-button" type="button" disabled={operationBusy} aria-label={`Update ${plugin.name}`} title="Update" onClick={() => void onUpdate(plugin.name)}><RefreshCw size={15} className={busy === `update:${plugin.name}` ? "spin" : undefined} /></button><button className="icon-button danger" type="button" disabled={operationBusy} aria-label={`Uninstall ${plugin.name}`} title="Uninstall" onClick={() => void onUninstall(plugin.name)}><Trash2 size={15} /></button></div>
                      </div>
                    ))}
                  </div>
                  <button className="secondary-button agent-update-all" type="button" disabled={operationBusy || !inventory?.plugins.length} onClick={() => void onUpdate()}><RefreshCw size={15} /> Update all</button>
                </section>
              ) : null}

              {toolTab === "skills" ? (
                <section className="agent-tool-section agent-inventory-list">
                  {inventory?.skills.length ? inventory.skills.map((skill) => (
                    <div className="agent-inventory-row" key={`${skill.source}:${skill.name}`}>
                      <Sparkles size={16} /><span><strong>{skill.name}</strong><small>{skill.description}</small></span><em className={skill.enabled ? "enabled" : ""}>{skill.source}</em>
                    </div>
                  )) : <p>No agent skills found.</p>}
                </section>
              ) : null}

              {toolTab === "mcp" ? (
                <section className="agent-tool-section agent-inventory-list">
                  {inventory?.mcpServers.length ? inventory.mcpServers.map((server) => (
                    <div className="agent-inventory-row" key={server.name}>
                      <Network size={16} /><span><strong>{server.name}</strong><small>{server.transport} transport</small></span><em>{server.source}</em>
                    </div>
                  )) : <p>No MCP servers configured.</p>}
                </section>
              ) : null}
            </>
          ) : null}

          {tab === "memory" ? (
            <section className="agent-memory-section">
              <div className="agent-section-heading"><span><Brain size={15} /> Project memory</span><small>Shared by every Desk session for this source project</small></div>
              <form className="agent-memory-form" onSubmit={(event) => { event.preventDefault(); void addMemory(); }}>
                <textarea value={memoryDraft} maxLength={800} placeholder="Pin an architecture rule, command, convention, or decision..." onChange={(event) => setMemoryDraft(event.target.value)} />
                <div><small>{memoryDraft.length}/800</small><button className="primary-button" type="submit" disabled={operationBusy || !memoryDraft.trim()}><Plus size={15} /> Pin memory</button></div>
              </form>
              <div className="agent-memory-list">
                {memory.length === 0 ? <p>No pinned project memory yet. Native repository memory remains enabled for supported runtimes.</p> : memory.map((entry) => (
                  <div key={entry.memoryId}><Brain size={15} /><span><strong>{entry.text}</strong><small>{formatTimestamp(entry.updatedAt)}</small></span><button className="icon-button danger" type="button" disabled={operationBusy} aria-label="Delete project memory" onClick={() => void onDeleteMemory(entry.memoryId)}><Trash2 size={15} /></button></div>
                ))}
              </div>
            </section>
          ) : null}

          {tab === "checkpoints" ? (
            <section className="agent-checkpoint-section">
              <div className="agent-section-heading"><span><History size={15} /> Reversible checkpoints</span><small>Hidden Git snapshots; your branch and commits stay untouched</small></div>
              <form className="agent-inline-form" onSubmit={(event) => { event.preventDefault(); void createCheckpoint(); }}>
                <label htmlFor="checkpoint-label">Snapshot current files</label>
                <div><input id="checkpoint-label" value={checkpointLabel} maxLength={100} placeholder="Before auth refactor" onChange={(event) => setCheckpointLabel(event.target.value)} /><button className="primary-button" type="submit" disabled={operationBusy || Boolean(session?.promptActive)}><Database size={15} /> Save</button></div>
              </form>
              {session?.runnerActive ? <div className="checkpoint-notice"><ShieldAlert size={15} /> Stop this active session before restoring a checkpoint.</div> : null}
              <div className="checkpoint-list">
                {checkpoints.length === 0 ? <p>No checkpoints saved for this session.</p> : checkpoints.map((checkpoint) => (
                  <div key={checkpoint.checkpointId} className={restoreTarget === checkpoint.checkpointId ? "confirming" : ""}>
                    <span className={checkpoint.automatic ? "checkpoint-kind automatic" : "checkpoint-kind"}>{checkpoint.automatic ? <RotateCcw size={14} /> : <Check size={14} />}</span>
                    <span><strong>{checkpoint.label}</strong><small>{formatTimestamp(checkpoint.createdAt)} · {checkpoint.changedFiles} changed files · {checkpoint.commit.slice(0, 7)}</small></span>
                    {restoreTarget === checkpoint.checkpointId ? (
                      <div className="checkpoint-confirm"><button type="button" onClick={() => setRestoreTarget(null)}>Cancel</button><button type="button" disabled={operationBusy || Boolean(session?.runnerActive)} onClick={() => void onRestoreCheckpoint(checkpoint.checkpointId).then(() => setRestoreTarget(null))}>Restore files</button></div>
                    ) : (
                      <div><button className="icon-button" type="button" disabled={operationBusy || Boolean(session?.runnerActive)} aria-label={`Restore ${checkpoint.label}`} title="Restore" onClick={() => setRestoreTarget(checkpoint.checkpointId)}><RotateCcw size={15} /></button><button className="icon-button danger" type="button" disabled={operationBusy} aria-label={`Delete ${checkpoint.label}`} title="Delete" onClick={() => void onDeleteCheckpoint(checkpoint.checkpointId)}><Trash2 size={15} /></button></div>
                    )}
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </div>

        <footer>
          <span>Project memory and pre-execution approvals stay scoped to the host workspace. Secrets remain outside this UI.</span>
          {inventory?.output ? <details><summary>Plugin command output</summary><pre>{inventory.output}</pre></details> : null}
        </footer>
      </section>
    </div>
  );
}

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
}
