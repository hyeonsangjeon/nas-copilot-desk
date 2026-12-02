import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";
import {
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Bell,
  Bot,
  Brain,
  ChevronDown,
  ChevronRight,
  Check,
  Circle,
  Clock3,
  Command,
  Copy,
  CornerUpLeft,
  FileCode2,
  FileDiff,
  FastForward,
  Folder,
  FolderPlus,
  FolderOpen,
  GitBranch,
  GitPullRequest,
  Globe2,
  LayoutList,
  ListPlus,
  ListTodo,
  Menu,
  MessageCircle,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  MoreHorizontal,
  Paperclip,
  PackageCheck,
  Pencil,
  Plus,
  Pin,
  Radio,
  RefreshCw,
  Send,
  Search,
  Settings2,
  ShieldAlert,
  ShieldCheck,
  Square,
  SlidersHorizontal,
  Target,
  Terminal,
  Trash2,
  User,
  WifiOff,
  X,
} from "lucide-react";
import { modelSupportsRuntime, runtimesForModel, type AgentRuntime, type CopilotMode, type CopilotRuntimeStatus, type DeliveryStatus, type DeskEvent, type DeskSessionStatus, type ProjectMemoryEntry, type PromptQueueAction, type QueuedPrompt, type RuntimeCenterSnapshot, type SessionWorkspace, type WorkspaceStrategy } from "@nas-copilot-desk/core";
import { DeskClientError, createDeskClient } from "./client.js";
import { projectConversation, type ConversationActivity, type ConversationMessage, type ConversationTurn } from "./conversation.js";
import { extractQuickChoices, type QuickChoice } from "./quickChoices.js";
import {
  compactWorktreePath,
  findModelLabel,
  groupRuntimesByKind,
  modelsForRuntime,
  resolveApprovalRisk,
  resolveRuntimeSelection,
  runtimeKindBadge,
  runtimeLabel,
  runtimeShortLabel,
  runtimeTransportDetail,
  runtimeTransportLabel,
} from "./runtimeUi.js";
import { activeActivityLabel, isActiveStatus, terminalSessionNotice, turnStatusPresentation } from "./sessionUi.js";
import type { AgentRuntimeAvailability, AuthState, BootstrapPayload, CopilotPluginInventory, ProjectWorkspaceInspection, SessionActivitySnapshot, SessionSnapshot, UploadedWorkspaceFile, WorkspaceCheckpoint, WorkspaceDirectory, WorkspaceProjectProvisionInput, WorkspaceReview } from "./types.js";
import type { SessionSettings } from "@nas-copilot-desk/core";
import {
  MobileCommandCenter,
  RemoteInboxPanel,
  approvalActionKey,
  choiceActionKey,
  messageActionKey,
  queueActionKey,
} from "./MobileCommandCenter.js";
import { addedQueuedPrompt, type InboxSendIntent } from "./remoteInbox.js";
import { CommandPalette } from "./CommandPalette.js";
import { ChangeReviewDialog } from "./ChangeReviewDialog.js";
import type { QuickAction } from "./quickActions.js";
import {
  DEFAULT_MOBILE_PREFERENCES,
  groupAttentionSessions,
  markAllSessionsSeen,
  markSessionSeen,
  notificationForTransition,
  readDraft,
  readMobilePreferences,
  readSeenSessions,
  writeDraft,
  writeMobilePreferences,
  type MobilePreferences,
} from "./mobileState.js";
import {
  notificationPermission,
  requestDeskNotifications,
  requestScreenWakeLock,
  showSessionNotification,
  subscribeClosedAppNotifications,
  unsubscribeClosedAppNotifications,
  type WakeLockHandle,
} from "./mobileRuntime.js";
import { composeSpeechPrompt } from "./speechTranscript.js";
import { SessionSearchDialog } from "./SessionSearchDialog.js";
import { SessionToolsSheet } from "./SessionToolsSheet.js";
import { buildSessionSearchIndex } from "./sessionSearch.js";
import { createSessionMarkdown, sessionExportFilename } from "./sessionExport.js";
import { RuntimeCenterDialog } from "./RuntimeCenterDialog.js";
import { DeliveryDialog } from "./DeliveryDialog.js";
import { AgentControlCenter } from "./AgentControlCenter.js";
import { composerKeyAction, MOBILE_COMPOSER_MEDIA_QUERY } from "./composerKey.js";
import { ProjectProvisionDialog } from "./ProjectProvisionDialog.js";

const client = createDeskClient();

type InspectorTab = "inbox" | "plan" | "changes" | "diff" | "output" | "session";
type InspectorDetailTab = Exclude<InspectorTab, "inbox">;

interface DirectoryPickerState {
  open: boolean;
  root: string;
  path: string;
  directories: WorkspaceDirectory[];
  loading: boolean;
  error?: string;
}

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

interface SpeechRecognitionResultLike {
  isFinal: boolean;
  0: { transcript: string };
}

interface SpeechRecognitionEventLike extends Event {
  results: ArrayLike<SpeechRecognitionResultLike>;
}

interface SpeechRecognitionLike {
  continuous: boolean;
  interimResults: boolean;
  lang: string;
  onresult: ((event: SpeechRecognitionEventLike) => void) | null;
  onerror: (() => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

interface SpeechWindow extends Window {
  SpeechRecognition?: new () => SpeechRecognitionLike;
  webkitSpeechRecognition?: new () => SpeechRecognitionLike;
}

const closedDirectoryPicker: DirectoryPickerState = {
  open: false,
  root: "",
  path: "",
  directories: [],
  loading: false,
};

export function App() {
  const [bootstrap, setBootstrap] = useState<BootstrapPayload | null>(null);
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [accessError, setAccessError] = useState<string | null>(null);
  const [settingsNotice, setSettingsNotice] = useState<string | null>(null);
  const [session, setSession] = useState<SessionSnapshot | null>(null);
  const [sessions, setSessions] = useState<SessionSnapshot[]>([]);
  const [events, setEvents] = useState<DeskEvent[]>([]);
  const [draftSettings, setDraftSettings] = useState<SessionSettings | null>(null);
  const [draftRuntime, setDraftRuntime] = useState<AgentRuntime>("copilot");
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [composerMode, setComposerMode] = useState<CopilotMode>("ask");
  const [connection, setConnection] = useState<"starting" | "open" | "closed" | "error">("starting");
  const [fleetConnection, setFleetConnection] = useState<"starting" | "open" | "closed" | "error">("starting");
  const [online, setOnline] = useState(() => typeof navigator === "undefined" || navigator.onLine);
  const [compactBusy, setCompactBusy] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [attachments, setAttachments] = useState<UploadedWorkspaceFile[]>([]);
  const [activeTab, setActiveTab] = useState<InspectorTab>("inbox");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [worktree, setWorktree] = useState("");
  const [workspaceStrategy, setWorkspaceStrategy] = useState<WorkspaceStrategy>("auto");
  const [workspaceInspection, setWorkspaceInspection] = useState<ProjectWorkspaceInspection | null>(null);
  const [workspaceBusy, setWorkspaceBusy] = useState(false);
  const [settingsBusy, setSettingsBusy] = useState(false);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [directoryPicker, setDirectoryPicker] = useState<DirectoryPickerState>(closedDirectoryPicker);
  const [projectProvisionOpen, setProjectProvisionOpen] = useState(false);
  const [projectProvisionBusy, setProjectProvisionBusy] = useState(false);
  const [projectProvisionError, setProjectProvisionError] = useState<string | undefined>(undefined);
  const [selectedQueueId, setSelectedQueueId] = useState<string | null>(null);
  const [queueBusyId, setQueueBusyId] = useState<string | null>(null);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [pluginInventory, setPluginInventory] = useState<CopilotPluginInventory | null>(null);
  const [copilotRuntime, setCopilotRuntime] = useState<CopilotRuntimeStatus | null>(null);
  const [projectMemory, setProjectMemory] = useState<ProjectMemoryEntry[]>([]);
  const [checkpoints, setCheckpoints] = useState<WorkspaceCheckpoint[]>([]);
  const [pluginBusy, setPluginBusy] = useState<string | null>(null);
  const [pluginError, setPluginError] = useState<string | null>(null);
  const [pluginAuthExpired, setPluginAuthExpired] = useState(false);
  const [commandCenterOpen, setCommandCenterOpen] = useState(false);
  const [commandPaletteOpen, setCommandPaletteOpen] = useState(false);
  const [commandQuery, setCommandQuery] = useState("");
  const [reviewOpen, setReviewOpen] = useState(false);
  const [workspaceReview, setWorkspaceReview] = useState<WorkspaceReview | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const [selectedReviewFile, setSelectedReviewFile] = useState<string | null>(null);
  const [runtimeOpen, setRuntimeOpen] = useState(false);
  const [runtimeSnapshot, setRuntimeSnapshot] = useState<RuntimeCenterSnapshot | null>(null);
  const [runtimeBusy, setRuntimeBusy] = useState(false);
  const [runtimeError, setRuntimeError] = useState<string | null>(null);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [deliveryStatus, setDeliveryStatus] = useState<DeliveryStatus | null>(null);
  const [deliveryBusy, setDeliveryBusy] = useState<string | null>(null);
  const [deliveryError, setDeliveryError] = useState<string | null>(null);
  const [mobilePreferences, setMobilePreferences] = useState<MobilePreferences>(() => (
    typeof window === "undefined" ? DEFAULT_MOBILE_PREFERENCES : readMobilePreferences(window.localStorage)
  ));
  const [notificationPermissionState, setNotificationPermissionState] = useState(() => notificationPermission());
  const [seenSessions, setSeenSessions] = useState<Record<string, string>>(() => (
    typeof window === "undefined" ? {} : readSeenSessions(window.localStorage)
  ));
  const [installPrompt, setInstallPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [dictating, setDictating] = useState(false);
  const [mobileSettingsOpen, setMobileSettingsOpen] = useState(false);
  const [sessionQuery, setSessionQuery] = useState("");
  const [managedSessionId, setManagedSessionId] = useState<string | null>(null);
  const [sessionToolsOpen, setSessionToolsOpen] = useState(false);
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  const [highlightedTimelineId, setHighlightedTimelineId] = useState<string | null>(null);
  const [stopAllBusy, setStopAllBusy] = useState(false);
  const [inboxActionBusy, setInboxActionBusy] = useState<string | undefined>(undefined);
  const [composerDragActive, setComposerDragActive] = useState(false);
  const [newUpdateCount, setNewUpdateCount] = useState(0);
  const [clock, setClock] = useState(() => Date.now());
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const uploadInputRef = useRef<HTMLInputElement | null>(null);
  const promptInputRef = useRef<HTMLTextAreaElement | null>(null);
  const autoFollowRef = useRef(true);
  const eventCursorRef = useRef<{ sessionId?: string; count: number }>({ count: 0 });
  const sessionsRef = useRef<SessionSnapshot[]>([]);
  const selectedSessionIdRef = useRef<string | undefined>(undefined);
  const preferencesRef = useRef(mobilePreferences);
  const draftScopeRef = useRef("new:");
  const wakeLockRef = useRef<WakeLockHandle | undefined>(undefined);
  const recognitionRef = useRef<SpeechRecognitionLike | undefined>(undefined);
  const highlightTimerRef = useRef<number | undefined>(undefined);

  useEffect(() => {
    void (async () => {
      try {
        const authState = await client.me();
        client.setCsrfToken(authState.csrfToken);
        setAuth(authState);
        const payload = await client.bootstrap();
        const normalizedPayload = { ...payload, projects: payload.projects ?? [] };
        const linkedSessionId = new URLSearchParams(window.location.search).get("session");
        const initialSession = payload.sessions.find((item) => item.sessionId === linkedSessionId) ?? payload.sessions[0];
        setBootstrap(normalizedPayload);
        setSessions(payload.sessions);
        sessionsRef.current = payload.sessions;
        setDraftSettings(initialSession?.settings ?? payload.settingsOptions.defaults);
        setDraftRuntime(initialSession?.runtime ?? "copilot");
        setComposerMode(initialSession?.mode ?? "ask");
        setWorktree(initialSession?.projectRoot ?? normalizedPayload.projects[0]?.path ?? payload.projectRoots[0] ?? "/workspaces/demo-app");
        setWorkspaceStrategy(initialSession?.workspace.strategy ?? (payload.worktreesEnabled ? "auto" : "direct"));
        if (initialSession) {
          setSession(initialSession);
          setEvents(initialSession.events);
          selectedSessionIdRef.current = initialSession.sessionId;
        }
      } catch (error) {
        handleActionError(error);
      }
    })();
  }, []);

  useEffect(() => {
    if (!session) return;
    return client.subscribe(
      session.sessionId,
      (event) => {
        setEvents((current) => (current.some((item) => item.seq === event.seq) ? current : [...current, event]));
        if (event.type === "session.status") {
          const payload = event.payload as { status: DeskSessionStatus };
          setSession((current) => (current ? { ...current, status: payload.status, updatedAt: event.emittedAt } : current));
        }
        if (event.type === "memory.updated") {
          const memory = event.payload as SessionSnapshot["memory"];
          setSession((current) => (current ? { ...current, memory, updatedAt: event.emittedAt } : current));
        }
        setSessions((current) => upsertSession(current, session.sessionId, event));
      },
      setConnection,
    );
  }, [session?.sessionId]);

  useEffect(() => {
    if (!bootstrap) return;
    return client.subscribeSessions((activity) => {
      const previous = new Map(sessionsRef.current.map((item) => [item.sessionId, item]));
      if (preferencesRef.current.notifications && notificationPermission() === "granted") {
        for (const next of activity.sessions) {
          const notification = notificationForTransition(previous.get(next.sessionId), next, baseName(next.projectRoot));
          if (notification && (document.visibilityState !== "visible" || selectedSessionIdRef.current !== next.sessionId)) {
            void showSessionNotification(notification).catch(() => undefined);
          }
        }
      }
      const merged = mergeSessionActivity(sessionsRef.current, activity.sessions);
      sessionsRef.current = merged;
      setSessions(merged);
      setSession((current) => {
        if (!current) return current;
        const next = activity.sessions.find((item) => item.sessionId === current.sessionId);
        return next ? { ...current, ...next, events: current.events } : current;
      });
      setBootstrap((current) => current
        ? { ...current, maxConcurrentSessions: activity.maxConcurrentSessions }
        : current);
    }, setFleetConnection);
  }, [bootstrap?.authMode]);

  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  useEffect(() => {
    selectedSessionIdRef.current = session?.sessionId;
  }, [session?.sessionId]);

  useEffect(() => {
    preferencesRef.current = mobilePreferences;
    if (typeof window !== "undefined") writeMobilePreferences(window.localStorage, mobilePreferences);
  }, [mobilePreferences]);

  useEffect(() => {
    if (mobilePreferences.notifications && notificationPermissionState !== "granted") {
      setMobilePreferences((current) => ({ ...current, notifications: false }));
    }
  }, [notificationPermissionState]);

  useEffect(() => {
    if (typeof window !== "undefined") writeDraft(window.localStorage, draftScopeRef.current, prompt);
  }, [prompt]);

  const draftScope = session ? `session:${session.sessionId}` : `new:${worktree}`;
  useEffect(() => {
    if (draftScopeRef.current === draftScope) return;
    draftScopeRef.current = draftScope;
    setPrompt(typeof window === "undefined" ? "" : readDraft(window.localStorage, draftScope));
  }, [draftScope]);

  useEffect(() => {
    const handleOnline = () => setOnline(true);
    const handleOffline = () => setOnline(false);
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  useEffect(() => {
    const handleInstallPrompt = (event: Event) => {
      event.preventDefault();
      setInstallPrompt(event as BeforeInstallPromptEvent);
    };
    window.addEventListener("beforeinstallprompt", handleInstallPrompt);
    return () => window.removeEventListener("beforeinstallprompt", handleInstallPrompt);
  }, []);

  useEffect(() => {
    const handleKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setCommandPaletteOpen(true);
      }
      if (event.key === "Escape") {
        setCommandPaletteOpen(false);
        setCommandCenterOpen(false);
        setReviewOpen(false);
        setSessionToolsOpen(false);
        setSessionSearchOpen(false);
        setRuntimeOpen(false);
        setDeliveryOpen(false);
      }
    };
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, []);

  useEffect(() => {
    if (!mobilePreferences.keepAwake) {
      void wakeLockRef.current?.release().catch(() => undefined);
      wakeLockRef.current = undefined;
      return;
    }
    const acquire = async () => {
      if (wakeLockRef.current && !wakeLockRef.current.released) return;
      try {
        wakeLockRef.current = await requestScreenWakeLock();
      } catch {
        setMobilePreferences((current) => ({ ...current, keepAwake: false }));
        setSettingsNotice("Screen wake lock is unavailable in this browser or power mode.");
      }
    };
    void acquire();
    const onVisibility = () => document.visibilityState === "visible" && void acquire();
    document.addEventListener("visibilitychange", onVisibility);
    return () => document.removeEventListener("visibilitychange", onVisibility);
  }, [mobilePreferences.keepAwake]);

  useEffect(() => () => {
    recognitionRef.current?.abort();
    void wakeLockRef.current?.release().catch(() => undefined);
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
  }, []);

  useEffect(() => {
    const input = promptInputRef.current;
    if (!input) return;
    input.style.height = "auto";
    input.style.height = `${Math.min(Math.max(input.scrollHeight, 48), 168)}px`;
  }, [prompt]);

  useEffect(() => {
    const currentId = session?.sessionId;
    const previous = eventCursorRef.current;
    if (previous.sessionId !== currentId) {
      eventCursorRef.current = { sessionId: currentId, count: events.length };
      autoFollowRef.current = true;
      setNewUpdateCount(0);
      timelineRef.current?.scrollTo({ top: timelineRef.current.scrollHeight });
      return;
    }

    const added = Math.max(0, events.length - previous.count);
    eventCursorRef.current = { sessionId: currentId, count: events.length };
    if (added === 0) return;
    if (autoFollowRef.current) {
      timelineRef.current?.scrollTo({ top: timelineRef.current.scrollHeight });
    } else {
      setNewUpdateCount((current) => current + added);
    }
  }, [events.length, session?.sessionId]);

  useEffect(() => {
    if (!directoryPicker.open) return;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setDirectoryPicker(closedDirectoryPicker);
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [directoryPicker.open]);

  useEffect(() => {
    if (!bootstrap || session || !worktree) {
      setWorkspaceInspection(null);
      return;
    }
    let cancelled = false;
    setWorkspaceInspection(null);
    void client.inspectWorkspace(worktree)
      .then((inspection) => {
        if (!cancelled) setWorkspaceInspection(inspection);
      })
      .catch(() => {
        if (!cancelled) setWorkspaceInspection(null);
      });
    return () => { cancelled = true; };
  }, [bootstrap?.worktreesEnabled, session?.sessionId, worktree]);

  const status = latestStatus(events) ?? session?.status ?? "stopped";
  const pendingApproval = latestPendingApproval(events, session?.pendingApproval);
  const changedFiles = latestChangedFiles(events);
  const planEntries = latestPlan(events);
  const output = outputLines(events);
  const settings = draftSettings ?? bootstrap?.settingsOptions.defaults;
  const runtime = session?.runtime ?? draftRuntime;
  const activeSessions = sessions.filter((item) => item.runnerActive);
  const activeCount = activeSessions.length;
  const maxConcurrentSessions = bootstrap?.maxConcurrentSessions ?? 3;
  const conflictingSession = activeSessions.find((item) =>
    item.sessionId !== session?.sessionId && pathsMatch(item.projectRoot, worktree));
  const capacityBlocked = !session?.runnerActive && activeCount >= maxConcurrentSessions;
  const workspaceBlocked = !session?.runnerActive && Boolean(conflictingSession);
  const turnInProgress = Boolean(session?.promptActive) || isTurnInProgress(status);
  const settingsDisabled = workspaceBusy || settingsBusy || handoffBusy || Boolean(session && isActiveStatus(status));
  const workspaceDisabled = workspaceBusy;
  const uploadDisabled = uploadBusy || workspaceBusy;
  const compactDisabled = compactBusy
    || !session
    || turnInProgress
    || (!session.runtimeSessionIds[session.runtime] && session.memory.turnCount === 0);
  const workspaceSourceRoot = session?.workspace.sourceRoot ?? worktree;
  const selectedProject = findProjectForPath(bootstrap?.projects ?? [], workspaceSourceRoot);
  const projectName = selectedProject?.name ?? baseName(workspaceSourceRoot);
  const conversation = useMemo(() => projectConversation(events), [events]);
  const sessionSearchEntries = useMemo(() => buildSessionSearchIndex(conversation.turns), [conversation.turns]);
  const sessionNotice = useMemo(() => terminalSessionNotice(events, agentLabel(runtime)), [events, runtime]);
  const submissionBlocked = uploadBusy
    || workspaceBlocked
    || capacityBlocked;
  const sendDisabled = submissionBlocked || (!prompt.trim() && attachments.length === 0);
  const queuedPrompts = session?.promptQueue ?? [];
  const statusEvent = latestStatusEvent(events);
  const statusPresentation = session
    ? turnStatusPresentation(status, Boolean(session.promptActive), queuedPrompts.length, agentLabel(runtime))
    : { tone: "ready" as const, label: "Ready", detail: `Start a ${agentLabel(runtime)} session with your first message.` };
  const lastAssistant = [...conversation.messages].reverse().find((message) => message.role === "assistant" && !message.streaming);
  const quickChoices = status === "completed" && !turnInProgress
    ? extractQuickChoices(lastAssistant?.text ?? "")
    : [];
  const liveConnection = session ? connection : fleetConnection;
  const attentionGroups = useMemo(() => groupAttentionSessions(sessions, seenSessions), [sessions, seenSessions]);
  const speechSupported = typeof window !== "undefined" && Boolean(
    (window as SpeechWindow).SpeechRecognition || (window as SpeechWindow).webkitSpeechRecognition,
  );
  const visibleSessions = useMemo(() => {
    const query = sessionQuery.trim().toLocaleLowerCase();
    if (!query) return sessions;
    return sessions.filter((item) => (
      sessionTitle(item, bootstrap).toLocaleLowerCase().includes(query)
      || item.projectRoot.toLocaleLowerCase().includes(query)
    ));
  }, [bootstrap, sessionQuery, sessions]);
  const sessionSections = useMemo(
    () => groupSessionRows(visibleSessions, attentionGroups),
    [attentionGroups, visibleSessions],
  );
  const managedSession = managedSessionId
    ? sessions.find((item) => item.sessionId === managedSessionId) ?? null
    : null;

  useEffect(() => {
    if (!session || document.visibilityState !== "visible") return;
    if (status !== "completed" && status !== "failed") return;
    setSeenSessions((current) => markSessionSeen(window.localStorage, current, session.sessionId, session.updatedAt));
  }, [session?.sessionId, session?.updatedAt, status]);

  useEffect(() => {
    setWorkspaceReview(null);
    setSelectedReviewFile(null);
    setReviewError(null);
  }, [worktree]);

  useEffect(() => {
    setRuntimeSnapshot(null);
    setRuntimeError(null);
    setDeliveryStatus(null);
    setDeliveryError(null);
  }, [session?.sessionId]);

  useEffect(() => {
    if (activeTab !== "changes" && activeTab !== "diff") return;
    if (workspaceReview || reviewBusy || reviewError) return;
    void loadWorkspaceReview();
  }, [activeTab, worktree, workspaceReview, reviewBusy, reviewError]);

  useEffect(() => {
    if (!turnInProgress) return;
    setClock(Date.now());
    const timer = window.setInterval(() => setClock(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [turnInProgress, session?.sessionId, status]);

  useEffect(() => {
    if (selectedQueueId && !queuedPrompts.some((item) => item.queueId === selectedQueueId)) {
      setSelectedQueueId(null);
    }
  }, [queuedPrompts, selectedQueueId]);

  async function ensureSession(): Promise<SessionSnapshot> {
    if (session) return session;
    const created = await client.createSession(worktree, settings ?? {
      model: "claude-sonnet-4.5",
      reasoningEffort: "max",
      longContext: true,
      permissionMode: "ask",
    }, composerMode, workspaceStrategy, draftRuntime);
    setSession(created);
    setWorktree(created.projectRoot);
    setWorkspaceStrategy(created.workspace.strategy);
    setEvents(created.events);
    setSessions((current) => [created, ...current.filter((item) => item.sessionId !== created.sessionId)]);
    updateSessionDeepLink(created.sessionId);
    return created;
  }

  async function dispatchPrompt(text: string, mode: CopilotMode): Promise<SessionSnapshot | undefined> {
    if (!text) return;
    const active = await ensureSession();
    autoFollowRef.current = true;
    const queuedBefore = active.promptQueue.length;
    const updated = await client.prompt(active.sessionId, text, mode);
    setSession((current) => current?.sessionId === updated.sessionId
      ? mergeSessionSnapshot(current, updated)
      : current);
    setSessions((current) => sortSessions(current.map((item) => item.sessionId === updated.sessionId
      ? mergeSessionSnapshot(item, updated)
      : item)));
    if (updated.promptQueue.length > queuedBefore) {
      setSettingsNotice(`Message queued as #${updated.promptQueue.length}. Tap it to steer or reorder.`);
    }
    return updated;
  }

  async function sendPrompt() {
    const text = promptWithAttachments(prompt.trim(), attachments);
    if (!text) return;
    abortDictation();
    await dispatchPrompt(text, composerMode);
    setPrompt("");
    setAttachments([]);
  }

  async function sendQuickChoice(choice: QuickChoice): Promise<void> {
    await dispatchPrompt(choice.response, composerMode);
  }

  async function manageQueuedPrompt(queueId: string, action: PromptQueueAction): Promise<void> {
    if (!session || queueBusyId) return;
    setQueueBusyId(queueId);
    try {
      const updated = await client.managePromptQueue(session.sessionId, queueId, action);
      setSession((current) => current?.sessionId === updated.sessionId ? mergeSessionSnapshot(current, updated) : current);
      setSessions((current) => sortSessions(current.map((item) => item.sessionId === updated.sessionId
        ? mergeSessionSnapshot(item, updated)
        : item)));
      setSelectedQueueId(null);
      setSettingsNotice(action === "steer"
        ? `Steering to the selected message. The ${agentLabel(runtime)} process stays alive.`
        : action === "prioritize" ? "Queued message moved to the next position." : "Queued message removed.");
    } finally {
      setQueueBusyId(null);
    }
  }

  async function editQueuedPrompt(item: QueuedPrompt): Promise<void> {
    if (!session || queueBusyId) return;
    setQueueBusyId(item.queueId);
    try {
      const updated = await client.managePromptQueue(session.sessionId, item.queueId, "remove");
      setSession((current) => current?.sessionId === updated.sessionId ? mergeSessionSnapshot(current, updated) : current);
      setSessions((current) => sortSessions(current.map((entry) => entry.sessionId === updated.sessionId
        ? mergeSessionSnapshot(entry, updated)
        : entry)));
      setComposerMode(item.mode);
      setPrompt(item.text);
      setSelectedQueueId(null);
      setSettingsNotice("Queued message returned to the composer for editing.");
      window.setTimeout(() => promptInputRef.current?.focus(), 0);
    } finally {
      setQueueBusyId(null);
    }
  }

  async function runPluginOperation(
    operation: string,
    action: () => Promise<CopilotPluginInventory>,
  ): Promise<boolean> {
    if (pluginBusy) return false;
    setPluginBusy(operation);
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      setPluginInventory(await action());
      return true;
    } catch (error) {
      handleAgentCenterError(error, "Plugin operation failed.");
      return false;
    } finally {
      setPluginBusy(null);
    }
  }

  function openPluginManager(): void {
    setPluginsOpen(true);
    void refreshAgentCenter();
  }

  function handleAgentCenterError(error: unknown, fallback: string): void {
    const authExpired = error instanceof DeskClientError && error.status === 401;
    setPluginAuthExpired(authExpired);
    setPluginError(authExpired
      ? "Your Desk login expired. Sign in again to manage Copilot CLI and agent tools."
      : error instanceof Error ? error.message : fallback);
  }

  async function refreshAgentCenter(): Promise<void> {
    if (pluginBusy) return;
    setPluginBusy("refresh");
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      const [inventory, runtime, memoryInventory, checkpointInventory] = await Promise.all([
        client.listPlugins(),
        client.getCopilotRuntime(true),
        session ? client.listProjectMemory(session.sessionId) : Promise.resolve({ entries: [] }),
        session ? client.listCheckpoints(session.sessionId) : Promise.resolve({ checkpoints: [] }),
      ]);
      setPluginInventory(inventory);
      setCopilotRuntime(runtime);
      setProjectMemory(memoryInventory.entries);
      setCheckpoints(checkpointInventory.checkpoints);
    } catch (error) {
      handleAgentCenterError(error, "Agent tools could not be loaded.");
    } finally {
      setPluginBusy(null);
    }
  }

  async function installPlugin(source: string): Promise<boolean> {
    return runPluginOperation("install", () => client.installPlugin(source));
  }

  async function checkCopilotRuntime(): Promise<void> {
    if (pluginBusy) return;
    setPluginBusy("runtime:check");
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      setCopilotRuntime(await client.getCopilotRuntime(true));
    } catch (error) {
      handleAgentCenterError(error, "Copilot updates could not be checked.");
    } finally {
      setPluginBusy(null);
    }
  }

  async function updateCopilotRuntime(): Promise<void> {
    if (pluginBusy) return;
    setPluginBusy("runtime:update");
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      const runtime = await client.updateCopilotRuntime();
      setCopilotRuntime(runtime);
      setSettingsNotice(
        runtime.updateAvailable
          ? "Copilot update downloaded. Start a new session to activate it."
          : `Copilot CLI ${runtime.currentVersion} is ready. New sessions use this version.`,
      );
    } catch (error) {
      handleAgentCenterError(error, "Copilot CLI could not be updated.");
    } finally {
      setPluginBusy(null);
    }
  }

  async function addProjectMemory(text: string): Promise<boolean> {
    if (!session || pluginBusy) return false;
    setPluginBusy("memory:add");
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      setProjectMemory((await client.addProjectMemory(session.sessionId, text)).entries);
      setSettingsNotice(`Project memory pinned. It will be applied to this project's ${agentLabel(runtime)} context.`);
      return true;
    } catch (error) {
      handleAgentCenterError(error, "Project memory could not be saved.");
      return false;
    } finally {
      setPluginBusy(null);
    }
  }

  async function deleteProjectMemory(memoryId: string): Promise<void> {
    if (!session || pluginBusy) return;
    setPluginBusy(`memory:delete:${memoryId}`);
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      setProjectMemory((await client.deleteProjectMemory(session.sessionId, memoryId)).entries);
    } catch (error) {
      handleAgentCenterError(error, "Project memory could not be deleted.");
    } finally {
      setPluginBusy(null);
    }
  }

  async function createCheckpoint(label?: string): Promise<boolean> {
    if (!session || pluginBusy) return false;
    setPluginBusy("checkpoint:create");
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      setCheckpoints((await client.createCheckpoint(session.sessionId, label)).checkpoints);
      setSettingsNotice("Checkpoint saved without changing the current branch or commit.");
      return true;
    } catch (error) {
      handleAgentCenterError(error, "Checkpoint could not be saved.");
      return false;
    } finally {
      setPluginBusy(null);
    }
  }

  async function restoreCheckpoint(checkpointId: string): Promise<void> {
    if (!session || pluginBusy) return;
    setPluginBusy(`checkpoint:restore:${checkpointId}`);
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      const restored = await client.restoreCheckpoint(session.sessionId, checkpointId);
      setCheckpoints(restored.checkpoints);
      setWorkspaceReview(null);
      setSettingsNotice(`Restored "${restored.restored.label}". A safety checkpoint was saved first.`);
    } catch (error) {
      handleAgentCenterError(error, "Checkpoint could not be restored.");
    } finally {
      setPluginBusy(null);
    }
  }

  async function deleteCheckpoint(checkpointId: string): Promise<void> {
    if (!session || pluginBusy) return;
    setPluginBusy(`checkpoint:delete:${checkpointId}`);
    setPluginError(null);
    setPluginAuthExpired(false);
    try {
      setCheckpoints((await client.deleteCheckpoint(session.sessionId, checkpointId)).checkpoints);
    } catch (error) {
      handleAgentCenterError(error, "Checkpoint could not be deleted.");
    } finally {
      setPluginBusy(null);
    }
  }

  async function loadWorkspaceReview(): Promise<void> {
    if (reviewBusy) return;
    setReviewBusy(true);
    setReviewError(null);
    try {
      const review = await client.reviewWorkspace(worktree);
      setWorkspaceReview(review);
      if (selectedReviewFile && !review.files.some((file) => file.path === selectedReviewFile)) {
        setSelectedReviewFile(null);
      }
    } catch (error) {
      setReviewError(error instanceof Error ? error.message : "Changes could not be loaded.");
    } finally {
      setReviewBusy(false);
    }
  }

  function openChangeReview(): void {
    setReviewOpen(true);
    if (!workspaceReview && !reviewBusy) void loadWorkspaceReview();
  }

  async function loadRuntimeCenter(): Promise<void> {
    if (!session || runtimeBusy) return;
    setRuntimeBusy(true);
    setRuntimeError(null);
    try {
      setRuntimeSnapshot(await client.getRuntimeCenter(session.sessionId));
    } catch (error) {
      setRuntimeError(error instanceof Error ? error.message : "Preview Hub could not be loaded.");
    } finally {
      setRuntimeBusy(false);
    }
  }

  function openRuntimeCenter(): void {
    if (!session) return;
    setRuntimeOpen(true);
    void loadRuntimeCenter();
  }

  async function createRuntimePreview(port: number, label?: string): Promise<void> {
    if (!session) return;
    setRuntimeBusy(true);
    setRuntimeError(null);
    try {
      await client.createPreview(session.sessionId, port, label);
      setRuntimeSnapshot(await client.getRuntimeCenter(session.sessionId));
    } catch (error) {
      setRuntimeError(error instanceof Error ? error.message : "Preview service could not be added.");
    } finally {
      setRuntimeBusy(false);
    }
  }

  async function deleteRuntimePreview(previewId: string): Promise<void> {
    if (!session) return;
    setRuntimeBusy(true);
    setRuntimeError(null);
    try {
      await client.deletePreview(session.sessionId, previewId);
      setRuntimeSnapshot(await client.getRuntimeCenter(session.sessionId));
    } catch (error) {
      setRuntimeError(error instanceof Error ? error.message : "Preview service could not be removed.");
    } finally {
      setRuntimeBusy(false);
    }
  }

  async function loadDeliveryStatus(): Promise<void> {
    if (!session || deliveryBusy) return;
    setDeliveryBusy("refresh");
    setDeliveryError(null);
    try {
      setDeliveryStatus(await client.getDeliveryStatus(session.sessionId));
    } catch (error) {
      setDeliveryError(error instanceof Error ? error.message : "Delivery status could not be loaded.");
    } finally {
      setDeliveryBusy(null);
    }
  }

  function openDelivery(): void {
    if (!session) return;
    setDeliveryOpen(true);
    void loadDeliveryStatus();
  }

  async function runDeliveryAction(
    action: "commit" | "push" | "pull-request" | "merge",
    operation: () => Promise<DeliveryStatus>,
  ): Promise<void> {
    if (!session || deliveryBusy) return;
    setDeliveryBusy(action);
    setDeliveryError(null);
    try {
      setDeliveryStatus(await operation());
      setWorkspaceReview(null);
    } catch (error) {
      setDeliveryError(error instanceof Error ? error.message : "Delivery action failed.");
    } finally {
      setDeliveryBusy(null);
    }
  }

  function prepareReviewPrompt(): void {
    setComposerMode("ask");
    setPrompt("Review the current worktree changes. Lead with concrete bugs, regressions, security risks, and missing tests, ordered by severity with file references. Do not modify files until I respond.");
    setReviewOpen(false);
    window.setTimeout(() => promptInputRef.current?.focus(), 0);
  }

  function prepareReviewFeedback(feedbackPrompt: string): void {
    setComposerMode("ask");
    setPrompt((current) => current.trim() ? `${current.trim()}\n\n${feedbackPrompt}` : feedbackPrompt);
    setReviewOpen(false);
    window.setTimeout(() => promptInputRef.current?.focus(), 0);
  }

  function applyQuickAction(action: QuickAction): void {
    setComposerMode(action.mode);
    setPrompt((current) => current.trim() ? `${current.trim()}\n\n${action.prompt}` : action.prompt);
    setCommandPaletteOpen(false);
    setCommandQuery("");
    window.setTimeout(() => promptInputRef.current?.focus(), 0);
  }

  async function toggleNotifications(): Promise<void> {
    if (mobilePreferences.notifications) {
      try {
        const endpoint = await unsubscribeClosedAppNotifications();
        if (endpoint && bootstrap?.pushEnabled) await client.unsubscribePush(endpoint);
      } catch (error) {
        setSettingsNotice(error instanceof Error ? error.message : "Closed-app notifications could not be disabled remotely.");
      }
      setMobilePreferences((current) => ({ ...current, notifications: false }));
      return;
    }
    const permission = await requestDeskNotifications();
    setNotificationPermissionState(permission);
    if (permission === "granted") {
      try {
        if (bootstrap?.pushEnabled && bootstrap.vapidPublicKey) {
          const subscription = await subscribeClosedAppNotifications(bootstrap.vapidPublicKey);
          await client.subscribePush(subscription);
          setSettingsNotice("Task alerts are on, including when this app is closed.");
        } else {
          setSettingsNotice("Task alerts are on while this app is running. Closed-app push is not configured yet.");
        }
        setMobilePreferences((current) => ({ ...current, notifications: true }));
      } catch (error) {
        setMobilePreferences((current) => ({ ...current, notifications: false }));
        setSettingsNotice(error instanceof Error ? error.message : "Closed-app notifications could not be enabled.");
      }
    } else if (permission === "denied") {
      setSettingsNotice("Notifications are blocked. Allow them in this site's browser settings.");
    } else {
      setSettingsNotice("This browser does not support task notifications.");
    }
  }

  function toggleKeepAwake(): void {
    setMobilePreferences((current) => ({ ...current, keepAwake: !current.keepAwake }));
  }

  async function installDesk(): Promise<void> {
    if (!installPrompt) return;
    await installPrompt.prompt();
    await installPrompt.userChoice;
    setInstallPrompt(null);
  }

  function selectActivitySession(activity: SessionActivitySnapshot): void {
    const target = sessions.find((item) => item.sessionId === activity.sessionId);
    if (target) selectSession(target);
    setCommandCenterOpen(false);
  }

  function openRemoteInbox(): void {
    setActiveTab("inbox");
    if (window.matchMedia("(max-width: 1180px)").matches) setCommandCenterOpen(true);
  }

  async function resolveAttentionApproval(target: SessionActivitySnapshot, optionId: string): Promise<void> {
    const approval = target.pendingApproval;
    if (!approval || inboxActionBusy) return;
    const busyKey = approvalActionKey(target.sessionId, optionId);
    setInboxActionBusy(busyKey);
    try {
      await client.resolveApproval(target.sessionId, approval.approvalId, optionId);
    } finally {
      setInboxActionBusy(undefined);
    }
  }

  async function sendAttentionChoice(target: SessionActivitySnapshot, choice: QuickChoice): Promise<void> {
    if (inboxActionBusy) return;
    const busyKey = choiceActionKey(target.sessionId, choice.response);
    setInboxActionBusy(busyKey);
    try {
      const updated = await client.prompt(target.sessionId, choice.response, target.mode);
      setSessions((current) => sortSessions(current.map((item) => item.sessionId === updated.sessionId
        ? mergeSessionSnapshot(item, updated)
        : item)));
      setSession((current) => current?.sessionId === updated.sessionId
        ? mergeSessionSnapshot(current, updated)
        : current);
      setSettingsNotice(`Answer sent to ${sessionTitle(updated, bootstrap)}.`);
    } finally {
      setInboxActionBusy(undefined);
    }
  }

  function applyRemoteSessionUpdate(updated: SessionSnapshot): void {
    setSessions((current) => sortSessions(current.map((item) => item.sessionId === updated.sessionId
      ? mergeSessionSnapshot(item, updated)
      : item)));
    setSession((current) => current?.sessionId === updated.sessionId
      ? mergeSessionSnapshot(current, updated)
      : current);
  }

  async function sendRemoteInboxMessage(
    target: SessionActivitySnapshot,
    text: string,
    intent: InboxSendIntent,
  ): Promise<void> {
    if (inboxActionBusy) return;
    const busyKey = messageActionKey(target.sessionId, intent);
    setInboxActionBusy(busyKey);
    try {
      let updated = await client.prompt(target.sessionId, text, target.mode);
      const queued = addedQueuedPrompt(target.promptQueue, updated.promptQueue);
      if (intent === "steer" && queued) {
        updated = await client.managePromptQueue(target.sessionId, queued.queueId, "steer");
      }
      applyRemoteSessionUpdate(updated);
      const title = sessionTitle(updated, bootstrap);
      setSettingsNotice(intent === "steer" && queued
        ? `Steering ${title} to the new message now.`
        : queued ? `Message queued in ${title}.` : `Message sent to ${title}.`);
    } finally {
      setInboxActionBusy(undefined);
    }
  }

  async function manageRemoteInboxQueue(
    target: SessionActivitySnapshot,
    queueId: string,
    action: PromptQueueAction,
  ): Promise<void> {
    if (inboxActionBusy) return;
    const busyKey = queueActionKey(queueId, action);
    setInboxActionBusy(busyKey);
    try {
      const updated = await client.managePromptQueue(target.sessionId, queueId, action);
      applyRemoteSessionUpdate(updated);
      setSettingsNotice(action === "steer"
        ? `Steering ${sessionTitle(updated, bootstrap)} to the selected message.`
        : action === "prioritize" ? "Queued message moved to the front." : "Queued message removed.");
    } finally {
      setInboxActionBusy(undefined);
    }
  }

  function markAllAttentionRead(): void {
    setSeenSessions(markAllSessionsSeen(window.localStorage, sessions));
  }

  function openSessionManager(target: SessionSnapshot): void {
    setManagedSessionId(target.sessionId);
  }

  async function updateManagedSession(metadata: { name?: string; pinned?: boolean }): Promise<void> {
    if (!managedSession) return;
    const updated = await client.updateSessionMetadata(managedSession.sessionId, metadata);
    setSessions((current) => sortSessions(current.map((item) => item.sessionId === updated.sessionId ? updated : item)));
    if (session?.sessionId === updated.sessionId) setSession(updated);
  }

  async function deleteManagedSession(): Promise<void> {
    if (!managedSession || managedSession.runnerActive) return;
    await client.disposeSession(managedSession.sessionId);
    setSessions((current) => current.filter((item) => item.sessionId !== managedSession.sessionId));
    if (session?.sessionId === managedSession.sessionId) {
      setSession(null);
      setEvents([]);
      setAttachments([]);
      updateSessionDeepLink();
    }
    setManagedSessionId(null);
  }

  async function cleanupManagedWorktree(force: boolean): Promise<"removed" | "dirty"> {
    if (!managedSession || managedSession.runnerActive || managedSession.workspace.strategy !== "worktree") return "dirty";
    try {
      const updated = await client.cleanupWorktree(managedSession.sessionId, force);
      setSessions((current) => sortSessions(current.map((item) => item.sessionId === updated.sessionId ? updated : item)));
      if (session?.sessionId === updated.sessionId) setSession(updated);
      return "removed";
    } catch (error) {
      if (!force && error instanceof DeskClientError && error.status === 409) return "dirty";
      throw error;
    }
  }

  async function copyMessage(text: string): Promise<void> {
    await navigator.clipboard.writeText(text);
    setSettingsNotice("Response copied to clipboard.");
  }

  async function copySessionLink(): Promise<void> {
    if (!session) return;
    const url = new URL(window.location.href);
    url.searchParams.set("session", session.sessionId);
    await navigator.clipboard.writeText(url.toString());
    setSessionToolsOpen(false);
    setSettingsNotice("Session link copied. It opens this exact thread after sign-in.");
  }

  async function exportCurrentSession(): Promise<void> {
    if (!session) return;
    const title = sessionTitle(session, bootstrap);
    const markdown = createSessionMarkdown({
      title,
      projectLabel: projectName,
      modelLabel: modelLabel(bootstrap, session.settings.model),
      session,
      conversation,
    });
    downloadTextFile(sessionExportFilename(title, session.updatedAt), markdown);
    setSessionToolsOpen(false);
    setSettingsNotice("Session exported as Markdown.");
  }

  function openSessionSearch(): void {
    setSessionToolsOpen(false);
    setSessionSearchOpen(true);
  }

  function jumpToTimelineTarget(targetId: string): void {
    setSessionSearchOpen(false);
    setHighlightedTimelineId(targetId);
    autoFollowRef.current = false;
    window.requestAnimationFrame(() => {
      const target = document.getElementById(`timeline-${targetId}`);
      const details = target?.closest("details");
      if (details instanceof HTMLDetailsElement) details.open = true;
      target?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    if (highlightTimerRef.current) window.clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = window.setTimeout(() => setHighlightedTimelineId(null), 2_400);
  }

  function jumpToApproval(): void {
    autoFollowRef.current = false;
    document.getElementById("pending-approval")?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  function quoteMessage(text: string): void {
    const quote = quoteForPrompt(text);
    setPrompt((current) => `${current.trimEnd()}${current.trim() ? "\n\n" : ""}${quote}\n\n`);
    requestAnimationFrame(() => promptInputRef.current?.focus());
  }

  function toggleDictation(): void {
    if (dictating) {
      recognitionRef.current?.stop();
      return;
    }
    const SpeechRecognition = (window as SpeechWindow).SpeechRecognition ?? (window as SpeechWindow).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      setSettingsNotice("Voice input is not supported by this browser.");
      return;
    }
    const recognition = new SpeechRecognition();
    const basePrompt = prompt.trimEnd();
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.lang = navigator.language || "ko-KR";
    recognition.onresult = (event) => {
      const candidates = Array.from({ length: event.results.length }, (_, index) => ({
        transcript: event.results[index]?.[0]?.transcript ?? "",
        isFinal: Boolean(event.results[index]?.isFinal),
      }));
      setPrompt(composeSpeechPrompt(basePrompt, candidates));
    };
    recognition.onerror = () => {
      setSettingsNotice("Voice input stopped. Check microphone permission and try again.");
      setDictating(false);
    };
    recognition.onend = () => {
      recognitionRef.current = undefined;
      setDictating(false);
    };
    recognitionRef.current = recognition;
    setDictating(true);
    recognition.start();
  }

  function abortDictation(): void {
    const recognition = recognitionRef.current;
    if (!recognition) return;
    recognition.onresult = null;
    recognition.onend = null;
    recognition.onerror = null;
    recognitionRef.current = undefined;
    setDictating(false);
    recognition.abort();
  }

  async function uploadSelectedFiles(files: File[]): Promise<void> {
    if (uploadDisabled || files.length === 0) return;
    if (files.length > 8) throw new Error("Upload up to 8 files at a time.");
    if (files.some((file) => file.size > 25 * 1024 * 1024)) throw new Error("Each uploaded file must be 25 MB or smaller.");
    if (files.reduce((total, file) => total + file.size, 0) > 50 * 1024 * 1024) throw new Error("Each upload batch must be 50 MB or smaller.");

    setUploadBusy(true);
    try {
      const targetSession = session ?? await ensureSession();
      const uploaded = await client.uploadFiles(targetSession.projectRoot, files);
      setAttachments((current) => [...current, ...uploaded]);
      setSettingsNotice(`${countLabel(uploaded.length, "file")} uploaded to this session's ${targetSession.workspace.strategy === "worktree" ? "isolated worktree" : "working directory"}.`);
    } finally {
      setUploadBusy(false);
    }
  }

  function handleComposerPaste(event: ReactClipboardEvent<HTMLTextAreaElement>): void {
    const files = Array.from(event.clipboardData.files ?? []);
    if (files.length === 0) return;
    event.preventDefault();
    void runAction(() => uploadSelectedFiles(files));
  }

  function handleComposerDrop(event: ReactDragEvent<HTMLFormElement>): void {
    event.preventDefault();
    setComposerDragActive(false);
    const files = Array.from(event.dataTransfer.files ?? []);
    if (files.length > 0) void runAction(() => uploadSelectedFiles(files));
  }

  async function signOut() {
    if (auth?.authMode === "local-dev") {
      setAccessError("Local development auth bypass is active; sign-out is unavailable in this mode.");
      return;
    }
    await client.logout();
    window.location.assign("/auth/login");
  }

  async function resolveApproval(optionId: string) {
    if (!session || !pendingApproval) return;
    await client.resolveApproval(session.sessionId, pendingApproval.approvalId, optionId);
  }

  async function compactSession(): Promise<void> {
    if (!session || compactDisabled) return;
    setCompactBusy(true);
    try {
      const updated = await client.compactSession(session.sessionId);
      setSession(updated);
      setEvents(updated.events);
      setSessions((current) => sortSessions([updated, ...current.filter((item) => item.sessionId !== updated.sessionId)]));
      setSettingsNotice(`${agentLabel(runtime)} context compacted. This session's bounded recovery memory remains available.`);
    } finally {
      setCompactBusy(false);
    }
  }

  async function runAction(action: () => Promise<void>): Promise<void> {
    try {
      setAccessError(null);
      setSettingsNotice(null);
      await action();
    } catch (error) {
      handleActionError(error);
    }
  }

  function handleActionError(error: unknown): void {
    if (error instanceof DeskClientError && error.status === 401) {
      setAuth(null);
      setSession(null);
      setSessions([]);
      setEvents([]);
      setConnection("closed");
      setAuthError(error.message);
      if (auth?.authMode !== "local-dev") {
        window.location.assign("/auth/login");
      }
      return;
    }
    if (error instanceof DeskClientError && error.status === 403) {
      setAccessError(error.message);
      return;
    }
    setAccessError(error instanceof Error ? error.message : "Action failed.");
  }

  async function updateSettings(next: SessionSettings): Promise<void> {
    if (settingsDisabled) return;
    if (settingsMatch(settings, next)) return;
    setSettingsNotice(null);
    if (session && isModelOnlyChange(session.settings, next)) {
      setSettingsBusy(true);
      try {
        const updated = await client.updateSessionModel(session.sessionId, next.model);
        setSession(updated);
        setEvents(updated.events);
        setSessions((current) => sortSessions([
          updated,
          ...current.filter((item) => item.sessionId !== updated.sessionId),
        ]));
        setDraftSettings(updated.settings);
        setSettingsNotice(`Model changed to ${modelLabel(bootstrap, updated.settings.model)}. This conversation and context stay in the same session.`);
      } finally {
        setSettingsBusy(false);
      }
      return;
    }
    setDraftSettings(next);
    if (session) {
      setSession(null);
      setEvents([]);
      setAttachments([]);
      setConnection("starting");
    }
    setSettingsNotice("Settings will be used for a new session. Existing sessions keep running in the background.");
  }

  async function changeRuntime(nextRuntime: AgentRuntime): Promise<void> {
    if (nextRuntime === runtime || settingsDisabled) return;
    const resolution = resolveRuntimeSelection({
      nextRuntime,
      currentModel: settings?.model,
      hasSession: Boolean(session),
      runtimes: bootstrap?.agentRuntimes ?? [],
      fallbackModels: bootstrap?.settingsOptions.models ?? [],
    });
    if (!resolution.ok) {
      throw new DeskClientError(resolution.status, resolution.message);
    }

    if (!session) {
      setDraftRuntime(nextRuntime);
      if (resolution.nextModel && settings) {
        setDraftSettings({ ...settings, model: resolution.nextModel });
      }
      const nextLabel = runtimeLabel(nextRuntime, bootstrap?.agentRuntimes);
      setSettingsNotice(
        resolution.modelAutoSwitched && resolution.nextModel
          ? `${nextLabel} selected with ${modelLabel(bootstrap, resolution.nextModel, nextRuntime)}.`
          : `${nextLabel} will run the new session in this working directory.`,
      );
      return;
    }

    setHandoffBusy(true);
    try {
      const updated = await client.handoffSession(session.sessionId, nextRuntime);
      setSession(updated);
      setEvents(updated.events);
      setSessions((current) => sortSessions([
        updated,
        ...current.filter((item) => item.sessionId !== updated.sessionId),
      ]));
      setDraftRuntime(updated.runtime);
      setDraftSettings(updated.settings);
      setSettingsNotice(`${runtimeLabel(updated.runtime, bootstrap?.agentRuntimes)} is ready in the same session. Your recent conversation, plan, files, and project memory will be carried into the next turn.`);
    } finally {
      setHandoffBusy(false);
    }
  }

  async function refreshModels(): Promise<void> {
    if (!bootstrap || modelsBusy) return;
    setModelsBusy(true);
    try {
      const [catalog, runtimeResponse] = await Promise.all([
        client.getModelCatalog(true),
        client.getRuntimes(true).catch(() => undefined),
      ]);
      const selectedModel = settings?.model;
      setBootstrap((current) => {
        if (!current) return current;
        const selectedOption = selectedModel
          ? current.settingsOptions.models.find((model) => model.id === selectedModel)
          : undefined;
        const models = selectedModel && !catalog.models.some((model) => model.id === selectedModel)
          ? [
              ...catalog.models,
              selectedOption ?? {
                id: selectedModel,
                label: selectedModel,
                runtimes: runtimesForModel(selectedModel),
              },
            ]
          : catalog.models;
        return {
          ...current,
          modelCatalog: catalog,
          agentRuntimes: runtimeResponse?.runtimes ?? current.agentRuntimes,
          settingsOptions: { ...current.settingsOptions, models },
        };
      });
      const source = catalog.source === "github-copilot"
        ? "GitHub Copilot"
        : catalog.source === "local"
          ? "local adapters"
          : catalog.source === "provider"
            ? "provider catalog"
            : "cached fallback";
      const runtimeCount = runtimeResponse?.runtimes.length;
      setSettingsNotice(
        `${catalog.models.length} models loaded from ${source}${catalog.stale ? " (stale)" : ""}${runtimeCount ? ` · ${runtimeCount} adapters checked` : ""}.`,
      );
    } finally {
      setModelsBusy(false);
    }
  }

  async function switchWorktree(nextPath: string): Promise<void> {
    if (nextPath === worktree) return;
    setWorkspaceBusy(true);
    try {
      setWorktree(nextPath);
      setWorkspaceStrategy(bootstrap?.worktreesEnabled ? "auto" : "direct");
      setSession(null);
      setEvents([]);
      setAttachments([]);
      setConnection("starting");
      setSettingsNotice("Working directory will be used for a new session. Existing sessions keep running in the background.");
      setAccessError(null);
      setDrawerOpen(false);
      setSessionToolsOpen(false);
      setSessionSearchOpen(false);
      updateSessionDeepLink();
    } finally {
      setWorkspaceBusy(false);
    }
  }

  async function loadPickerDirectory(nextPath: string, root = directoryPicker.root): Promise<void> {
    if (!root || !pathWithin(nextPath, root)) return;
    setDirectoryPicker((current) => ({ ...current, open: true, root, path: nextPath, loading: true, error: undefined }));
    try {
      const listing = await client.listDirectories(nextPath);
      setDirectoryPicker((current) => current.open && current.root === root
        ? { ...current, path: listing.parent, directories: listing.directories, loading: false, error: undefined }
        : current);
    } catch (error) {
      setDirectoryPicker((current) => current.open && current.root === root
        ? { ...current, loading: false, error: error instanceof Error ? error.message : "Directory could not be loaded." }
        : current);
    }
  }

  async function openDirectoryPicker(): Promise<void> {
    if (!bootstrap || workspaceDisabled) return;
    const root = selectedProject?.path ?? findAllowedRoot(worktree, bootstrap.projectRoots) ?? worktree;
    setDirectoryPicker({ open: true, root, path: worktree, directories: [], loading: true });
    await loadPickerDirectory(worktree, root);
  }

  async function applyPickerDirectory(): Promise<void> {
    await switchWorktree(directoryPicker.path);
    setDirectoryPicker(closedDirectoryPicker);
  }

  async function provisionProject(input: WorkspaceProjectProvisionInput): Promise<void> {
    if (projectProvisionBusy) return;
    setProjectProvisionBusy(true);
    setProjectProvisionError(undefined);
    try {
      const result = await client.provisionProject(input);
      setBootstrap((current) => current ? { ...current, projects: result.projects } : current);
      await switchWorktree(result.project.path);
      setSettingsNotice(`${result.project.name} is ready in the workspace.`);
      setProjectProvisionOpen(false);
    } catch (error) {
      if (error instanceof DeskClientError && error.status === 401) {
        handleActionError(error);
        setProjectProvisionOpen(false);
      } else {
        setProjectProvisionError(error instanceof Error ? error.message : "Project could not be created.");
      }
    } finally {
      setProjectProvisionBusy(false);
    }
  }

  function selectSession(nextSession: SessionSnapshot) {
    setSession(nextSession);
    setWorktree(nextSession.projectRoot);
    setWorkspaceStrategy(nextSession.workspace.strategy);
    setEvents(nextSession.events);
    setDraftSettings(nextSession.settings);
    setDraftRuntime(nextSession.runtime);
    setComposerMode(nextSession.mode);
    setAttachments([]);
    setSettingsNotice(null);
    setAccessError(null);
    setSelectedQueueId(null);
    setDrawerOpen(false);
    setSessionToolsOpen(false);
    setSessionSearchOpen(false);
    setHighlightedTimelineId(null);
    updateSessionDeepLink(nextSession.sessionId);
    setSeenSessions((current) => markSessionSeen(window.localStorage, current, nextSession.sessionId, nextSession.updatedAt));
  }

  async function newSession() {
    if (workspaceBusy) return;
    const nextSourceRoot = session?.workspace.sourceRoot ?? worktree;
    setDrawerOpen(false);
    const nextRuntime = session?.runtime ?? draftRuntime;
    setSession(null);
    setWorktree(nextSourceRoot);
    setWorkspaceStrategy(bootstrap?.worktreesEnabled ? "auto" : "direct");
    setEvents([]);
    setAttachments([]);
    setConnection("starting");
    setComposerMode("ask");
    setDraftRuntime(nextRuntime);
    setDraftSettings(session?.settings ?? settings ?? bootstrap?.settingsOptions.defaults ?? null);
    setSelectedQueueId(null);
    setSessionToolsOpen(false);
    setSessionSearchOpen(false);
    setHighlightedTimelineId(null);
    setSettingsNotice("New session ready. Existing sessions keep running in the background.");
    updateSessionDeepLink();
  }

  async function stopSessionRunner(target: SessionSnapshot): Promise<void> {
    const stopped = await client.stopSession(target.sessionId);
    setSessions((current) => sortSessions([
      stopped,
      ...current.filter((item) => item.sessionId !== stopped.sessionId),
    ]));
    if (session?.sessionId === stopped.sessionId) {
      setSession(stopped);
      setEvents(stopped.events);
    }
  }

  async function stopAllSessionRunners(): Promise<void> {
    const targets = sessions.filter((item) => item.runnerActive);
    if (targets.length === 0 || stopAllBusy) return;
    setStopAllBusy(true);
    try {
      const results = await Promise.allSettled(targets.map((item) => client.stopSession(item.sessionId)));
      const stopped = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
      const failedCount = results.length - stopped.length;
      const byId = new Map(stopped.map((item) => [item.sessionId, item]));
      setSessions((current) => sortSessions(current.map((item) => byId.get(item.sessionId) ?? item)));
      if (session) {
        const selected = byId.get(session.sessionId);
        if (selected) {
          setSession(selected);
          setEvents(selected.events);
        }
      }
      if (stopped.length > 0) {
        setSettingsNotice(`${countLabel(stopped.length, "live session")} stopped. Conversation history and files were kept.`);
      }
      if (failedCount > 0) {
        setAccessError(`${countLabel(failedCount, "session")} could not be stopped. Live state will refresh automatically.`);
      }
    } finally {
      setStopAllBusy(false);
    }
  }

  function handleTimelineScroll() {
    const node = timelineRef.current;
    if (!node) return;
    autoFollowRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 120;
    if (autoFollowRef.current) setNewUpdateCount(0);
  }

  function jumpToLatest(): void {
    autoFollowRef.current = true;
    setNewUpdateCount(0);
    timelineRef.current?.scrollTo({ top: timelineRef.current.scrollHeight, behavior: "smooth" });
  }

  const railClass = drawerOpen ? "rail rail-open" : "rail";

  return (
    <main className="desk-shell">
      <header className="topbar">
        <button className="icon-button mobile-only" aria-label="Toggle navigation" onClick={() => setDrawerOpen((value) => !value)}>
          <Menu size={20} />
        </button>
        <div className="brand-mark">
          <Monitor size={20} />
        </div>
        <strong>NAS Copilot Desk</strong>
        <TopField label="Project" value={projectName} icon={<Folder size={16} />} />
        <TopField label={session?.workspace.strategy === "worktree" ? "Isolated worktree" : "Working directory"} value={worktree} icon={<GitBranch size={16} />} wide />
        <TopField label="Model" value={modelLabel(bootstrap, settings?.model, runtime)} icon={<Bot size={16} />} />
        <TopField label="Agent" value={runtimeLabel(runtime, bootstrap?.agentRuntimes)} icon={<Bot size={16} />} />
        <div className={`connection-pill ${!online ? "error" : liveConnection}`}>
          <Radio size={15} />
          <span>{online ? `${runtimeTransportLabel(runtime)} ${connectionLabel(liveConnection)}` : "Device offline"}</span>
        </div>
        <button
          className="attention-button"
          aria-label={`Open Remote Inbox${attentionGroups.unreadCount ? `, ${attentionGroups.unreadCount} items need attention` : ""}`}
          title="Remote Inbox"
          onClick={openRemoteInbox}
        >
          <Bell size={18} />
          <span className="attention-label">Inbox</span>
          {attentionGroups.unreadCount > 0 ? <b>{Math.min(attentionGroups.unreadCount, 9)}</b> : null}
        </button>
        <button
          className={`copilot-cli-button${copilotRuntime?.updateAvailable ? " update-ready" : ""}`}
          aria-label={copilotRuntime?.updateAvailable ? `Update Copilot CLI to ${copilotRuntime.latestVersion}` : "Open Agent and CLI tools"}
          title={copilotRuntime?.updateAvailable ? `Copilot CLI ${copilotRuntime.latestVersion} is available` : "Agent runtimes, CLI, skills, and plugins"}
          onClick={openPluginManager}
        >
          <PackageCheck size={18} />
          <span>Agent tools</span>
          {copilotRuntime?.updateAvailable ? <small>Update</small> : null}
        </button>
        <button className="user-chip" aria-label="Sign out" onClick={() => void runAction(signOut)}>
          <User size={18} />
          <span>{auth?.user.githubLogin ?? "Sign in"}</span>
          <X size={14} />
        </button>
      </header>

      {drawerOpen ? <button className="rail-scrim" type="button" aria-label="Close navigation" onClick={() => setDrawerOpen(false)} /> : null}
      <aside className={railClass}>
        <section className="rail-section rail-projects">
          <div className="section-title with-action">
            <span className="project-capacity">Projects <small>{countLabel(bootstrap?.projects.length ?? 0, "folder")}</small></span>
            <button
              className="icon-button tiny"
              type="button"
              aria-label="Add project"
              title="Clone a repository or create a folder"
              disabled={!bootstrap || projectProvisionBusy}
              onClick={() => {
                setProjectProvisionError(undefined);
                setProjectProvisionOpen(true);
              }}
            >
              <FolderPlus size={15} />
            </button>
          </div>
          <div className="project-list">
            {bootstrap?.projects.length ? bootstrap.projects.map((project) => (
              <button
                key={project.path}
                className={selectedProject?.path === project.path ? "project-row active" : "project-row"}
                disabled={workspaceDisabled}
                title={project.path}
                onClick={() => void runAction(() => switchWorktree(project.path))}
              >
                <Folder size={16} />
                <span>{project.name}</span>
                {selectedProject?.path === project.path ? <span className="state-dot connected" /> : null}
              </button>
            )) : <p className="rail-empty">No project folders found.</p>}
          </div>
          <div className="rail-workspace">
            <div className="worktree-control">
              <span>Working directory</span>
              <button
                type="button"
                disabled={workspaceDisabled || !bootstrap}
                title={worktree}
                onClick={() => void openDirectoryPicker()}
              >
                <FolderOpen size={16} />
                <strong>{workspacePathLabel(worktree, selectedProject)}</strong>
                <ChevronRight size={15} />
              </button>
              <small>{session?.workspace.strategy === "worktree" ? `Source: ${session.workspace.sourceRoot}` : "Workspace folder"}</small>
            </div>
            {!session && bootstrap?.worktreesEnabled ? (
              <div className="workspace-strategy-control">
                <span>Session workspace</span>
                <div role="group" aria-label="Session workspace strategy">
                  <button type="button" className={workspaceStrategy === "auto" ? "active" : ""} aria-pressed={workspaceStrategy === "auto"} onClick={() => setWorkspaceStrategy("auto")}>Auto</button>
                  <button
                    type="button"
                    className={workspaceStrategy === "worktree" ? "active" : ""}
                    aria-pressed={workspaceStrategy === "worktree"}
                    disabled={workspaceInspection ? !workspaceInspection.isGit : false}
                    onClick={() => setWorkspaceStrategy("worktree")}
                  >Isolated</button>
                  <button type="button" className={workspaceStrategy === "direct" ? "active" : ""} aria-pressed={workspaceStrategy === "direct"} onClick={() => setWorkspaceStrategy("direct")}>Direct</button>
                </div>
                <small>{workspaceStrategyHint(workspaceStrategy, workspaceInspection)}</small>
              </div>
            ) : session ? (
              <div className={`workspace-mode-badge ${session.workspace.strategy}`}>
                <GitBranch size={14} />
                <span><strong>{session.workspace.strategy === "worktree" ? "Isolated branch" : "Direct workspace"}</strong><small>{session.workspace.branch ?? "Files change in place"}</small></span>
              </div>
            ) : null}
          </div>
        </section>
        <section className="rail-section sessions">
          <div className="section-title with-action">
            <span className="session-capacity">Sessions <small>{activeCount}/{maxConcurrentSessions} live · {sessions.length} saved</small></span>
            <button className="icon-button tiny" aria-label="New session" onClick={() => void runAction(newSession)}>
              <Plus size={14} />
            </button>
          </div>
          <label className="session-search">
            <Search size={14} />
            <input
              type="search"
              value={sessionQuery}
              onChange={(event) => setSessionQuery(event.target.value)}
              placeholder="Search sessions"
              aria-label="Search sessions"
            />
            {sessionQuery ? (
              <button type="button" aria-label="Clear session search" onClick={() => setSessionQuery("")}><X size={13} /></button>
            ) : null}
          </label>
          <div className="session-list">
            {visibleSessions.length ? sessionSections.map((section) => (
              <section className={`session-group ${section.tone}`} key={section.key}>
                <h3>{section.label}<span>{section.sessions.length}</span></h3>
                {section.sessions.map((item) => (
                  <SessionRow
                    key={item.sessionId}
                    title={sessionTitle(item, bootstrap)}
                    status={item.sessionId === session?.sessionId ? status : item.status}
                    runnerActive={item.runnerActive}
                    promptActive={item.promptActive}
                    pinned={item.pinned}
                    runtime={item.runtime}
                    selected={item.sessionId === session?.sessionId}
                    onClick={() => selectSession(item)}
                    onStop={() => void runAction(() => stopSessionRunner(item))}
                    onManage={() => openSessionManager(item)}
                  />
                ))}
              </section>
            )) : <p className="rail-empty">{sessions.length ? "No matching sessions." : "No saved sessions yet."}</p>}
          </div>
        </section>
        <div className="rail-footer">
          <div>Storage</div>
          <div className="meter"><span /></div>
          <small>Local loopback only</small>
        </div>
      </aside>

      <section className="timeline-pane">
        <div className="session-header">
          <div className="session-heading">
            <h1>{session ? sessionTitle(session, bootstrap) : "New session"}</h1>
            <span>Session {session?.sessionId.slice(0, 8) ?? "not started"}</span>
          </div>
          <div className="session-actions">
            {session ? (
              <span className="memory-pill" title={`${countLabel(session.memory.retainedTurns, "recent turn")} and ${countLabel(session.memory.recentFileCount, "file")} retained for recovery`}>
                <Brain size={14} /> {countLabel(session.memory.turnCount, "turn")}
              </span>
            ) : null}
            {session?.memory.nativeAutoCompact.enabled ? (
              <span className="auto-compact-pill" title={`${agentLabel(session.runtime)} starts native context compaction near ${session.memory.nativeAutoCompact.startsAtPercent}%`}>
                Auto compact ~{session.memory.nativeAutoCompact.startsAtPercent}%
              </span>
            ) : null}
            {session ? (
              <button
                type="button"
                className="icon-button session-tools-trigger"
                title="Session tools"
                aria-label="Open session tools"
                onClick={() => setSessionToolsOpen(true)}
              >
                <MoreHorizontal size={17} />
              </button>
            ) : null}
            <button
              type="button"
              className="preview-button"
              disabled={!session}
              title="Open private services and build artifacts"
              aria-label="Open Preview Hub"
              onClick={openRuntimeCenter}
            >
              <Globe2 size={15} />
              <span>Preview</span>
            </button>
            <button
              type="button"
              className="ship-button"
              disabled={!session}
              title="Commit, push, open a pull request, and merge with gates"
              aria-label="Open Review and Ship"
              onClick={openDelivery}
            >
              <GitPullRequest size={15} />
              <span>Ship</span>
            </button>
            <button
              type="button"
              className="review-button"
              title="Review real Git changes"
              aria-label="Review worktree changes"
              onClick={openChangeReview}
            >
              <FileDiff size={15} />
              <span>{workspaceReview?.files.length ?? "Changes"}</span>
            </button>
            <button
              type="button"
              className="compact-button"
              disabled={compactDisabled}
              title={`Run ${agentLabel(runtime)} native context compaction now`}
              aria-label={compactBusy ? "Compacting agent context" : "Compact agent context now"}
              onClick={() => void runAction(compactSession)}
            >
              <Minimize2 size={15} />
              <span>{compactBusy ? "Compacting" : "Compact now"}</span>
            </button>
            <StatusBadge status={status} />
          </div>
        </div>
        {bootstrap && settings ? (
          <div className="settings-shell">
            <button
              type="button"
              className="mobile-settings-summary"
              aria-label="Open agent session settings"
              onClick={() => setMobileSettingsOpen(true)}
            >
              <SlidersHorizontal size={15} />
              <span className="agent">{runtimeShortLabel(runtime)}</span>
              <strong>{modelLabel(bootstrap, settings.model, runtime)}</strong>
              <span className="effort">{settings.reasoningEffort}</span>
              <span className={settings.permissionMode === "yolo" ? "warning" : ""}>
                {settings.permissionMode === "yolo" ? "YOLO" : "Approval"}
              </span>
              <ChevronRight size={15} />
            </button>
            <SettingsBar
              options={bootstrap.settingsOptions}
              modelCatalog={bootstrap.modelCatalog}
              runtimes={bootstrap.agentRuntimes}
              runtime={runtime}
              settings={settings}
              disabled={settingsDisabled}
              hasSession={Boolean(session)}
              handoffBusy={handoffBusy}
              modelsBusy={modelsBusy}
              alwaysApproveGitPush={bootstrap.alwaysApproveGitPush}
              onRuntimeChange={(next) => void runAction(() => changeRuntime(next))}
              onChange={(next) => void runAction(() => updateSettings(next))}
              onRefreshModels={() => void runAction(refreshModels)}
            />
          </div>
        ) : null}
        <TurnStatusBar
          presentation={statusPresentation}
          elapsed={turnInProgress ? formatElapsed(statusEvent?.emittedAt ?? session?.updatedAt, clock) : undefined}
          online={online}
          connection={liveConnection}
          actionLabel={pendingApproval ? "Review" : undefined}
          onAction={pendingApproval ? jumpToApproval : undefined}
        />
        <div className="timeline" ref={timelineRef} onScroll={handleTimelineScroll}>
          {authError ? <AuthError message={authError} localDev={auth?.authMode === "local-dev"} /> : null}
          {accessError ? <AccessError message={accessError} /> : null}
          {settingsNotice ? <Notice message={settingsNotice} /> : null}
          {session?.resumeNote ? <Notice message={session.resumeNote} /> : null}
          {sessionNotice ? <Notice message={sessionNotice.message} tone={sessionNotice.tone} /> : null}
          {conversation.turns.length === 0 ? (
            <>
              <EmptyTimeline />
              {session && activeActivityLabel(status, agentLabel(runtime)) ? <LiveActivity label={activeActivityLabel(status, agentLabel(runtime))!} /> : null}
            </>
          ) : (
            <ConversationTimeline
              turns={conversation.turns}
              status={status}
              agentName={agentLabel(runtime)}
              highlightedId={highlightedTimelineId}
              onCopy={(text) => void runAction(() => copyMessage(text))}
              onQuote={quoteMessage}
            />
          )}
          {quickChoices.length > 0 ? (
            <QuickChoiceButtons
              choices={quickChoices}
              disabled={submissionBlocked}
              onSelect={(choice) => void runAction(() => sendQuickChoice(choice))}
            />
          ) : null}
          {pendingApproval ? (
            <ApprovalCard
              approval={pendingApproval}
              workspace={session?.workspace}
              alwaysApproveGitPush={bootstrap?.alwaysApproveGitPush}
              onSelect={(optionId) => void runAction(() => resolveApproval(optionId))}
            />
          ) : null}
        </div>
        {newUpdateCount > 0 ? (
          <button className="jump-latest" type="button" onClick={jumpToLatest}>
            <ArrowDown size={14} /> {countLabel(newUpdateCount, "new update")}
          </button>
        ) : null}
        <form
          className={composerDragActive ? "composer drag-active" : "composer"}
          onDragEnter={(event) => {
            event.preventDefault();
            if (event.dataTransfer.types.includes("Files")) setComposerDragActive(true);
          }}
          onDragOver={(event) => event.preventDefault()}
          onDragLeave={(event) => {
            if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
              setComposerDragActive(false);
            }
          }}
          onDrop={handleComposerDrop}
          onSubmit={(event) => {
            event.preventDefault();
            void runAction(sendPrompt);
          }}
        >
          {queuedPrompts.length > 0 ? (
            <PromptQueueBar
              prompts={queuedPrompts}
              selectedId={selectedQueueId}
              busyId={queueBusyId}
              turnInProgress={turnInProgress}
              onSelect={(queueId) => setSelectedQueueId((current) => current === queueId ? null : queueId)}
              onAction={(queueId, action) => void runAction(() => manageQueuedPrompt(queueId, action))}
              onEdit={(item) => void runAction(() => editQueuedPrompt(item))}
            />
          ) : null}
          {conflictingSession && workspaceBlocked ? (
            <div className="workspace-conflict" role="alert">
              <ShieldAlert size={15} />
              <span>This exact folder is already open in a live session.</span>
              <button type="button" onClick={() => selectSession(conflictingSession)}>Open session</button>
            </div>
          ) : capacityBlocked ? (
            <div className="workspace-conflict" role="status">
              <ShieldAlert size={15} />
              <span>All {maxConcurrentSessions} agent slots are in use. Stop one to start another.</span>
            </div>
          ) : null}
          <div className="composer-tabs" role="group" aria-label={`${agentLabel(runtime)} mode`}>
            <ComposerModeButton mode="ask" current={composerMode} label="Ask" icon={<MessageCircle size={14} />} onSelect={setComposerMode} />
            <ComposerModeButton mode="plan" current={composerMode} label="Plan" icon={<ListTodo size={14} />} onSelect={setComposerMode} />
            <ComposerModeButton mode="goal" current={composerMode} label="Goal" icon={<Target size={14} />} onSelect={setComposerMode} />
            {composerMode === "goal" ? (
              <span className="goal-mode-warning"><ShieldAlert size={13} /> Autopilot uses automatic permissions.</span>
            ) : null}
            <button
              type="button"
              className="quick-action-button"
              aria-label="Open quick actions"
              title="Quick actions (Ctrl or Command K)"
              onClick={() => setCommandPaletteOpen(true)}
            >
              <Command size={14} /><span>Actions</span>
            </button>
          </div>
          <input
            ref={uploadInputRef}
            className="file-input"
            type="file"
            multiple
            aria-hidden="true"
            tabIndex={-1}
            onChange={(event) => {
              const files = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              void runAction(() => uploadSelectedFiles(files));
            }}
          />
          {attachments.length > 0 || uploadBusy ? (
            <div className="attachment-strip" aria-live="polite">
              {attachments.map((file) => (
                <span className="attachment-chip" key={file.path} title={file.path}>
                  <Paperclip size={13} />
                  <span>{file.name}</span>
                  <button
                    type="button"
                    aria-label={`Remove ${file.name} from this message`}
                    title="Remove from this message; the uploaded workspace file is kept"
                    onClick={() => setAttachments((current) => current.filter((item) => item.path !== file.path))}
                  >
                    <X size={12} />
                  </button>
                </span>
              ))}
              {uploadBusy ? <span className="upload-progress"><RefreshCw size={13} /> Uploading</span> : null}
            </div>
          ) : null}
          <div className="composer-input">
            <textarea
              ref={promptInputRef}
              value={prompt}
              onChange={(event) => {
                if (dictating) abortDictation();
                setPrompt(event.target.value);
              }}
              onKeyDown={(event) => {
                const action = composerKeyAction({
                  key: event.key,
                  shiftKey: event.shiftKey,
                  repeat: event.repeat,
                  isComposing: event.nativeEvent.isComposing,
                  keyCode: event.keyCode,
                  sendDisabled,
                  mobile: window.matchMedia(MOBILE_COMPOSER_MEDIA_QUERY).matches,
                });
                if (action === "default") return;
                event.preventDefault();
                if (action === "submit") event.currentTarget.form?.requestSubmit();
              }}
              onPaste={handleComposerPaste}
              placeholder={attachments.length ? "Add a note or send the uploaded files..." : composerPlaceholder(composerMode, runtime)}
              rows={2}
            />
            <button
              className="icon-button attachment-button"
              type="button"
              disabled={uploadDisabled}
              onClick={() => uploadInputRef.current?.click()}
              aria-label="Upload files"
              title="Upload files to the current working directory"
            >
              <Paperclip size={16} />
            </button>
            {speechSupported ? (
              <button
                className={dictating ? "icon-button voice-button active" : "icon-button voice-button"}
                type="button"
                onClick={toggleDictation}
                aria-label={dictating ? "Stop voice input" : "Start voice input"}
                title={dictating ? "Stop voice input" : "Voice input"}
              >
                {dictating ? <MicOff size={16} /> : <Mic size={16} />}
              </button>
            ) : null}
            <button
              className="send-button"
              type="submit"
              disabled={sendDisabled}
              aria-label={turnInProgress ? "Add message to queue" : "Send"}
              title={turnInProgress ? "Add this message to the queue (Enter)" : "Send (Enter)"}
            >
              {turnInProgress ? <ListPlus size={16} /> : <Send size={16} />}
              <span>{turnInProgress ? "Queue" : "Send"}</span>
            </button>
            <button className="icon-button" type="button" disabled={!session} onClick={() => session && void runAction(() => client.cancel(session.sessionId))} aria-label="Cancel">
              <Square size={16} />
            </button>
          </div>
        </form>
      </section>

      <aside className="inspector">
        <nav className="tabs">
          {(["inbox", "plan", "changes", "diff", "output", "session"] as InspectorTab[]).map((tab) => (
            <button key={tab} className={activeTab === tab ? "active" : ""} onClick={() => setActiveTab(tab)}>
              {tab}
            </button>
          ))}
        </nav>
        {activeTab === "inbox" ? (
          <RemoteInboxPanel
            groups={attentionGroups}
            selectedSessionId={session?.sessionId}
            online={online}
            connection={liveConnection}
            notificationsEnabled={mobilePreferences.notifications}
            notificationPermission={notificationPermissionState}
            keepAwake={mobilePreferences.keepAwake}
            installAvailable={Boolean(installPrompt)}
            activeCount={activeCount}
            stopAllBusy={stopAllBusy}
            actionBusyKey={inboxActionBusy}
            alwaysApproveGitPush={bootstrap?.alwaysApproveGitPush}
            titleForSession={(item) => sessionTitle(item, bootstrap)}
            onSelect={selectActivitySession}
            onMarkAllRead={markAllAttentionRead}
            onToggleNotifications={() => void toggleNotifications()}
            onToggleKeepAwake={toggleKeepAwake}
            onInstall={() => void installDesk()}
            onOpenPlugins={openPluginManager}
            onStopAll={() => void runAction(stopAllSessionRunners)}
            onResolveApproval={(item, optionId) => void runAction(() => resolveAttentionApproval(item, optionId))}
            onSendChoice={(item, choice) => void runAction(() => sendAttentionChoice(item, choice))}
            onSendMessage={async (item, text, intent) => {
              let sent = false;
              await runAction(async () => { await sendRemoteInboxMessage(item, text, intent); sent = true; });
              return sent;
            }}
            onManageQueue={(item, queueId, action) => runAction(() => manageRemoteInboxQueue(item, queueId, action))}
          />
        ) : (
          <InspectorBody
            activeTab={activeTab}
            session={session}
            status={status}
            changedFiles={changedFiles}
            review={workspaceReview}
            reviewBusy={reviewBusy}
            reviewError={reviewError}
            onRefreshReview={() => void loadWorkspaceReview()}
            onOpenReview={openChangeReview}
            output={output}
            planEntries={planEntries}
            mode={bootstrap?.mode ?? "mock"}
            worktree={worktree}
            runtimes={bootstrap?.agentRuntimes}
            alwaysApproveGitPush={bootstrap?.alwaysApproveGitPush}
          />
        )}
      </aside>

      {mobileSettingsOpen && bootstrap && settings ? (
        <MobileSettingsSheet
          options={bootstrap.settingsOptions}
          modelCatalog={bootstrap.modelCatalog}
          runtimes={bootstrap.agentRuntimes}
          runtime={runtime}
          settings={settings}
          disabled={settingsDisabled}
          hasSession={Boolean(session)}
          handoffBusy={handoffBusy}
          modelsBusy={modelsBusy}
          alwaysApproveGitPush={bootstrap.alwaysApproveGitPush}
          onRuntimeChange={(next) => void runAction(() => changeRuntime(next))}
          onChange={(next) => void runAction(() => updateSettings(next))}
          onRefreshModels={() => void runAction(refreshModels)}
          onClose={() => setMobileSettingsOpen(false)}
        />
      ) : null}
      {session ? (
        <SessionToolsSheet
          open={sessionToolsOpen}
          summary={{
            title: sessionTitle(session, bootstrap),
            status: statusPresentation.label,
            statusTone: statusPresentation.tone,
            project: projectName,
            runtimeLabel: runtimeLabel(session.runtime, bootstrap?.agentRuntimes),
            model: modelLabel(bootstrap, session.settings.model, session.runtime),
            mode: session.mode,
            turns: session.memory.turnCount,
            queued: queuedPrompts.length,
            changedFiles: workspaceReview?.files.length ?? changedFiles.length,
          }}
          searchableCount={sessionSearchEntries.length}
          compactDisabled={compactDisabled}
          compactBusy={compactBusy}
          onClose={() => setSessionToolsOpen(false)}
          onSearch={openSessionSearch}
          onCopyLink={() => void runAction(copySessionLink)}
          onExport={() => void runAction(exportCurrentSession)}
          onReview={() => { setSessionToolsOpen(false); openChangeReview(); }}
          onCompact={() => { setSessionToolsOpen(false); void runAction(compactSession); }}
          onManage={() => { setSessionToolsOpen(false); openSessionManager(session); }}
        />
      ) : null}
      <SessionSearchDialog
        open={sessionSearchOpen}
        entries={sessionSearchEntries}
        onClose={() => setSessionSearchOpen(false)}
        onJump={jumpToTimelineTarget}
      />
      {managedSession ? (
        <SessionManagerDialog
          session={managedSession}
          fallbackTitle={sessionTitle(managedSession, bootstrap)}
          onClose={() => setManagedSessionId(null)}
          onSave={(name) => runAction(() => updateManagedSession({ name }))}
          onTogglePin={() => runAction(() => updateManagedSession({ pinned: !managedSession.pinned }))}
          onCleanupWorktree={(force) => cleanupManagedWorktree(force)}
          onDelete={() => runAction(deleteManagedSession)}
        />
      ) : null}
      {directoryPicker.open ? (
        <DirectoryPicker
          state={directoryPicker}
          disabled={workspaceBusy}
          onClose={() => setDirectoryPicker(closedDirectoryPicker)}
          onUp={() => void loadPickerDirectory(parentDirectory(directoryPicker.path, directoryPicker.root))}
          onOpen={(path) => void loadPickerDirectory(path)}
          onSelect={() => void runAction(applyPickerDirectory)}
        />
      ) : null}
      <ProjectProvisionDialog
        open={projectProvisionOpen}
        roots={bootstrap?.projectRoots ?? []}
        busy={projectProvisionBusy}
        error={projectProvisionError}
        onClose={() => setProjectProvisionOpen(false)}
        onSubmit={provisionProject}
      />
      {pluginsOpen ? (
        <AgentControlCenter
          session={session}
          inventory={pluginInventory}
          runtime={copilotRuntime}
          runtimes={bootstrap?.agentRuntimes}
          memory={projectMemory}
          checkpoints={checkpoints}
          busy={pluginBusy}
          error={pluginError}
          reauthRequired={pluginAuthExpired}
          onClose={() => setPluginsOpen(false)}
          onReauthenticate={() => window.location.assign("/auth/login")}
          onRefresh={() => void refreshAgentCenter()}
          onInstall={installPlugin}
          onCheckRuntime={checkCopilotRuntime}
          onUpdateRuntime={updateCopilotRuntime}
          onUpdate={async (name) => { await runPluginOperation(`update:${name ?? "all"}`, () => client.updatePlugin(name)); }}
          onUninstall={async (name) => { await runPluginOperation(`remove:${name}`, () => client.uninstallPlugin(name)); }}
          onAddMemory={addProjectMemory}
          onDeleteMemory={deleteProjectMemory}
          onCreateCheckpoint={createCheckpoint}
          onRestoreCheckpoint={restoreCheckpoint}
          onDeleteCheckpoint={deleteCheckpoint}
          onPrepareAction={applyQuickAction}
        />
      ) : null}
      <MobileCommandCenter
        open={commandCenterOpen}
        groups={attentionGroups}
        selectedSessionId={session?.sessionId}
        online={online}
        connection={liveConnection}
        notificationsEnabled={mobilePreferences.notifications}
        notificationPermission={notificationPermissionState}
        keepAwake={mobilePreferences.keepAwake}
        installAvailable={Boolean(installPrompt)}
        activeCount={activeCount}
        stopAllBusy={stopAllBusy}
        actionBusyKey={inboxActionBusy}
        alwaysApproveGitPush={bootstrap?.alwaysApproveGitPush}
        titleForSession={(item) => sessionTitle(item, bootstrap)}
        onClose={() => setCommandCenterOpen(false)}
        onSelect={selectActivitySession}
        onMarkAllRead={markAllAttentionRead}
        onToggleNotifications={() => void toggleNotifications()}
        onToggleKeepAwake={toggleKeepAwake}
        onInstall={() => void installDesk()}
        onOpenPlugins={() => { setCommandCenterOpen(false); openPluginManager(); }}
        onStopAll={() => void runAction(stopAllSessionRunners)}
        onResolveApproval={(item, optionId) => void runAction(() => resolveAttentionApproval(item, optionId))}
        onSendChoice={(item, choice) => void runAction(() => sendAttentionChoice(item, choice))}
        onSendMessage={async (item, text, intent) => {
          let sent = false;
          await runAction(async () => { await sendRemoteInboxMessage(item, text, intent); sent = true; });
          return sent;
        }}
        onManageQueue={(item, queueId, action) => runAction(() => manageRemoteInboxQueue(item, queueId, action))}
      />
      <CommandPalette
        open={commandPaletteOpen}
        query={commandQuery}
        onQueryChange={setCommandQuery}
        onClose={() => { setCommandPaletteOpen(false); setCommandQuery(""); }}
        onSelect={applyQuickAction}
      />
      <ChangeReviewDialog
        open={reviewOpen}
        review={workspaceReview}
        busy={reviewBusy}
        error={reviewError}
        selectedFile={selectedReviewFile}
        onSelectFile={setSelectedReviewFile}
        onRefresh={() => void loadWorkspaceReview()}
        onAskReview={prepareReviewPrompt}
        onPrepareFeedback={prepareReviewFeedback}
        onClose={() => setReviewOpen(false)}
      />
      <RuntimeCenterDialog
        open={runtimeOpen}
        snapshot={runtimeSnapshot}
        busy={runtimeBusy}
        error={runtimeError}
        onClose={() => setRuntimeOpen(false)}
        onRefresh={() => void loadRuntimeCenter()}
        onCreate={createRuntimePreview}
        onDelete={deleteRuntimePreview}
      />
      <DeliveryDialog
        open={deliveryOpen}
        status={deliveryStatus}
        busy={deliveryBusy}
        error={deliveryError}
        sessionActive={Boolean(session?.runnerActive || session?.promptActive)}
        defaultTitle={session?.name ?? `${projectName} updates`}
        onClose={() => setDeliveryOpen(false)}
        onRefresh={() => void loadDeliveryStatus()}
        onCommit={(message) => runDeliveryAction("commit", () => client.commitDelivery(session!.sessionId, message))}
        onPush={() => runDeliveryAction("push", () => client.pushDelivery(session!.sessionId))}
        onCreatePullRequest={(input) => runDeliveryAction("pull-request", () => client.createDeliveryPullRequest(session!.sessionId, input))}
        onMerge={(input) => runDeliveryAction("merge", () => client.mergeDelivery(session!.sessionId, input))}
      />
    </main>
  );
}

function ComposerModeButton({
  mode,
  current,
  label,
  icon,
  onSelect,
}: {
  mode: CopilotMode;
  current: CopilotMode;
  label: string;
  icon: React.ReactNode;
  onSelect: (mode: CopilotMode) => void;
}) {
  return (
    <button type="button" aria-pressed={current === mode} onClick={() => onSelect(mode)}>
      {icon}
      <span>{label}</span>
    </button>
  );
}

function composerPlaceholder(mode: CopilotMode, runtime: AgentRuntime): string {
  const agent = agentLabel(runtime);
  if (mode === "plan") return `Describe what you want ${agent} to plan...`;
  if (mode === "goal") return `Describe the goal ${agent} should complete...`;
  return `Ask ${agent} anything...`;
}

function TopField({ label, value, icon, wide }: { label: string; value: string; icon: React.ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? "top-field wide" : "top-field"}>
      <span>{label}</span>
      <strong>{icon}<span className="top-field-value" title={value}>{value}</span></strong>
    </div>
  );
}

function TurnStatusBar({
  presentation,
  elapsed,
  online,
  connection,
  actionLabel,
  onAction,
}: {
  presentation: ReturnType<typeof turnStatusPresentation>;
  elapsed?: string;
  online: boolean;
  connection: "starting" | "open" | "closed" | "error";
  actionLabel?: string;
  onAction?: () => void;
}) {
  const networkInterrupted = !online || connection === "closed" || connection === "error";
  const effective = networkInterrupted
    ? { tone: "attention" as const, label: online ? "Reconnecting" : "Device offline", detail: online ? "Live updates will resume automatically." : "Your draft is saved on this device." }
    : presentation;
  const icon = !online
    ? <WifiOff size={16} />
    : effective.tone === "ready"
    ? <Check size={16} />
    : effective.tone === "attention"
      ? <ShieldAlert size={16} />
      : effective.tone === "error"
        ? <X size={16} />
        : effective.tone === "active"
          ? <RefreshCw size={16} className="spin" />
          : <Circle size={12} />;
  return (
    <section className={`turn-status-bar ${effective.tone}`} role="status" aria-live="polite">
      {icon}
      <strong>{effective.label}</strong>
      <span>{effective.detail}</span>
      {!networkInterrupted && elapsed ? <time>{elapsed}</time> : null}
      {onAction && actionLabel ? (
        <button type="button" onClick={onAction}>{actionLabel}<ArrowDown size={13} /></button>
      ) : null}
    </section>
  );
}

function QuickChoiceButtons({
  choices,
  disabled,
  onSelect,
}: {
  choices: QuickChoice[];
  disabled: boolean;
  onSelect: (choice: QuickChoice) => void;
}) {
  return (
    <section className="quick-choices" aria-label="Copilot choices">
      <span>Choose a response</span>
      <div>
        {choices.map((choice, index) => (
          <button key={choice.id} type="button" disabled={disabled} onClick={() => onSelect(choice)}>
            <b>{index + 1}</b>
            <span>{choice.label}</span>
            <ChevronRight size={15} />
          </button>
        ))}
      </div>
    </section>
  );
}

function PromptQueueBar({
  prompts,
  selectedId,
  busyId,
  turnInProgress,
  onSelect,
  onAction,
  onEdit,
}: {
  prompts: QueuedPrompt[];
  selectedId: string | null;
  busyId: string | null;
  turnInProgress: boolean;
  onSelect: (queueId: string) => void;
  onAction: (queueId: string, action: PromptQueueAction) => void;
  onEdit: (prompt: QueuedPrompt) => void;
}) {
  return (
    <section className="prompt-queue" aria-label={`${prompts.length} queued messages`}>
      <header><ListTodo size={14} /><strong>{prompts.length} queued</strong><span>Tap a message to steer</span></header>
      <div className="prompt-queue-list">
        {prompts.map((item, index) => {
          const selected = item.queueId === selectedId;
          const busy = item.queueId === busyId;
          return (
            <div key={item.queueId} className={selected ? "queued-prompt selected" : "queued-prompt"}>
              <button type="button" className="queued-prompt-select" aria-expanded={selected} onClick={() => onSelect(item.queueId)}>
                <b>{index + 1}</b>
                <span>{item.text}</span>
                <small>{item.mode}</small>
                {selected ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </button>
              {selected ? (
                <div className="queued-prompt-actions">
                  <button type="button" disabled={busy} onClick={() => onAction(item.queueId, "steer")}>
                    <FastForward size={14} /> {turnInProgress ? "Steer now" : "Run now"}
                  </button>
                  <button type="button" disabled={busy || index === 0} onClick={() => onAction(item.queueId, "prioritize")}>
                    <ArrowUp size={14} /> Move next
                  </button>
                  <button type="button" disabled={busy} onClick={() => onEdit(item)}>
                    <Pencil size={14} /> Edit
                  </button>
                  <button type="button" className="remove" disabled={busy} onClick={() => onAction(item.queueId, "remove")}>
                    <Trash2 size={14} /> Remove
                  </button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
    </section>
  );
}

function DirectoryPicker({
  state,
  disabled,
  onClose,
  onUp,
  onOpen,
  onSelect,
}: {
  state: DirectoryPickerState;
  disabled: boolean;
  onClose: () => void;
  onUp: () => void;
  onOpen: (path: string) => void;
  onSelect: () => void;
}) {
  const atRoot = state.path === state.root;
  return (
    <div className="directory-picker-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="directory-picker" role="dialog" aria-modal="true" aria-labelledby="directory-picker-title">
        <header>
          <div>
            <h2 id="directory-picker-title">Choose working directory</h2>
            <p>The active agent will run inside this workspace folder.</p>
          </div>
          <button className="icon-button" type="button" aria-label="Close directory picker" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <div className="directory-location">
          <button className="icon-button" type="button" aria-label="Go to parent directory" disabled={atRoot || state.loading} onClick={onUp}>
            <ArrowUp size={17} />
          </button>
          <code title={state.path}>{state.path}</code>
        </div>
        <div className="directory-list" aria-live="polite">
          {state.loading ? <p>Loading folders...</p> : null}
          {!state.loading && state.error ? <p className="directory-error">{state.error}</p> : null}
          {!state.loading && !state.error && state.directories.length === 0 ? <p>No subfolders here.</p> : null}
          {!state.loading && !state.error ? state.directories.map((directory) => (
            <button key={directory.path} type="button" onClick={() => onOpen(directory.path)}>
              <Folder size={17} />
              <span>{directory.name}</span>
              {directory.git ? <small><GitBranch size={13} /> Git</small> : <ChevronRight size={15} />}
            </button>
          )) : null}
        </div>
        <footer>
          <button type="button" className="secondary-button" onClick={onClose}>Cancel</button>
          <button type="button" className="primary-button" disabled={disabled || state.loading || Boolean(state.error)} onClick={onSelect}>
            <Check size={16} /> Use this folder
          </button>
        </footer>
      </section>
    </div>
  );
}

function MobileSettingsSheet({
  options,
  modelCatalog,
  runtimes,
  runtime,
  settings,
  disabled,
  hasSession,
  handoffBusy,
  modelsBusy,
  alwaysApproveGitPush,
  onRuntimeChange,
  onChange,
  onRefreshModels,
  onClose,
}: {
  options: BootstrapPayload["settingsOptions"];
  modelCatalog: BootstrapPayload["modelCatalog"];
  runtimes: BootstrapPayload["agentRuntimes"];
  runtime: AgentRuntime;
  settings: SessionSettings;
  disabled: boolean;
  hasSession: boolean;
  handoffBusy: boolean;
  modelsBusy: boolean;
  alwaysApproveGitPush?: boolean;
  onRuntimeChange: (runtime: AgentRuntime) => void;
  onChange: (settings: SessionSettings) => void;
  onRefreshModels: () => void;
  onClose: () => void;
}) {
  return (
    <div className="mobile-sheet-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="mobile-settings-sheet" role="dialog" aria-modal="true" aria-labelledby="mobile-settings-title">
        <header>
          <div>
            <h2 id="mobile-settings-title"><SlidersHorizontal size={18} /> Session settings</h2>
            <p>{disabled
              ? "Available when this turn finishes."
              : hasSession
                ? "Model switches here; other changes start a new session."
                : "These settings will start the new session."}</p>
          </div>
          <button className="icon-button" type="button" aria-label="Close session settings" onClick={onClose}><X size={18} /></button>
        </header>
        <SettingsBar
          options={options}
          modelCatalog={modelCatalog}
          runtimes={runtimes}
          runtime={runtime}
          settings={settings}
          disabled={disabled}
          hasSession={hasSession}
          handoffBusy={handoffBusy}
          modelsBusy={modelsBusy}
          alwaysApproveGitPush={alwaysApproveGitPush}
          onRuntimeChange={onRuntimeChange}
          onChange={onChange}
          onRefreshModels={onRefreshModels}
        />
        <footer><button className="primary-button" type="button" onClick={onClose}>Done</button></footer>
      </section>
    </div>
  );
}

function SessionManagerDialog({
  session,
  fallbackTitle,
  onClose,
  onSave,
  onTogglePin,
  onCleanupWorktree,
  onDelete,
}: {
  session: SessionSnapshot;
  fallbackTitle: string;
  onClose: () => void;
  onSave: (name: string) => Promise<void>;
  onTogglePin: () => Promise<void>;
  onCleanupWorktree: (force: boolean) => Promise<"removed" | "dirty">;
  onDelete: () => Promise<void>;
}) {
  const [name, setName] = useState(session.name ?? "");
  const [busy, setBusy] = useState<"save" | "pin" | "cleanup" | "delete" | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);
  const [cleanupDirty, setCleanupDirty] = useState(false);
  const normalizedName = name.trim().replace(/\s+/g, " ");
  const unchanged = normalizedName === (session.name ?? "");

  async function run(operation: "save" | "pin" | "delete", action: () => Promise<void>, close = false) {
    if (busy) return;
    setBusy(operation);
    try {
      await action();
      if (close) onClose();
    } finally {
      setBusy(null);
    }
  }

  async function cleanupWorktree(force: boolean): Promise<void> {
    if (busy) return;
    setBusy("cleanup");
    try {
      const result = await onCleanupWorktree(force);
      setCleanupDirty(result === "dirty");
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="mobile-sheet-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <section className="session-manager" role="dialog" aria-modal="true" aria-labelledby="session-manager-title">
        <header>
          <div>
            <h2 id="session-manager-title">Manage session</h2>
            <p title={fallbackTitle}>{fallbackTitle}</p>
          </div>
          <button className="icon-button" type="button" aria-label="Close session manager" onClick={onClose}><X size={18} /></button>
        </header>
        <form onSubmit={(event) => { event.preventDefault(); void run("save", () => onSave(name), true); }}>
          <label htmlFor="session-name">Session name</label>
          <input
            id="session-name"
            value={name}
            maxLength={80}
            placeholder="Automatic name"
            onChange={(event) => setName(event.target.value)}
            autoFocus
          />
          <small>{name.length}/80 · Leave empty to restore the automatic name.</small>
          <button className="primary-button" type="submit" disabled={Boolean(busy) || unchanged}>
            {busy === "save" ? <RefreshCw size={15} className="spin" /> : <Check size={15} />} Save name
          </button>
        </form>
        <button className="session-pin-action" type="button" disabled={Boolean(busy)} onClick={() => void run("pin", onTogglePin)}>
          {busy === "pin" ? <RefreshCw size={16} className="spin" /> : <Pin size={16} />}
          <span><strong>{session.pinned ? "Unpin session" : "Pin session"}</strong><small>Pinned sessions stay at the top on every device.</small></span>
        </button>
        {session.workspace.strategy === "worktree" ? (
          <div className="session-worktree-action">
            <span>
              <strong>{session.workspace.removedAt ? "Isolated worktree removed" : "Isolated worktree"}</strong>
              <small>{session.workspace.removedAt ? `Branch ${session.workspace.branch ?? "preserved"} is still available.` : `${session.workspace.branch ?? "Session branch"} · branch is preserved when the folder is removed.`}</small>
            </span>
            {!session.workspace.removedAt && !cleanupDirty ? (
              <button type="button" disabled={Boolean(busy) || session.runnerActive} onClick={() => void cleanupWorktree(false)}>
                {busy === "cleanup" ? <RefreshCw size={15} className="spin" /> : <Trash2 size={15} />} Remove folder
              </button>
            ) : null}
            {!session.workspace.removedAt && cleanupDirty ? (
              <div className="session-worktree-force">
                <small>Uncommitted files remain in this worktree.</small>
                <div>
                  <button type="button" onClick={() => setCleanupDirty(false)}>Keep it</button>
                  <button className="confirm" type="button" disabled={Boolean(busy)} onClick={() => void cleanupWorktree(true)}>
                    {busy === "cleanup" ? <RefreshCw size={15} className="spin" /> : <Trash2 size={15} />} Discard and remove
                  </button>
                </div>
              </div>
            ) : null}
          </div>
        ) : null}
        <div className="session-danger-zone">
          <span><strong>Delete session history</strong><small>{session.runnerActive ? "Stop this live session before deleting it." : "The working directory and files are not deleted."}</small></span>
          {!deleteArmed ? (
            <button type="button" disabled={Boolean(busy) || session.runnerActive} onClick={() => setDeleteArmed(true)}><Trash2 size={15} /> Delete</button>
          ) : (
            <div>
              <button type="button" onClick={() => setDeleteArmed(false)}>Cancel</button>
              <button className="confirm" type="button" disabled={Boolean(busy)} onClick={() => void run("delete", onDelete)}>
                {busy === "delete" ? <RefreshCw size={15} className="spin" /> : <Trash2 size={15} />} Confirm
              </button>
            </div>
          )}
        </div>
      </section>
    </div>
  );
}

function SettingsBar({
  options,
  modelCatalog,
  runtimes,
  runtime,
  settings,
  disabled,
  hasSession,
  handoffBusy,
  modelsBusy,
  alwaysApproveGitPush,
  onRuntimeChange,
  onChange,
  onRefreshModels,
}: {
  options: BootstrapPayload["settingsOptions"];
  modelCatalog: BootstrapPayload["modelCatalog"];
  runtimes: BootstrapPayload["agentRuntimes"];
  runtime: AgentRuntime;
  settings: SessionSettings;
  disabled: boolean;
  hasSession: boolean;
  handoffBusy: boolean;
  modelsBusy: boolean;
  alwaysApproveGitPush?: boolean;
  onRuntimeChange: (runtime: AgentRuntime) => void;
  onChange: (settings: SessionSettings) => void;
  onRefreshModels: () => void;
}) {
  const modelSelectId = useId();
  const runtimeGroups = groupRuntimesByKind(runtimes);
  const selectedRuntime = runtimes.find((item) => item.id === runtime);
  const models = modelsForRuntime(runtime, runtimes, options.models, settings.model);
  const incompatible = !modelSupportsRuntime(settings.model, runtime);
  const runtimeStatusText = selectedRuntime
    ? selectedRuntime.detail
      ?? selectedRuntime.endpointLabel
      ?? (selectedRuntime.version ? `v${selectedRuntime.version.replace(/^v/, "")}` : selectedRuntime.description)
    : undefined;

  return (
    <section className="settings-bar" aria-label="Agent session settings">
      <label className="runtime-select">
        <span>
          <Terminal size={14} /> Agent
          {selectedRuntime ? <em className={`runtime-kind-pill kind-${selectedRuntime.kind}`}>{runtimeKindBadge(selectedRuntime.kind)}</em> : null}
        </span>
        <select
          value={runtime}
          aria-label="Agent runtime"
          disabled={disabled || handoffBusy}
          onChange={(event) => onRuntimeChange(event.target.value as AgentRuntime)}
        >
          {runtimeGroups.map((group) => (
            <optgroup key={group.kind} label={group.label}>
              {group.runtimes.map((item) => {
                const unavailable = !item.available || !item.authenticated;
                const handoffBlocked = hasSession && !modelSupportsRuntime(settings.model, item.id);
                return (
                  <option
                    key={item.id}
                    value={item.id}
                    disabled={unavailable || handoffBlocked}
                  >
                    {item.label}{unavailable
                      ? " (unavailable)"
                      : handoffBlocked ? " (choose compatible model first)" : ""}
                  </option>
                );
              })}
            </optgroup>
          ))}
        </select>
      </label>
      <div className="model-setting">
        <div className="model-setting-label">
          <label htmlFor={modelSelectId}><Bot size={14} /> Model</label>
          <button
            className="model-refresh-button"
            type="button"
            title="Refresh available models and runtime adapters"
            aria-label="Refresh models and runtime adapters"
            disabled={modelsBusy}
            onClick={onRefreshModels}
          >
            <RefreshCw size={13} className={modelsBusy ? "spin" : undefined} />
          </button>
        </div>
        <select
          id={modelSelectId}
          value={settings.model}
          aria-label={`${agentLabel(runtime)} model`}
          disabled={disabled}
          onChange={(event) => onChange({ ...settings, model: event.target.value as SessionSettings["model"] })}
        >
          {models.map((model) => {
            const supported = model.runtimes.includes(runtime) || modelSupportsRuntime(model.id, runtime);
            return (
              <option key={model.id} value={model.id} disabled={!supported}>
                {model.label}{supported ? "" : ` (incompatible with ${runtimeShortLabel(runtime)})`}
              </option>
            );
          })}
        </select>
      </div>
      <label>
        <span><Brain size={14} /> Reasoning</span>
        <select
          value={settings.reasoningEffort}
          aria-label="Reasoning effort"
          disabled={disabled}
          onChange={(event) => onChange({ ...settings, reasoningEffort: event.target.value as SessionSettings["reasoningEffort"] })}
        >
          {options.reasoningEfforts.map((effort) => (
            <option key={effort.id} value={effort.id}>{effort.label}</option>
          ))}
        </select>
      </label>
      <label className="toggle-row">
        <span><Settings2 size={14} /> Long context</span>
        <input
          type="checkbox"
          role="switch"
          checked={settings.longContext}
          aria-label="Long context"
          disabled={disabled}
          onChange={(event) => onChange({ ...settings, longContext: event.target.checked })}
        />
      </label>
      <fieldset className="permission-mode">
        <legend><ShieldAlert size={14} /> Permission</legend>
        <div>
          {options.permissionModes.map((mode) => (
            <button
              key={mode.id}
              type="button"
              disabled={disabled}
              aria-pressed={settings.permissionMode === mode.id}
              onClick={() => onChange({ ...settings, permissionMode: mode.id })}
            >
              {mode.label}
            </button>
          ))}
        </div>
      </fieldset>
      <small className={incompatible || modelCatalog.stale ? "settings-help warning" : "settings-help"}>
        {incompatible
          ? `${runtimeLabel(runtime, runtimes)} cannot use ${settings.model}. Choose a compatible model or switch adapters.`
          : disabled
            ? "Available after the current turn finishes."
            : runtimeStatusText
              ? `${runtimeStatusText}${selectedRuntime && !selectedRuntime.supportsTools ? " · Chat only (no shell tools)" : ""}`
              : `${models.length} compatible models ready.`}
      </small>
      {settings.permissionMode === "yolo" ? (
        <p className="yolo-warning">
          YOLO auto-approves routine commands and file edits inside the workspace.
          {alwaysApproveGitPush !== false ? " Git push remains gated by the pre-execution approval firewall." : ""}
        </p>
      ) : null}
    </section>
  );
}

function Notice({ message, tone = "info" }: { message: string; tone?: "info" | "warning" }) {
  return (
    <section className={`notice ${tone}`}>
      <Settings2 size={18} />
      <p>{message}</p>
    </section>
  );
}

function ConversationTimeline({
  turns,
  status,
  agentName,
  highlightedId,
  onCopy,
  onQuote,
}: {
  turns: ConversationTurn[];
  status: DeskSessionStatus;
  agentName: string;
  highlightedId: string | null;
  onCopy: (text: string) => void;
  onQuote: (text: string) => void;
}) {
  const activeLabel = activeActivityLabel(status, agentName);
  return (
    <div className="chat-transcript">
      {turns.map((turn, index) => {
        const isCurrentTurn = index === turns.length - 1;
        const turnActiveLabel = isCurrentTurn ? activeLabel : undefined;
        return (
          <section key={turn.id} className="conversation-turn">
            <ChatMessages messages={turn.messages} agentName={agentName} highlightedId={highlightedId} onCopy={onCopy} onQuote={onQuote} />
            {turn.activities.length > 0 || turnActiveLabel ? (
              <TurnActivityLog
                key={`${turn.id}-${turnActiveLabel ? "active" : "done"}`}
                activities={turn.activities}
                activeLabel={turnActiveLabel}
                highlightedId={highlightedId}
              />
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

function ChatMessages({
  messages,
  agentName,
  highlightedId,
  onCopy,
  onQuote,
}: {
  messages: ConversationMessage[];
  agentName: string;
  highlightedId: string | null;
  onCopy: (text: string) => void;
  onQuote: (text: string) => void;
}) {
  return (
    <>
      {messages.map((message) => (
        <article
          id={`timeline-${message.id}`}
          key={message.id}
          className={`chat-message ${message.role}${highlightedId === message.id ? " timeline-highlight" : ""}`}
        >
          <div className="chat-avatar">{message.role === "user" ? <User size={16} /> : <Bot size={16} />}</div>
          <div className="chat-bubble">
            <div className="chat-message-header">
              <div className="chat-role">{message.role === "user" ? "You" : agentName}</div>
              {message.role === "user" || !message.streaming ? (
                <div className="chat-message-actions">
                  {message.role === "assistant" ? (
                    <button type="button" aria-label="Quote response in composer" title="Quote in reply" onClick={() => onQuote(message.text)}>
                      <CornerUpLeft size={13} />
                    </button>
                  ) : null}
                  <button type="button" aria-label={`Copy ${message.role === "user" ? "message" : "response"}`} title="Copy" onClick={() => onCopy(message.text)}>
                    <Copy size={13} />
                  </button>
                </div>
              ) : null}
            </div>
            {renderMarkdown(message.text)}
            {message.role === "assistant" && message.streaming ? <span className="stream-cursor" aria-label="Streaming" /> : null}
          </div>
        </article>
      ))}
    </>
  );
}

function TurnActivityLog({
  activities,
  activeLabel,
  highlightedId,
}: {
  activities: ConversationActivity[];
  activeLabel?: string;
  highlightedId: string | null;
}) {
  const [open, setOpen] = useState(Boolean(activeLabel));
  if (activities.length === 0 && activeLabel) return <LiveActivity label={activeLabel} />;

  const visibleActivities = activities.slice(-12);
  const hiddenCount = activities.length - visibleActivities.length;
  const stepLabel = `${activities.length} step${activities.length === 1 ? "" : "s"}`;
  return (
    <details
      className={`turn-activity-log${activeLabel ? " active" : ""}`}
      open={open}
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        handleActivityToggle(event);
      }}
    >
      <summary>
        <ChevronRight size={14} className="chevron closed" />
        <ChevronDown size={14} className="chevron open" />
        {activeLabel ? <Brain size={15} /> : <Terminal size={15} />}
        <span>{activeLabel ?? "Work log"}</span>
        <small>{stepLabel}</small>
      </summary>
      <div className="turn-activity-list">
        {hiddenCount > 0 ? <p className="activity-omitted">{hiddenCount} earlier steps hidden</p> : null}
        {visibleActivities.map((activity) => (
          <ActivityEntry key={activity.id} activity={activity} highlighted={highlightedId === activity.id} />
        ))}
      </div>
    </details>
  );
}

function LiveActivity({ label }: { label: string }) {
  return (
    <div className="live-activity" role="status">
      <Brain size={15} />
      <span>{label}</span>
    </div>
  );
}

function ActivityEntry({ activity, highlighted }: { activity: ConversationActivity; highlighted: boolean }) {
  return (
    <div id={`timeline-${activity.id}`} className={`turn-activity-entry ${activity.type}${highlighted ? " timeline-highlight" : ""}`}>
      {activityIcon(activity.type)}
      <div>
        <span>{activity.title}</span>
        {activity.detail ? <code>{activity.detail}</code> : null}
      </div>
      {activity.status ? <small>{activity.status.replaceAll("_", " ")}</small> : null}
    </div>
  );
}

function handleActivityToggle(event: React.SyntheticEvent<HTMLDetailsElement>) {
  const target = event.currentTarget;
  if (!target.open) return;
  requestAnimationFrame(() => {
    const scroller = target.closest(".timeline");
    if (scroller instanceof HTMLElement) {
      scroller.scrollTo({ top: scroller.scrollHeight, behavior: "smooth" });
    }
  });
}

function activityIcon(type: ConversationActivity["type"]): React.ReactNode {
  if (type === "approval") return <ShieldAlert size={15} />;
  if (type === "files") return <FileCode2 size={15} />;
  if (type === "plan") return <LayoutList size={15} />;
  if (type === "memory") return <Brain size={15} />;
  if (type === "handoff") return <ArrowLeftRight size={15} />;
  if (type === "tool") return <Terminal size={15} />;
  return <Circle size={12} />;
}

function renderMarkdown(text: string): React.ReactNode {
  const lines = text.split(/\n/);
  return (
    <div className="markdown-lite">
      {lines.map((line, index) => {
        if (line.trim().startsWith("- ")) {
          return <p key={index} className="bullet">• {renderInlineMarkdown(line.trim().slice(2))}</p>;
        }
        return line ? <p key={index}>{renderInlineMarkdown(line)}</p> : <br key={index} />;
      })}
    </div>
  );
}

function renderInlineMarkdown(text: string): React.ReactNode[] {
  const parts = text.split(/(`[^`]+`|\*\*[^*]+\*\*)/g).filter(Boolean);
  return parts.map((part, index) => {
    if (part.startsWith("`") && part.endsWith("`")) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith("**") && part.endsWith("**")) return <strong key={index}>{part.slice(2, -2)}</strong>;
    return <span key={index}>{part}</span>;
  });
}

function AuthError({ message, localDev }: { message: string; localDev: boolean }) {
  return (
    <section className="auth-error">
      <ShieldAlert size={20} />
      <div>
        <strong>Authentication required</strong>
        <p>{message}</p>
        {localDev ? null : <a href="/auth/login">Sign in with GitHub</a>}
      </div>
    </section>
  );
}

function AccessError({ message }: { message: string }) {
  return (
    <section className="auth-error access-denied">
      <ShieldAlert size={20} />
      <div>
        <strong>Access denied</strong>
        <p>{message}</p>
      </div>
    </section>
  );
}

function groupSessionRows(
  sessions: SessionSnapshot[],
  attention: ReturnType<typeof groupAttentionSessions>,
): Array<{ key: string; label: string; tone: "attention" | "active" | "ready" | "saved"; sessions: SessionSnapshot[] }> {
  const needsIds = new Set(attention.needsYou.map((item) => item.sessionId));
  const workingIds = new Set(attention.working.map((item) => item.sessionId));
  const needs = sessions.filter((item) => needsIds.has(item.sessionId));
  const working = sessions.filter((item) => workingIds.has(item.sessionId));
  const ready = sessions.filter((item) => (
    !needsIds.has(item.sessionId)
    && !workingIds.has(item.sessionId)
    && (item.status === "completed" || item.status === "connected")
  ));
  const assigned = new Set([...needs, ...working, ...ready].map((item) => item.sessionId));
  const saved = sessions.filter((item) => !assigned.has(item.sessionId));
  return [
    { key: "needs", label: "Needs you", tone: "attention" as const, sessions: needs },
    { key: "working", label: "Working", tone: "active" as const, sessions: working },
    { key: "ready", label: "Ready", tone: "ready" as const, sessions: ready },
    { key: "saved", label: "Saved", tone: "saved" as const, sessions: saved },
  ].filter((group) => group.sessions.length > 0);
}

function SessionRow({
  title,
  status,
  runnerActive,
  promptActive,
  pinned,
  runtime,
  selected,
  onClick,
  onStop,
  onManage,
}: {
  title: string;
  status: DeskSessionStatus;
  runnerActive: boolean;
  promptActive: boolean;
  pinned: boolean;
  runtime: AgentRuntime;
  selected?: boolean;
  onClick: () => void;
  onStop: () => void;
  onManage: () => void;
}) {
  return (
    <div className={selected ? "session-row selected" : "session-row"}>
      <button className="session-select" onClick={onClick}>
        <StatusIcon status={status} promptActive={promptActive} />
        <span>{pinned ? <Pin size={11} aria-label="Pinned" /> : null}<span>{title}</span></span>
        <small>{runtimeShortLabel(runtime)} · {sessionStateLabel(status, runnerActive, promptActive)}</small>
      </button>
      {runnerActive ? (
        <button className="session-stop" type="button" aria-label={`Stop ${title}`} title={`Stop this ${agentLabel(runtime)} session`} onClick={onStop}>
          <Square size={13} />
        </button>
      ) : null}
      <button className="session-manage" type="button" aria-label={`Manage ${title}`} title="Rename, pin, or delete" onClick={onManage}>
        <MoreHorizontal size={15} />
      </button>
    </div>
  );
}

function StatusBadge({ status }: { status: DeskSessionStatus }) {
  return <span className={`status-badge ${status}`}>{status.replaceAll("_", " ")}</span>;
}

function StatusIcon({ status, promptActive = false }: { status: DeskSessionStatus; promptActive?: boolean }) {
  if (status === "streaming" || status === "starting" || promptActive) return <RefreshCw size={15} className="green spin" />;
  if (status === "completed" || status === "connected") return <Check size={15} className="green" />;
  if (status === "waiting_for_approval") return <Clock3 size={15} className="amber" />;
  if (status === "failed") return <X size={15} className="red" />;
  return <Circle size={12} />;
}

function sessionStateLabel(status: DeskSessionStatus, runnerActive: boolean, promptActive: boolean): string {
  if (status === "waiting_for_approval") return "Needs your choice";
  if (promptActive && (status === "starting" || status === "connected")) return "Starting";
  if (promptActive || status === "streaming") return "Working";
  if (runnerActive && status === "completed") return "Completed · Ready";
  if (runnerActive && status === "connected") return "Ready";
  return status.replaceAll("_", " ");
}

function EmptyTimeline() {
  return (
    <div className="empty-timeline">
      <Bot size={28} />
      <h2>Start a conversation</h2>
    </div>
  );
}

function ApprovalCard({
  approval,
  workspace,
  alwaysApproveGitPush,
  onSelect,
}: {
  approval: NonNullable<SessionSnapshot["pendingApproval"]>;
  workspace?: SessionWorkspace;
  alwaysApproveGitPush?: boolean;
  onSelect: (optionId: string) => void;
}) {
  const options = approval.options ?? [];
  const risk = resolveApprovalRisk(approval);
  const cwd = approval.cwd ?? workspace?.workingRoot;
  const isIsolatedWorktree = Boolean(
    workspace?.strategy === "worktree" || (cwd && cwd.includes(".desk-worktrees")),
  );
  return (
    <section
      id="pending-approval"
      className={`approval-card risk-${risk.level}${risk.isGitPush ? " is-git-push" : ""}`}
      tabIndex={-1}
      aria-label="Pre-execution Approval Firewall"
    >
      <div className="approval-firewall-bar">
        <span className="firewall-badge"><ShieldAlert size={14} /> Approval Firewall</span>
        <span className={`risk-pill risk-${risk.level}${risk.isGitPush ? " git-push" : ""}`}>
          {risk.label}
        </span>
      </div>
      <strong className="approval-heading">{approval.title}</strong>
      {approval.command ? <code className="approval-command">{approval.command}</code> : null}
      {cwd ? (
        <div className="approval-meta">
          <span className="worktree-path-badge" title={cwd}>
            <GitBranch size={12} />
            <span>{isIsolatedWorktree ? "Worktree" : "Dir"}: {compactWorktreePath(cwd)}</span>
          </span>
        </div>
      ) : null}
      <p className="approval-summary">{risk.summary}</p>
      <div className="firewall-guard-strip">
        <ShieldCheck size={13} />
        <span>
          Pre-execution firewall · {isIsolatedWorktree ? "Worktree isolated" : "Workspace scoped"}
          {alwaysApproveGitPush !== false ? " · git push always gated" : ""}
        </span>
      </div>
      <div className="approval-options" role="list" aria-label="Permission choices">
        {options.map((option) => {
          const reject = option.kind === "reject" || option.kind.startsWith("reject_");
          return (
            <button key={option.optionId} type="button" className={reject ? "reject" : "allow"} onClick={() => onSelect(option.optionId)}>
              {reject ? <X size={16} /> : <Check size={16} />}
              <span><strong>{option.name}</strong><small>{option.kind.replaceAll("_", " ")}</small></span>
              <ChevronRight size={15} />
            </button>
          );
        })}
        <button type="button" className="cancel-request" onClick={() => onSelect("__cancel__")}>
          <Square size={14} />
          <span><strong>Cancel request</strong><small>Stop this pending action</small></span>
          <ChevronRight size={15} />
        </button>
      </div>
    </section>
  );
}

function InspectorBody({
  activeTab,
  session,
  status,
  changedFiles,
  review,
  reviewBusy,
  reviewError,
  onRefreshReview,
  onOpenReview,
  output,
  planEntries,
  mode,
  worktree,
  runtimes,
  alwaysApproveGitPush,
}: {
  activeTab: InspectorDetailTab;
  session: SessionSnapshot | null;
  status: DeskSessionStatus;
  changedFiles: Array<{ path: string; status: string }>;
  review: WorkspaceReview | null;
  reviewBusy: boolean;
  reviewError: string | null;
  onRefreshReview: () => void;
  onOpenReview: () => void;
  output: string[];
  planEntries: Array<{ title: string; status?: string }>;
  mode: string;
  worktree: string;
  runtimes?: AgentRuntimeAvailability[];
  alwaysApproveGitPush?: boolean;
}) {
  if (activeTab === "plan") {
    return <PanelList empty="No plan updates yet." items={planEntries.map((entry) => `${entry.status ?? "open"} · ${entry.title}`)} />;
  }
  if (activeTab === "changes") {
    const files = review?.files ?? changedFiles;
    return (
      <div className="inspector-review">
        <div className="inspector-review-actions">
          <button type="button" onClick={onRefreshReview} disabled={reviewBusy}><RefreshCw size={14} className={reviewBusy ? "spin" : undefined} /> Refresh</button>
          <button type="button" onClick={onOpenReview}><FileDiff size={14} /> Open diff</button>
        </div>
        {reviewError ? <p className="inspector-review-error">{reviewError}</p> : null}
        <PanelList empty={review?.clean ? "Git worktree is clean." : "Changed files will appear here."} items={files.map((file) => `${file.status.toUpperCase()}  ${file.path}`)} />
      </div>
    );
  }
  if (activeTab === "diff") {
    return (
      <div className="inspector-review">
        <div className="inspector-review-actions">
          <button type="button" onClick={onRefreshReview} disabled={reviewBusy}><RefreshCw size={14} className={reviewBusy ? "spin" : undefined} /> Refresh</button>
          <button type="button" onClick={onOpenReview}><FileDiff size={14} /> Full review</button>
        </div>
        <pre className="diff-view">{review?.diff || "No textual diff available."}</pre>
      </div>
    );
  }
  if (activeTab === "output") {
    return <pre className="output-view">{output.length ? output.join("\n") : "Command and agent output will stream here."}</pre>;
  }
  const activeRuntime = session?.runtime ?? "copilot";
  return (
    <dl className="session-details">
      <dt>Session ID</dt><dd>{session?.sessionId ?? "not started"}</dd>
      <dt>Status</dt><dd>{status.replaceAll("_", " ")}</dd>
      <dt>Mode</dt><dd>{mode}</dd>
      <dt>Agent</dt><dd>{runtimeLabel(activeRuntime, runtimes)}</dd>
      <dt>Transport</dt><dd>{runtimeTransportDetail(activeRuntime)}</dd>
      <dt>Firewall</dt><dd>{alwaysApproveGitPush !== false ? "Pre-execution · git push always gated" : "Pre-execution"}</dd>
      <dt>Worktree</dt><dd>{session?.projectRoot ?? worktree}</dd>
      <dt>Memory</dt><dd>{session ? `${countLabel(session.memory.turnCount, "turn")} total · ${countLabel(session.memory.retainedTurns, "retained turn")} · ${countLabel(session.memory.recentFileCount, "file")}` : "not started"}</dd>
      <dt>Auto compact</dt><dd>{session?.memory.nativeAutoCompact.enabled ? `${agentLabel(session.runtime)} native at ~${session.memory.nativeAutoCompact.startsAtPercent}% context` : "not started"}</dd>
      <dt>Manual compacts</dt><dd>{session?.memory.compactionCount ?? 0}</dd>
      <dt>Last compact</dt><dd>{formatTimestamp(session?.memory.lastCompactedAt)}</dd>
    </dl>
  );
}

function PanelList({ items, empty }: { items: string[]; empty: string }) {
  return <div className="panel-list">{items.length ? items.map((item) => <div key={item}>{item}</div>) : <p>{empty}</p>}</div>;
}

function latestStatus(events: DeskEvent[]): DeskSessionStatus | undefined {
  const event = latestStatusEvent(events);
  return (event?.payload as { status?: DeskSessionStatus } | undefined)?.status;
}

function latestStatusEvent(events: DeskEvent[]): DeskEvent | undefined {
  return [...events].reverse().find((item) => item.type === "session.status");
}

function latestPendingApproval(
  events: DeskEvent[],
  fallback?: SessionSnapshot["pendingApproval"],
): NonNullable<SessionSnapshot["pendingApproval"]> | undefined {
  const requested = [...events].reverse().find((item) => item.type === "approval.requested");
  if (requested) {
    const approval = requested.payload as NonNullable<SessionSnapshot["pendingApproval"]>;
    const resolved = [...events].reverse().find((item) => item.type === "approval.resolved" && (item.payload as { approvalId?: string }).approvalId === approval.approvalId);
    return resolved ? undefined : approval;
  }
  if (!fallback) return undefined;
  const resolved = events.some((item) => item.type === "approval.resolved" && (item.payload as { approvalId?: string }).approvalId === fallback.approvalId);
  return resolved ? undefined : fallback;
}

function latestChangedFiles(events: DeskEvent[]): Array<{ path: string; status: string }> {
  const event = [...events].reverse().find((item) => item.type === "files.changed");
  return ((event?.payload as { files?: Array<{ path: string; status: string }> } | undefined)?.files ?? []);
}

function latestPlan(events: DeskEvent[]): Array<{ title: string; status?: string }> {
  const event = [...events].reverse().find((item) => item.type === "plan.updated");
  return ((event?.payload as { entries?: Array<{ title: string; status?: string }> } | undefined)?.entries ?? []);
}

function outputLines(events: DeskEvent[]): string[] {
  return events.filter((event) => event.type === "tool.output_delta").map((event) => String((event.payload as { text?: string }).text ?? ""));
}

function connectionLabel(connection: "starting" | "open" | "closed" | "error"): string {
  if (connection === "open") return "connected";
  if (connection === "starting") return "starting";
  if (connection === "closed") return "reconnecting";
  return "error";
}

function updateSessionDeepLink(sessionId?: string): void {
  const url = new URL(window.location.href);
  if (sessionId) url.searchParams.set("session", sessionId);
  else url.searchParams.delete("session");
  window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}

function modelLabel(
  bootstrap: BootstrapPayload | null,
  model: string | undefined,
  activeRuntime?: AgentRuntime,
): string {
  return findModelLabel(model, bootstrap?.agentRuntimes, bootstrap?.settingsOptions.models, activeRuntime);
}

function agentLabel(runtime: AgentRuntime): string {
  return runtimeShortLabel(runtime);
}

function sessionTitle(session: SessionSnapshot | SessionActivitySnapshot, bootstrap: BootstrapPayload | null): string {
  if (session.name) return session.name;
  const project = findProjectForPath(bootstrap?.projects ?? [], session.projectRoot)?.name ?? baseName(session.projectRoot);
  const model = modelLabel(bootstrap, session.settings.model, session.runtime).replace(/^Claude /, "");
  const date = new Date(session.updatedAt).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  return `${project} · ${model} · ${date}`;
}

function upsertSession(current: SessionSnapshot[], sessionId: string, event: DeskEvent): SessionSnapshot[] {
  const next = current.map((item) => {
    if (item.sessionId !== sessionId) return item;
    const status = event.type === "session.status" ? (event.payload as { status?: DeskSessionStatus }).status ?? item.status : item.status;
    const memory = event.type === "memory.updated" ? event.payload as SessionSnapshot["memory"] : item.memory;
    return {
      ...item,
      status,
      memory,
      updatedAt: event.emittedAt,
      events: item.events.some((existing) => existing.seq === event.seq) ? item.events : [...item.events, event],
    };
  });
  return sortSessions(next);
}

function mergeSessionActivity(current: SessionSnapshot[], activity: SessionActivitySnapshot[]): SessionSnapshot[] {
  const existing = new Map(current.map((session) => [session.sessionId, session]));
  return activity.map((next) => {
    const previous = existing.get(next.sessionId);
    return previous
      ? { ...previous, ...next, events: previous.events }
      : { ...next, events: [] };
  });
}

function mergeSessionSnapshot(current: SessionSnapshot, next: SessionSnapshot): SessionSnapshot {
  const events = current.events.length >= next.events.length ? current.events : next.events;
  return { ...current, ...next, events };
}

function sortSessions(items: SessionSnapshot[]): SessionSnapshot[] {
  return [...items].sort((left, right) => {
    if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
    return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  });
}

function settingsMatch(left: SessionSettings | null | undefined, right: SessionSettings): boolean {
  if (!left) return false;
  return left.model === right.model
    && left.reasoningEffort === right.reasoningEffort
    && left.longContext === right.longContext
    && left.permissionMode === right.permissionMode;
}

function isModelOnlyChange(current: SessionSettings, next: SessionSettings): boolean {
  return current.model !== next.model
    && current.reasoningEffort === next.reasoningEffort
    && current.longContext === next.longContext
    && current.permissionMode === next.permissionMode;
}

function isTurnInProgress(status: DeskSessionStatus): boolean {
  return status === "streaming" || status === "waiting_for_approval";
}

function findProjectForPath(projects: WorkspaceDirectory[], candidate: string): WorkspaceDirectory | undefined {
  return [...projects]
    .sort((left, right) => right.path.length - left.path.length)
    .find((project) => pathWithin(candidate, project.path));
}

function findAllowedRoot(candidate: string, roots: string[]): string | undefined {
  return [...roots]
    .sort((left, right) => right.length - left.length)
    .find((root) => pathWithin(candidate, root));
}

function pathWithin(candidate: string, root: string): boolean {
  const normalizedCandidate = candidate.replace(/\/+$/, "") || "/";
  const normalizedRoot = root.replace(/\/+$/, "") || "/";
  const rootPrefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(rootPrefix);
}

function pathsMatch(left: string, right: string): boolean {
  return normalizePath(left) === normalizePath(right);
}

function normalizePath(candidate: string): string {
  return candidate.replace(/\/+$/, "") || "/";
}

function parentDirectory(candidate: string, root: string): string {
  if (candidate === root) return root;
  const parent = candidate.slice(0, candidate.lastIndexOf("/")) || "/";
  return pathWithin(parent, root) ? parent : root;
}

function baseName(candidate: string): string {
  return candidate.split("/").filter(Boolean).at(-1) ?? candidate;
}

function workspacePathLabel(worktree: string, project: WorkspaceDirectory | undefined): string {
  if (!project || worktree === project.path) return baseName(worktree);
  return `./${worktree.slice(project.path.length + 1)}`;
}

function workspaceStrategyHint(
  strategy: WorkspaceStrategy,
  inspection: ProjectWorkspaceInspection | null,
): string {
  if (strategy === "direct") return "Edits the selected workspace folder in place.";
  if (strategy === "worktree") {
    if (inspection && !inspection.isGit) return "This folder is not a Git repository.";
    return inspection?.dirty
      ? "Starts an isolated branch from committed HEAD; current source changes stay outside it."
      : "Creates a private branch and folder for this session.";
  }
  if (!inspection) return "Inspects the folder and isolates clean Git projects automatically.";
  if (!inspection.isGit) return "Non-Git folder detected; Auto will work directly.";
  if (inspection.dirty) return "Source has changes; Auto will work directly unless Isolated is selected.";
  return `Clean Git project detected; Auto will create an isolated branch from ${inspection.branch ?? "HEAD"}.`;
}

function formatTimestamp(value: string | undefined): string {
  return value ? new Date(value).toLocaleString() : "not yet";
}

function formatElapsed(value: string | undefined, now: number): string | undefined {
  if (!value) return undefined;
  const elapsedSeconds = Math.max(0, Math.floor((now - Date.parse(value)) / 1_000));
  if (!Number.isFinite(elapsedSeconds)) return undefined;
  const hours = Math.floor(elapsedSeconds / 3_600);
  const minutes = Math.floor((elapsedSeconds % 3_600) / 60);
  const seconds = elapsedSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function promptWithAttachments(prompt: string, attachments: UploadedWorkspaceFile[]): string {
  if (attachments.length === 0) return prompt;
  const paths = attachments.map((file) => `- \`./${file.relativePath.replace(/[\r\n]/g, "")}\``);
  return [
    prompt || "Review the attached files.",
    "",
    "Attached files in the current worktree:",
    ...paths,
  ].join("\n");
}

function quoteForPrompt(text: string): string {
  const bounded = text.trim().slice(0, 4_000);
  const suffix = text.trim().length > bounded.length ? "\n> …" : "";
  return `${bounded.split(/\n/).map((line) => `> ${line}`).join("\n")}${suffix}`;
}

function countLabel(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}

function downloadTextFile(filename: string, content: string): void {
  const url = URL.createObjectURL(new Blob([content], { type: "text/markdown;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 0);
}
