import {
  Bell,
  BellOff,
  Check,
  ChevronRight,
  CircleAlert,
  Download,
  Eye,
  EyeOff,
  FastForward,
  GitBranch,
  ListChecks,
  ListPlus,
  MessageSquarePlus,
  MessageCircleQuestion,
  PackageCheck,
  Play,
  Radio,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  WifiOff,
  X,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { PromptQueueAction, QueuedPrompt } from "@nas-copilot-desk/core";
import { extractQuickChoices, type QuickChoice } from "./quickChoices.js";
import { inboxSendLabel, inboxSessionState, type InboxSendIntent } from "./remoteInbox.js";
import { compactWorktreePath, resolveApprovalRisk, runtimeShortLabel } from "./runtimeUi.js";
import type { SessionActivitySnapshot } from "./types.js";
import { readDraft, writeDraft, type AttentionGroups } from "./mobileState.js";

type InboxTab = "needs" | "working" | "done";

export interface RemoteInboxProps {
  groups: AttentionGroups;
  selectedSessionId?: string;
  online: boolean;
  connection: "starting" | "open" | "closed" | "error";
  notificationsEnabled: boolean;
  notificationPermission: NotificationPermission | "unsupported";
  keepAwake: boolean;
  installAvailable: boolean;
  activeCount: number;
  stopAllBusy: boolean;
  actionBusyKey?: string;
  alwaysApproveGitPush?: boolean;
  titleForSession: (session: SessionActivitySnapshot) => string;
  onSelect: (session: SessionActivitySnapshot) => void;
  onMarkAllRead: () => void;
  onToggleNotifications: () => void;
  onToggleKeepAwake: () => void;
  onInstall: () => void;
  onOpenPlugins: () => void;
  onStopAll: () => void;
  onResolveApproval: (session: SessionActivitySnapshot, optionId: string) => void;
  onSendChoice: (session: SessionActivitySnapshot, choice: QuickChoice) => void;
  onSendMessage: (session: SessionActivitySnapshot, text: string, intent: InboxSendIntent) => Promise<boolean>;
  onManageQueue: (session: SessionActivitySnapshot, queueId: string, action: PromptQueueAction) => Promise<void>;
}

export interface MobileCommandCenterProps extends RemoteInboxProps {
  open: boolean;
  onClose: () => void;
}

export function MobileCommandCenter({ open, onClose, ...props }: MobileCommandCenterProps) {
  if (!open) return null;
  return (
    <div className="command-center-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="command-center remote-inbox-dialog" role="dialog" aria-modal="true" aria-labelledby="remote-inbox-dialog-title">
        <RemoteInboxPanel {...props} titleId="remote-inbox-dialog-title" onClose={onClose} />
      </section>
    </div>
  );
}

export function RemoteInboxPanel(props: RemoteInboxProps & { titleId?: string; onClose?: () => void }) {
  const [activeTab, setActiveTab] = useState<InboxTab>("needs");
  const [stopAllArmed, setStopAllArmed] = useState(false);
  const [replyingTo, setReplyingTo] = useState<string | undefined>(undefined);
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  useEffect(() => {
    if (props.activeCount === 0) setStopAllArmed(false);
  }, [props.activeCount]);

  const tabs: Array<{ id: InboxTab; label: string; count: number }> = [
    { id: "needs", label: "Needs you", count: props.groups.needsYou.length },
    { id: "working", label: "Working", count: props.groups.working.length },
    { id: "done", label: "Recent", count: props.groups.recentlyDone.length },
  ];
  const sessions = activeTab === "needs"
    ? props.groups.needsYou
    : activeTab === "working" ? props.groups.working : props.groups.recentlyDone;

  return (
    <div className="remote-inbox-panel">
      <header className="remote-inbox-header">
        <div>
          <h2 id={props.titleId}>Remote Inbox</h2>
          <p>{connectionCopy(props.online, props.connection)}</p>
        </div>
        <div>
          {props.groups.unreadCount > 0 ? (
            <button className="remote-inbox-read" type="button" onClick={props.onMarkAllRead}>Mark done read</button>
          ) : null}
          {props.onClose ? (
            <button className="icon-button" type="button" aria-label="Close Remote Inbox" onClick={props.onClose}>
              <X size={18} />
            </button>
          ) : null}
        </div>
      </header>

      <nav className="remote-inbox-tabs" role="tablist" aria-label="Remote session status">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={activeTab === tab.id ? "active" : ""}
            onClick={() => setActiveTab(tab.id)}
          >
            {tab.label}<span>{tab.count}</span>
          </button>
        ))}
      </nav>

      <div className="remote-inbox-list" role="tabpanel">
        {sessions.length === 0 ? <InboxEmpty tab={activeTab} /> : sessions.map((session) => (
          <InboxSession
            key={session.sessionId}
            session={session}
            selected={session.sessionId === props.selectedSessionId}
            title={props.titleForSession(session)}
            actionBusyKey={props.actionBusyKey}
            alwaysApproveGitPush={props.alwaysApproveGitPush}
            onSelect={() => props.onSelect(session)}
            onResolveApproval={(optionId) => props.onResolveApproval(session, optionId)}
            onSendChoice={(choice) => props.onSendChoice(session, choice)}
            replyOpen={replyingTo === session.sessionId}
            replyDraft={replyDrafts[session.sessionId] ?? ""}
            onToggleReply={() => {
              if (replyingTo === session.sessionId) {
                setReplyingTo(undefined);
                return;
              }
              const saved = readDraft(typeof window === "undefined" ? undefined : window.localStorage, inboxDraftScope(session.sessionId));
              if (saved) setReplyDrafts((drafts) => ({ ...drafts, [session.sessionId]: saved }));
              setReplyingTo(session.sessionId);
            }}
            onReplyDraft={(value) => {
              setReplyDrafts((current) => ({ ...current, [session.sessionId]: value }));
              writeDraft(typeof window === "undefined" ? undefined : window.localStorage, inboxDraftScope(session.sessionId), value);
            }}
            onSendMessage={async (text, intent) => {
              const sent = await props.onSendMessage(session, text, intent);
              if (!sent) return false;
              setReplyDrafts((current) => ({ ...current, [session.sessionId]: "" }));
              writeDraft(typeof window === "undefined" ? undefined : window.localStorage, inboxDraftScope(session.sessionId), "");
              setReplyingTo(undefined);
              return true;
            }}
            onManageQueue={(queueId, action) => props.onManageQueue(session, queueId, action)}
          />
        ))}
      </div>

      <div className="remote-inbox-controls" aria-label="Remote controls">
        <button type="button" aria-pressed={props.notificationsEnabled} onClick={props.onToggleNotifications}>
          {props.notificationsEnabled ? <Bell size={15} /> : <BellOff size={15} />}
          <span>Alerts<small>{notificationCopy(props.notificationPermission, props.notificationsEnabled)}</small></span>
        </button>
        <button type="button" aria-pressed={props.keepAwake} onClick={props.onToggleKeepAwake}>
          {props.keepAwake ? <Eye size={15} /> : <EyeOff size={15} />}
          <span>Awake<small>{props.keepAwake ? "On" : "Off"}</small></span>
        </button>
        <button type="button" onClick={props.onOpenPlugins}>
          <PackageCheck size={15} />
          <span>Agent tools<small>CLI, skills, plugins</small></span>
        </button>
        {props.installAvailable ? (
          <button type="button" onClick={props.onInstall}>
            <Download size={15} />
            <span>Install<small>Add Desk to device</small></span>
          </button>
        ) : null}
      </div>

      {props.activeCount > 0 ? (
        <div className="remote-stop-control">
          {!stopAllArmed ? (
            <button type="button" disabled={props.stopAllBusy} onClick={() => setStopAllArmed(true)}>
              <Square size={16} />
              <span><strong>Stop all live sessions</strong><small>{props.activeCount} active agent session{props.activeCount === 1 ? "" : "s"}</small></span>
            </button>
          ) : (
            <div role="alert">
              <span><strong>Stop {props.activeCount} live session{props.activeCount === 1 ? "" : "s"}?</strong><small>Conversation history and working files stay intact.</small></span>
              <button type="button" onClick={() => setStopAllArmed(false)}>Cancel</button>
              <button
                type="button"
                className="confirm"
                disabled={props.stopAllBusy}
                onClick={() => { props.onStopAll(); setStopAllArmed(false); }}
              >
                {props.stopAllBusy ? <RefreshCw size={14} className="spin" /> : <Square size={13} />} Stop all
              </button>
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function InboxSession({
  session,
  selected,
  title,
  actionBusyKey,
  alwaysApproveGitPush,
  onSelect,
  onResolveApproval,
  onSendChoice,
  replyOpen,
  replyDraft,
  onToggleReply,
  onReplyDraft,
  onSendMessage,
  onManageQueue,
}: {
  session: SessionActivitySnapshot;
  selected: boolean;
  title: string;
  actionBusyKey?: string;
  alwaysApproveGitPush?: boolean;
  onSelect: () => void;
  onResolveApproval: (optionId: string) => void;
  onSendChoice: (choice: QuickChoice) => void;
  replyOpen: boolean;
  replyDraft: string;
  onToggleReply: () => void;
  onReplyDraft: (value: string) => void;
  onSendMessage: (text: string, intent: InboxSendIntent) => Promise<boolean>;
  onManageQueue: (queueId: string, action: PromptQueueAction) => Promise<void>;
}) {
  const choices = session.status === "completed" ? extractQuickChoices(session.latestAgentMessage ?? "") : [];
  const tone = session.status === "waiting_for_approval" || choices.length > 1
    ? "attention"
    : session.status === "failed" ? "failed" : session.promptActive || session.runnerActive ? "active" : "done";
  const Icon = tone === "attention" || tone === "failed"
    ? CircleAlert
    : tone === "active" ? RefreshCw : Check;
  const approvalOptions = session.pendingApproval?.options ?? [];
  const approvalRisk = session.pendingApproval ? resolveApprovalRisk(session.pendingApproval) : undefined;
  const approvalCwd = session.pendingApproval?.cwd ?? session.workspace.workingRoot;
  const approvalIsolated = session.workspace.strategy === "worktree" || approvalCwd.includes(".desk-worktrees");
  const operationState = inboxSessionState(session);
  const primaryIntent: InboxSendIntent = operationState === "busy" ? "queue" : "send";
  const messageDisabled = !replyDraft.trim() || Boolean(actionBusyKey);

  async function submitMessage(intent: InboxSendIntent): Promise<void> {
    const text = replyDraft.trim();
    if (!text || actionBusyKey) return;
    await onSendMessage(text, intent);
  }

  return (
    <article className={`remote-inbox-item ${tone}${selected ? " selected" : ""}`}>
      <button className="remote-inbox-open" type="button" onClick={onSelect}>
        <Icon size={16} className={tone === "active" ? "spin" : undefined} />
        <span>
          <strong>{title}</strong>
          <small>{attentionStatus(session, choices.length > 1)} · {relativeTime(session.updatedAt)}</small>
        </span>
        {session.promptQueue.length > 0 ? <b>{session.promptQueue.length} queued</b> : null}
        <ChevronRight size={16} />
      </button>
      {session.pendingApproval && approvalRisk ? (
        <div
          className={`remote-inbox-request firewall risk-${approvalRisk.level}${approvalRisk.isGitPush ? " is-git-push" : ""}`}
          aria-label="Pre-execution Approval Firewall"
        >
          <div className="firewall-header">
            <span className="firewall-badge"><ShieldAlert size={13} /> Approval Firewall</span>
            <span className={`risk-pill risk-${approvalRisk.level}${approvalRisk.isGitPush ? " git-push" : ""}`}>
              {approvalRisk.label}
            </span>
          </div>
          <p className="firewall-title"><ListChecks size={14} /> {session.pendingApproval.title}</p>
          {session.pendingApproval.command ? <code className="firewall-command">{session.pendingApproval.command}</code> : null}
          <div className="firewall-meta">
            <span className="worktree-path-badge" title={approvalCwd}>
              <GitBranch size={11} />
              <span>{approvalIsolated ? "Worktree" : "Dir"}: {compactWorktreePath(approvalCwd)}</span>
            </span>
            <span className="firewall-guard-note">
              <ShieldCheck size={11} />
              Pre-execution firewall · {approvalIsolated ? "Worktree isolated" : "Workspace scoped"}
              {alwaysApproveGitPush !== false ? " · git push always gated" : ""}
            </span>
          </div>
          {approvalOptions.length ? (
            <div className="firewall-actions">
              {approvalOptions.map((option) => {
                const reject = option.kind === "reject" || option.kind.startsWith("reject_");
                const key = approvalActionKey(session.sessionId, option.optionId);
                return (
                  <button
                    key={option.optionId}
                    type="button"
                    className={reject ? "reject" : "allow"}
                    disabled={Boolean(actionBusyKey)}
                    onClick={() => onResolveApproval(option.optionId)}
                  >
                    {actionBusyKey === key ? <RefreshCw size={13} className="spin" /> : reject ? <X size={14} /> : <Check size={14} />}
                    {option.name}
                  </button>
                );
              })}
            </div>
          ) : <button className="remote-inbox-review" type="button" onClick={onSelect}>Review request</button>}
        </div>
      ) : choices.length > 1 ? (
        <div className="remote-inbox-request question">
          <p><MessageCircleQuestion size={14} /> {runtimeShortLabel(session.runtime)} is waiting for a choice</p>
          <p className="remote-inbox-snippet">{messageSnippet(session.latestAgentMessage)}</p>
          <div>
            {choices.map((choice) => {
              const key = choiceActionKey(session.sessionId, choice.response);
              return (
                <button key={choice.response} type="button" disabled={Boolean(actionBusyKey)} title={choice.response} onClick={() => onSendChoice(choice)}>
                  {actionBusyKey === key ? <RefreshCw size={13} className="spin" /> : null}{choice.label}
                </button>
              );
            })}
          </div>
        </div>
      ) : session.latestAgentMessage ? <p className="remote-inbox-snippet standalone">{messageSnippet(session.latestAgentMessage)}</p> : null}

      {session.promptQueue.length > 0 ? (
        <div className="remote-inbox-queue" aria-label={`${session.promptQueue.length} queued messages`}>
          <div className="remote-inbox-queue-heading">
            <span><ListPlus size={13} /> Message queue</span>
            <b>{session.promptQueue.length}</b>
          </div>
          {session.promptQueue.slice(0, 3).map((item, index) => (
            <QueuedMessage
              key={item.queueId}
              item={item}
              position={index + 1}
              busyKey={actionBusyKey}
              onAction={(action) => onManageQueue(item.queueId, action)}
            />
          ))}
          {session.promptQueue.length > 3 ? <small>+{session.promptQueue.length - 3} more in this session</small> : null}
        </div>
      ) : null}

      <div className="remote-inbox-item-actions">
        <button type="button" aria-expanded={replyOpen} onClick={onToggleReply}>
          <MessageSquarePlus size={14} /> {replyOpen ? "Close reply" : "Message"}
        </button>
        {!replyOpen && operationState === "resume" ? <span><Play size={12} /> Ready to resume</span> : null}
        {!replyOpen && operationState === "busy" ? <span><Radio size={12} /> Send without opening</span> : null}
      </div>

      {replyOpen ? (
        <form
          className="remote-inbox-reply"
          onSubmit={(event) => {
            event.preventDefault();
            void submitMessage(primaryIntent);
          }}
        >
          <textarea
            rows={3}
            value={replyDraft}
            autoFocus
            placeholder={operationState === "busy" ? "Add context to this running session..." : "Send a follow-up to this session..."}
            aria-label={`Message ${title}`}
            onChange={(event) => onReplyDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void submitMessage(primaryIntent);
              }
            }}
          />
          <div>
            <small>{operationState === "busy" ? "Queue keeps the current turn intact. Steer interrupts it." : "Starts a new turn in this saved session."}</small>
            <span>
              <button type="submit" disabled={messageDisabled}>
                {actionBusyKey === messageActionKey(session.sessionId, primaryIntent)
                  ? <RefreshCw size={13} className="spin" />
                  : operationState === "busy" ? <ListPlus size={13} /> : <Play size={13} />}
                {inboxSendLabel(operationState)}
              </button>
              {operationState === "busy" ? (
                <button
                  className="steer"
                  type="button"
                  disabled={messageDisabled}
                  onClick={() => void submitMessage("steer")}
                >
                  {actionBusyKey === messageActionKey(session.sessionId, "steer")
                    ? <RefreshCw size={13} className="spin" /> : <FastForward size={13} />} Steer now
                </button>
              ) : null}
            </span>
          </div>
        </form>
      ) : null}
    </article>
  );
}

function QueuedMessage({
  item,
  position,
  busyKey,
  onAction,
}: {
  item: QueuedPrompt;
  position: number;
  busyKey?: string;
  onAction: (action: PromptQueueAction) => Promise<void>;
}) {
  return (
    <div className="remote-inbox-queue-item">
      <span><b>{position}</b><span title={item.text}>{messageSnippet(item.text)}</span><small>{item.mode}</small></span>
      <div>
        <button
          type="button"
          title="Run this message next"
          aria-label={`Move queued message ${position} next`}
          disabled={Boolean(busyKey) || position === 1}
          onClick={() => void onAction("prioritize")}
        >
          {busyKey === queueActionKey(item.queueId, "prioritize") ? <RefreshCw size={13} className="spin" /> : <ListPlus size={13} />}
        </button>
        <button
          className="steer"
          type="button"
          title="Interrupt the current turn and use this message"
          aria-label={`Steer to queued message ${position}`}
          disabled={Boolean(busyKey)}
          onClick={() => void onAction("steer")}
        >
          {busyKey === queueActionKey(item.queueId, "steer") ? <RefreshCw size={13} className="spin" /> : <FastForward size={13} />}
        </button>
        <button
          className="remove"
          type="button"
          title="Remove queued message"
          aria-label={`Remove queued message ${position}`}
          disabled={Boolean(busyKey)}
          onClick={() => void onAction("remove")}
        >
          {busyKey === queueActionKey(item.queueId, "remove") ? <RefreshCw size={13} className="spin" /> : <Trash2 size={13} />}
        </button>
      </div>
    </div>
  );
}

function InboxEmpty({ tab }: { tab: InboxTab }) {
  const copy = tab === "needs"
    ? ["Nothing needs you", "Approvals and agent questions will appear here."]
    : tab === "working"
      ? ["No active turns", "Background sessions will show live status here."]
      : ["No recent sessions", "Completed and stopped work from the last 24 hours will appear here."];
  return <div className="remote-inbox-empty"><Check size={22} /><strong>{copy[0]}</strong><span>{copy[1]}</span></div>;
}

export function approvalActionKey(sessionId: string, optionId: string): string {
  return `approval:${sessionId}:${optionId}`;
}

export function choiceActionKey(sessionId: string, response: string): string {
  return `choice:${sessionId}:${response}`;
}

export function messageActionKey(sessionId: string, intent: InboxSendIntent): string {
  return `message:${sessionId}:${intent}`;
}

export function queueActionKey(queueId: string, action: PromptQueueAction): string {
  return `queue:${queueId}:${action}`;
}

function inboxDraftScope(sessionId: string): string {
  return `remote-inbox:${sessionId}`;
}

function attentionStatus(session: SessionActivitySnapshot, hasChoices: boolean): string {
  if (session.status === "waiting_for_approval") return "Approval required";
  if (hasChoices) return "Answer requested";
  if (session.status === "failed") return "Failed";
  if (session.promptActive || session.status === "streaming") return "Working";
  if (session.status === "starting" || session.status === "reconnecting") return "Starting";
  if (session.status === "completed") return "Completed";
  return session.status.replaceAll("_", " ");
}

function messageSnippet(value: string | undefined): string {
  const normalized = (value ?? "")
    .replace(/```[\s\S]*?```/g, " code ")
    .replace(/[`*_>#-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized;
}

function relativeTime(value: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(value)) / 1_000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}

function connectionCopy(online: boolean, connection: RemoteInboxProps["connection"]): React.ReactNode {
  if (!online) return <><WifiOff size={13} /> Device is offline</>;
  if (connection === "open") return <><Radio size={13} /> Live state connected</>;
  if (connection === "error") return <><CircleAlert size={13} /> Connection needs attention</>;
  return <><RefreshCw size={13} /> Reconnecting to live state</>;
}

function notificationCopy(permission: RemoteInboxProps["notificationPermission"], enabled: boolean): string {
  if (permission === "unsupported") return "Unavailable";
  if (permission === "denied") return "Blocked";
  if (enabled && permission === "granted") return "On";
  return "Off";
}
