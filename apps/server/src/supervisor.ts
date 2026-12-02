import { randomUUID } from "node:crypto";
import {
  AGENT_RUNTIME_OPTIONS,
  ClientSafeError,
  assertAllowedProjectRoot,
  classifyApprovalRisk,
  createEventSequencer,
  modelSupportsRuntime,
  redactForClient,
  settingsForRuntime,
  validateAgentRuntime,
  validateCopilotMode,
  validateSessionSettings,
  type AgentRuntime,
  type ApprovalRiskCategory,
  type ApprovalRiskLevel,
  type ApprovalStatus,
  type CopilotMode,
  type DeskEvent,
  type DeskSessionStatus,
  type ProjectMemoryEntry,
  type PromptQueueAction,
  type QueuedPrompt,
  type SessionWorkspace,
  type SessionSettings,
} from "@nas-copilot-desk/core";
import type { AcpRunner, NormalizedPermissionRequest, RunningAcpSession } from "@nas-copilot-desk/acp-adapter";
import type { Logger } from "./logger.js";
import {
  captureLatestMemoryTurn,
  createSessionMemory,
  markMemoryCompacted,
  markMemoryFallbackUsed,
  noteMemoryTurnStarted,
  sessionMemoryView,
  withSessionMemory,
  type SessionMemory,
  type SessionMemoryView,
} from "./session-memory.js";
import {
  MAX_PROJECT_MEMORY_ENTRIES,
  validateProjectMemoryText,
  withProjectMemory,
} from "./project-memory.js";
import {
  MAX_RESTORED_EVENTS_PER_SESSION,
  MemorySessionStore,
  type SessionStore,
  type StoredSession,
} from "./session-store.js";
import type { WorkspaceManager } from "./worktrees.js";

export interface SessionSnapshot {
  sessionId: string;
  name?: string;
  pinned: boolean;
  projectRoot: string;
  workspace: SessionWorkspace;
  status: DeskSessionStatus;
  events: DeskEvent[];
  settings: SessionSettings;
  mode: CopilotMode;
  runtime: AgentRuntime;
  runtimeSessionIds: Partial<Record<AgentRuntime, string>>;
  createdAt: string;
  updatedAt: string;
  acpSessionId?: string;
  restored?: boolean;
  resumeNote?: string;
  memory: SessionMemoryView;
  pendingApproval?: PendingApprovalView;
  promptQueue: QueuedPrompt[];
  runnerActive: boolean;
  promptActive: boolean;
  latestAgentMessage?: string;
}

export type SessionActivitySnapshot = Omit<SessionSnapshot, "events">;

export interface SessionActivityState {
  sessions: SessionActivitySnapshot[];
  activeCount: number;
  maxConcurrentSessions: number;
}

export interface PendingApprovalView {
  approvalId: string;
  title: string;
  command?: string;
  cwd?: string;
  risk?: string;
  riskLevel?: ApprovalRiskLevel;
  riskCategory?: ApprovalRiskCategory;
  riskLabel?: string;
  isGitPush?: boolean;
  options?: Array<{ optionId: string; name: string; kind: string }>;
}

interface PendingApproval extends PendingApprovalView {
  resolved: boolean;
  resolve: (response: { outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } }) => void;
}

interface ManagedSession {
  sessionId: string;
  name?: string;
  pinned: boolean;
  projectRoot: string;
  workspace: SessionWorkspace;
  status: DeskSessionStatus;
  events: DeskEvent[];
  settings: SessionSettings;
  mode: CopilotMode;
  runtime: AgentRuntime;
  runtimeSessionIds: Partial<Record<AgentRuntime, string>>;
  createdAt: string;
  updatedAt: string;
  sequencer: ReturnType<typeof createEventSequencer>;
  abortController: AbortController;
  runnerSession?: RunningAcpSession;
  runnerStartInFlight?: Promise<RunningAcpSession>;
  restored?: boolean;
  resumeNote?: string;
  memory: SessionMemory;
  memoryFallbackPending?: boolean;
  contextTransferPending?: boolean;
  projectMemoryInjected?: boolean;
  pendingApproval?: PendingApproval;
  promptQueue: QueuedPrompt[];
  steerQueuePending?: boolean;
  subscribers: Set<(event: DeskEvent) => void>;
  promptInFlight?: Promise<void>;
  runnerStopInFlight?: Promise<void>;
}

const MAX_RUNTIME_QUEUED_PROMPTS = 20;
const MAX_ACTIVITY_MESSAGE_LENGTH = 2_400;

export interface SessionSupervisorOptions {
  runner: AcpRunner;
  runners?: Partial<Record<AgentRuntime, AcpRunner>>;
  projectRoots: string[];
  promptTimeoutMs: number;
  cancelGraceMs?: number;
  maxConcurrentSessions?: number;
  alwaysApproveGitPush?: boolean;
  logger: Logger;
  store?: SessionStore;
  workspaceManager?: WorkspaceManager;
}

export class SessionSupervisor {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly activitySubscribers = new Set<(state: SessionActivityState) => void>();
  private readonly store: SessionStore;
  private readonly fallbackProjectMemory = new Map<string, ProjectMemoryEntry[]>();
  private persistTimer?: NodeJS.Timeout;

  constructor(private readonly options: SessionSupervisorOptions) {
    this.store = options.store ?? new MemorySessionStore();
    this.restoreStoredSessions();
  }

  get maxConcurrentSessions(): number {
    return this.options.maxConcurrentSessions ?? 3;
  }

  createSession(
    projectRoot: string,
    settingsInput?: unknown,
    modeInput?: unknown,
    workspaceStrategy?: unknown,
    runtimeInput?: unknown,
  ): SessionSnapshot {
    const sourceRoot = assertAllowedProjectRoot(projectRoot, this.options.projectRoots);
    const runtime = validateAgentRuntime(runtimeInput);
    const settings = settingsForRuntime(validateSessionSettings(settingsInput), runtime);
    const mode = validateCopilotMode(modeInput);
    const sessionId = randomUUID();
    const workspace = this.options.workspaceManager?.prepare(sourceRoot, sessionId, workspaceStrategy) ?? directWorkspace(sourceRoot);
    const now = new Date().toISOString();
    const session: ManagedSession = {
      sessionId,
      pinned: false,
      projectRoot: workspace.workingRoot,
      workspace,
      status: "starting",
      events: [],
      settings,
      mode,
      runtime,
      runtimeSessionIds: {},
      createdAt: now,
      updatedAt: now,
      sequencer: createEventSequencer(sessionId),
      abortController: new AbortController(),
      memory: createSessionMemory(),
      promptQueue: [],
      subscribers: new Set(),
    };
    this.sessions.set(sessionId, session);
    this.emit(session, "session.status", { status: "starting" });
    this.flushPersist();
    return this.snapshot(session);
  }

  listSessions(): SessionSnapshot[] {
    return [...this.sessions.values()]
      .sort(compareSessions)
      .map((session) => this.snapshot(session));
  }

  getActivityState(): SessionActivityState {
    const sessions = [...this.sessions.values()]
      .sort(compareSessions)
      .map((session) => this.activitySnapshot(session));
    return {
      sessions,
      activeCount: sessions.filter((session) => session.runnerActive).length,
      maxConcurrentSessions: this.maxConcurrentSessions,
    };
  }

  getSnapshot(sessionId: string): SessionSnapshot {
    return this.snapshot(this.getSession(sessionId));
  }

  listEventHistory(sessionId: string, beforeSeq?: number, limit = 250): { events: DeskEvent[]; hasMore: boolean } {
    const session = this.getSession(sessionId);
    if (this.store.listEvents) return this.store.listEvents(sessionId, beforeSeq, limit);
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const candidates = beforeSeq === undefined
      ? session.events
      : session.events.filter((event) => event.seq < beforeSeq);
    return {
      events: candidates.slice(-boundedLimit),
      hasMore: candidates.length > boundedLimit,
    };
  }

  listProjectMemory(sessionId: string): ProjectMemoryEntry[] {
    const session = this.getSession(sessionId);
    const projectRoot = memoryProjectRoot(session);
    return this.store.listProjectMemory?.(projectRoot)
      ?? structuredClone(this.fallbackProjectMemory.get(projectRoot) ?? []);
  }

  addProjectMemory(sessionId: string, input: unknown): ProjectMemoryEntry[] {
    const session = this.getSession(sessionId);
    const projectRoot = memoryProjectRoot(session);
    const now = new Date().toISOString();
    const entry: ProjectMemoryEntry = {
      memoryId: randomUUID(),
      projectRoot,
      text: validateProjectMemoryText(input),
      createdAt: now,
      updatedAt: now,
    };
    if (this.store.saveProjectMemory) {
      this.store.saveProjectMemory(entry);
    } else {
      const entries = [entry, ...(this.fallbackProjectMemory.get(projectRoot) ?? [])]
        .slice(0, MAX_PROJECT_MEMORY_ENTRIES);
      this.fallbackProjectMemory.set(projectRoot, entries);
    }
    this.invalidateProjectMemory(projectRoot);
    return this.listProjectMemory(sessionId);
  }

  deleteProjectMemory(sessionId: string, memoryId: string): ProjectMemoryEntry[] {
    const session = this.getSession(sessionId);
    const projectRoot = memoryProjectRoot(session);
    if (!/^[0-9a-f-]{36}$/i.test(memoryId)) {
      throw new ClientSafeError(400, "invalid_project_memory_id", "Project memory id is invalid.");
    }
    const deleted = this.store.deleteProjectMemory
      ? this.store.deleteProjectMemory(projectRoot, memoryId)
      : this.deleteFallbackProjectMemory(projectRoot, memoryId);
    if (!deleted) {
      throw new ClientSafeError(404, "project_memory_not_found", "Project memory was not found.");
    }
    this.invalidateProjectMemory(projectRoot);
    return this.listProjectMemory(sessionId);
  }

  subscribe(sessionId: string, callback: (event: DeskEvent) => void): () => void {
    const session = this.getSession(sessionId);
    session.subscribers.add(callback);
    for (const event of session.events) callback(event);
    return () => session.subscribers.delete(callback);
  }

  subscribeActivity(callback: (state: SessionActivityState) => void): () => void {
    this.activitySubscribers.add(callback);
    callback(this.getActivityState());
    return () => this.activitySubscribers.delete(callback);
  }

  prompt(sessionId: string, text: string, modeInput?: unknown): Promise<void> {
    const session = this.getSession(sessionId);
    const mode = modeInput === undefined ? session.mode : validateCopilotMode(modeInput);
    if (session.promptInFlight) {
      this.enqueuePrompt(session, text, mode);
      return Promise.resolve();
    }
    this.assertRunnerCanStart(session);
    return this.startPrompt(session, text, mode);
  }

  async managePromptQueue(sessionId: string, queueId: string, action: PromptQueueAction): Promise<SessionSnapshot> {
    const session = this.getSession(sessionId);
    const index = session.promptQueue.findIndex((item) => item.queueId === queueId);
    if (index < 0) {
      throw new ClientSafeError(404, "queued_prompt_not_found", "Queued message was not found.");
    }

    if (action === "remove") {
      session.promptQueue.splice(index, 1);
      this.emit(session, "queue.prompt_changed", { queueId, action: "removed" });
      this.flushPersist();
      return this.snapshot(session);
    }

    const [selected] = session.promptQueue.splice(index, 1);
    session.promptQueue.unshift(selected);
    if (action === "prioritize") {
      this.emit(session, "queue.prompt_changed", { queueId, action: "prioritized" });
      this.flushPersist();
      return this.snapshot(session);
    }

    this.emit(session, "queue.prompt_changed", { queueId, action: "steering" });
    this.flushPersist();
    if (!session.promptInFlight) {
      session.steerQueuePending = false;
      this.startNextQueuedPrompt(session);
      return this.snapshot(session);
    }

    session.steerQueuePending = true;
    this.cancelPendingApproval(session, "cancelled");
    await session.runnerSession?.cancel();
    return this.snapshot(session);
  }

  async cancel(sessionId: string): Promise<void> {
    const session = this.getSession(sessionId);
    await this.stopRunner(session, "cancelled");
    this.setStatus(session, "stopped", "cancelled");
    this.flushPersist();
  }

  async compact(sessionId: string, focusInput?: unknown): Promise<void> {
    const session = this.getSession(sessionId);
    if (session.promptInFlight) {
      throw new ClientSafeError(409, "prompt_in_flight", "A prompt is already running.");
    }
    this.assertRunnerCanStart(session);
    if (!session.runtimeSessionIds[session.runtime] && session.memory.turnCount === 0) {
      throw new ClientSafeError(409, "nothing_to_compact", "This session has no context to compact yet.");
    }
    const focus = validateCompactFocus(focusInput);
    session.promptInFlight = this.runCompact(session, focus).finally(() => {
      session.promptInFlight = undefined;
      this.notifyActivity();
    });
    this.notifyActivity();
    return session.promptInFlight;
  }

  async stop(sessionId: string, reason = "settings_changed"): Promise<SessionSnapshot> {
    const session = this.getSession(sessionId);
    await this.disposeSession(session, reason);
    this.flushPersist();
    return this.snapshot(session);
  }

  async handoff(sessionId: string, runtimeInput: unknown): Promise<SessionSnapshot> {
    const session = this.getSession(sessionId);
    const runtime = validateAgentRuntime(runtimeInput);
    if (runtime === session.runtime) return this.snapshot(session);
    if (session.promptInFlight || session.runnerStartInFlight || session.promptQueue.length > 0 || session.pendingApproval) {
      throw new ClientSafeError(409, "runtime_handoff_in_flight", "Wait for the current turn and queued messages before changing agents.");
    }
    this.runnerFor(runtime);
    const settings = settingsForRuntime(session.settings, runtime);

    const previousRuntime = session.runtime;
    await this.stopRunner(session, "runtime_handoff");
    session.runtime = runtime;
    session.settings = settings;
    session.contextTransferPending = session.memory.turnCount > 0;
    session.memoryFallbackPending = session.contextTransferPending;
    session.projectMemoryInjected = false;
    session.resumeNote = session.contextTransferPending
      ? `${runtimeLabel(runtime)} will continue with this session's recent conversation, plan, files, and project memory.`
      : `${runtimeLabel(runtime)} will start in the same working directory.`;
    session.restored = false;
    this.emit(session, "session.runtime_changed", {
      from: previousRuntime,
      to: runtime,
      contextTransfer: session.contextTransferPending ? "bounded_memory" : "workspace_only",
    });
    this.setStatus(session, "stopped", "runtime_handoff_ready");
    this.flushPersist();
    return this.snapshot(session);
  }

  async updateModel(sessionId: string, modelInput: unknown): Promise<SessionSnapshot> {
    const session = this.getSession(sessionId);
    if (session.promptInFlight || session.runnerStartInFlight || session.promptQueue.length > 0) {
      throw new ClientSafeError(409, "model_change_in_flight", `Wait for the current ${runtimeLabel(session.runtime)} turn to finish before changing models.`);
    }
    if (session.runnerStopInFlight) await session.runnerStopInFlight;
    const nextSettings = validateSessionSettings({ ...session.settings, model: modelInput });
    if (!modelSupportsRuntime(nextSettings.model, session.runtime)) {
      throw new ClientSafeError(400, "model_runtime_mismatch", `${runtimeLabel(session.runtime)} cannot use that model.`);
    }
    if (nextSettings.model === session.settings.model) return this.snapshot(session);

    try {
      await session.runnerSession?.setModel(nextSettings.model);
    } catch (error) {
      this.options.logger.error({
        event: "copilot.session.model_change_failed",
        sessionId,
        model: nextSettings.model,
        error: error instanceof Error ? redactForClient(error.message) : "unknown",
      });
      throw new ClientSafeError(502, "model_change_failed", `${runtimeLabel(session.runtime)} could not change models in this session.`);
    }

    session.settings = nextSettings;
    session.updatedAt = new Date().toISOString();
    this.options.logger.info({
      event: "copilot.session.model_changed",
      sessionId,
      model: nextSettings.model,
      runnerActive: Boolean(session.runnerSession),
    });
    this.notifyActivity();
    this.flushPersist();
    return this.snapshot(session);
  }

  updateMetadata(sessionId: string, input: { name?: unknown; pinned?: unknown }): SessionSnapshot {
    const session = this.getSession(sessionId);
    let changed = false;
    if (Object.prototype.hasOwnProperty.call(input, "name")) {
      session.name = validateSessionName(input.name);
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(input, "pinned")) {
      if (typeof input.pinned !== "boolean") {
        throw new ClientSafeError(400, "invalid_session_pin", "Pinned must be true or false.");
      }
      session.pinned = input.pinned;
      changed = true;
    }
    if (!changed) {
      throw new ClientSafeError(400, "empty_session_update", "Choose a session field to update.");
    }
    this.notifyActivity();
    this.flushPersist();
    return this.snapshot(session);
  }

  async dispose(sessionId: string): Promise<void> {
    const session = this.getSession(sessionId);
    await this.disposeSession(session, "disposed");
    this.sessions.delete(sessionId);
    this.notifyActivity();
    this.flushPersist();
  }

  cleanupWorkspace(sessionId: string, force = false): SessionSnapshot {
    const session = this.getSession(sessionId);
    if (session.promptInFlight || this.runnerIsActive(session)) {
      throw new ClientSafeError(409, "workspace_in_use", "Stop the live Copilot session before removing its worktree.");
    }
    if (!this.options.workspaceManager) {
      throw new ClientSafeError(409, "worktree_unavailable", "Managed worktrees are not enabled.");
    }
    session.workspace = this.options.workspaceManager.cleanup(session.workspace, force);
    this.emit(session, "workspace.removed", {
      branch: session.workspace.branch,
      worktreeRoot: session.workspace.worktreeRoot,
      branchPreserved: true,
    });
    this.flushPersist();
    return this.snapshot(session);
  }

  async shutdown(): Promise<void> {
    const sessions = [...this.sessions.values()];
    await Promise.all(sessions.map((session) => this.disposeSession(session, "shutdown")));
    this.flushPersist();
    this.store.close?.();
  }

  resolveApproval(sessionId: string, approvalId: string, optionId: string): void {
    const session = this.getSession(sessionId);
    const pending = session.pendingApproval;
    if (!pending || pending.approvalId !== approvalId) {
      throw new ClientSafeError(409, "approval_not_pending", "Approval is no longer pending.");
    }
    if (pending.resolved) {
      throw new ClientSafeError(409, "approval_already_resolved", "Approval already resolved.");
    }

    if (optionId === "__cancel__") {
      pending.resolved = true;
      session.pendingApproval = undefined;
      this.emit(session, "approval.resolved", { approvalId, status: "cancelled" });
      this.setStatus(session, "streaming");
      pending.resolve({ outcome: { outcome: "cancelled" } });
      return;
    }

    const selected = pending.options?.find((option) => option.optionId === optionId);
    if (!selected) {
      throw new ClientSafeError(400, "invalid_approval_option", "Selected approval option is not available.");
    }

    pending.resolved = true;
    session.pendingApproval = undefined;
    const status: Exclude<ApprovalStatus, "pending"> = isOptionKind(selected.kind, "reject") ? "denied" : "approved";
    this.emit(session, "approval.resolved", { approvalId, status });
    this.setStatus(session, "streaming");
    pending.resolve({ outcome: { outcome: "selected", optionId: selected.optionId } });
  }

  private startPrompt(session: ManagedSession, text: string, mode: CopilotMode): Promise<void> {
    session.mode = mode;
    this.flushPersist();
    let execution: Promise<void>;
    execution = this.runPrompt(session, text, mode).finally(() => {
      if (session.promptInFlight === execution) session.promptInFlight = undefined;
      const shouldContinue = session.status === "completed" || session.steerQueuePending === true;
      session.steerQueuePending = false;
      this.notifyActivity();
      if (shouldContinue) queueMicrotask(() => this.startNextQueuedPrompt(session));
    });
    session.promptInFlight = execution;
    this.notifyActivity();
    return execution;
  }

  private enqueuePrompt(session: ManagedSession, text: string, mode: CopilotMode): QueuedPrompt {
    if (session.promptQueue.length >= MAX_RUNTIME_QUEUED_PROMPTS) {
      throw new ClientSafeError(409, "prompt_queue_full", "This session already has 20 queued messages.");
    }
    const queued: QueuedPrompt = {
      queueId: randomUUID(),
      text: redactForClient(text.trim()),
      mode,
      createdAt: new Date().toISOString(),
    };
    session.promptQueue.push(queued);
    this.emit(session, "queue.prompt_added", queued);
    this.flushPersist();
    return queued;
  }

  private startNextQueuedPrompt(session: ManagedSession): void {
    if (session.promptInFlight || session.promptQueue.length === 0) return;
    if (session.abortController.signal.aborted) session.abortController = new AbortController();
    const next = session.promptQueue.shift();
    if (!next) return;
    this.emit(session, "queue.prompt_changed", { queueId: next.queueId, action: "started" });
    this.flushPersist();
    void this.startPrompt(session, next.text, next.mode).catch(() => undefined);
  }

  private async runPrompt(session: ManagedSession, text: string, mode: CopilotMode): Promise<void> {
    session.memory = noteMemoryTurnStarted(session.memory);
    this.emit(session, "memory.updated", sessionMemoryView(session.memory));
    this.emit(session, "timeline.user_message", { text: redactForClient(text), mode });
    this.setStatus(
      session,
      "starting",
      session.runtimeSessionIds[session.runtime] ? "restoring_context" : `starting_${session.runtime}`,
    );
    let runnerSession: RunningAcpSession;
    try {
      runnerSession = await this.ensureRunnerSession(session, mode);
    } catch (error) {
      if (session.abortController.signal.aborted) {
        this.setStatus(session, "stopped", "cancelled");
        return;
      }
      this.options.logger.error({
        event: `${session.runtime}.startup_failed`,
        sessionId: session.sessionId,
        error: error instanceof Error ? redactForClient(error.message) : "unknown",
      });
      this.setStatus(session, "failed", "startup_failed");
      throw new ClientSafeError(500, "startup_failed", `${runtimeLabel(session.runtime)} could not start this turn.`);
    }

    try {
      await runnerSession.setMode(mode);
    } catch (error) {
      this.options.logger.error({
        event: `${session.runtime}.session.mode_failed`,
        sessionId: session.sessionId,
        mode,
        error: error instanceof Error ? redactForClient(error.message) : "unknown",
      });
      this.setStatus(session, "failed", "mode_change_failed");
      throw new ClientSafeError(500, "mode_change_failed", `${runtimeLabel(session.runtime)} mode could not be changed.`);
    }

    if (session.steerQueuePending) {
      this.setStatus(session, "stopped", "steered");
      return;
    }

    let timedOut = false;
    let timeoutStop: Promise<void> | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;
    const timeout = new Promise<{ stopReason: string }>((resolve) => {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        timeoutStop = this.stopRunner(session, "prompt_timeout");
        void timeoutStop.finally(() => resolve({ stopReason: "cancelled" }));
      }, this.options.promptTimeoutMs);
    });
    const aborted = new Promise<{ stopReason: string }>((resolve) => {
      if (session.abortController.signal.aborted) {
        resolve({ stopReason: "cancelled" });
        return;
      }
      abortListener = () => resolve({ stopReason: "cancelled" });
      session.abortController.signal.addEventListener("abort", abortListener, { once: true });
    });
    let promptText = text;
    if (session.memoryFallbackPending) {
      promptText = withSessionMemory(text, session.memory);
      session.memoryFallbackPending = false;
      session.contextTransferPending = false;
      session.memory = markMemoryFallbackUsed(session.memory);
      this.emit(session, "memory.fallback_used", {
        retainedTurns: session.memory.recentTurns.length,
        recentFiles: session.memory.recentFiles.length,
      });
      this.emit(session, "memory.updated", sessionMemoryView(session.memory));
    }
    if (!session.projectMemoryInjected) {
      const projectMemory = this.listProjectMemory(session.sessionId);
      promptText = withProjectMemory(promptText, projectMemory);
      session.projectMemoryInjected = true;
      if (projectMemory.length > 0) {
        this.emit(session, "memory.project_applied", { count: projectMemory.length });
      }
    }
    const prompt = runnerSession.prompt(promptText);
    prompt.catch(() => undefined);

    try {
      this.setStatus(session, "streaming");
      const result = await Promise.race([prompt, timeout, aborted]);
      if (timedOut) {
        await timeoutStop;
        this.setStatus(session, "stopped", "prompt_timeout");
      } else {
        this.setStatus(session, result.stopReason === "cancelled" ? "stopped" : "completed", result.stopReason);
      }
    } catch (error) {
      if (session.abortController.signal.aborted) {
        this.setStatus(session, "stopped", "cancelled");
        return;
      }
      this.options.logger.error({
        event: "prompt.failed",
        sessionId: session.sessionId,
        error: error instanceof Error ? redactForClient(error.message) : "unknown",
      });
      this.setStatus(session, "failed", "prompt_failed");
      throw new ClientSafeError(500, "prompt_failed", "Prompt failed.");
    } finally {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (abortListener) session.abortController.signal.removeEventListener("abort", abortListener);
      if (runnerSession.acpSessionId && runnerSession.acpSessionId !== session.runtimeSessionIds[session.runtime]) {
        session.runtimeSessionIds[session.runtime] = runnerSession.acpSessionId;
      }
      session.memory = captureLatestMemoryTurn(session.memory, session.events);
      this.emit(session, "memory.updated", sessionMemoryView(session.memory));
      this.flushPersist();
    }
  }

  private async runCompact(session: ManagedSession, focus: string | undefined): Promise<void> {
    const runnerSession = await this.ensureRunnerSession(session, session.mode);
    if (session.memoryFallbackPending) {
      throw new ClientSafeError(409, "context_restore_required", "Send one message to restore Desk memory before compacting.");
    }

    await runnerSession.setMode(session.mode);
    this.emit(session, "memory.compaction_started", { focus, runtime: session.runtime });
    this.setStatus(session, "streaming");
    try {
      const result = await runnerSession.compact(focus);
      if (result.stopReason === "cancelled") {
        this.setStatus(session, "stopped", "compaction_cancelled");
        return;
      }
      session.memory = markMemoryCompacted(session.memory);
      this.emit(session, "memory.compacted", {
        runtime: session.runtime,
        compactionCount: session.memory.compactionCount,
        compactedAt: session.memory.lastCompactedAt,
      });
      this.emit(session, "memory.updated", sessionMemoryView(session.memory));
      this.setStatus(session, "completed", result.stopReason);
      this.flushPersist();
    } catch (error) {
      if (session.abortController.signal.aborted) {
        this.setStatus(session, "stopped", "compaction_cancelled");
        return;
      }
      this.emit(session, "memory.compaction_failed", { runtime: session.runtime });
      this.setStatus(session, "failed", "compaction_failed");
      throw new ClientSafeError(500, "compaction_failed", `${runtimeLabel(session.runtime)} context could not be compacted.`);
    }
  }

  private async ensureRunnerSession(session: ManagedSession, mode: CopilotMode): Promise<RunningAcpSession> {
    if (session.runnerSession) return session.runnerSession;
    if (session.runnerStartInFlight) return session.runnerStartInFlight;
    this.assertRunnerCanStart(session);
    if (session.abortController.signal.aborted) {
      session.abortController = new AbortController();
    }
    const signal = session.abortController.signal;
    const previousRuntimeSessionId = session.runtimeSessionIds[session.runtime];
    const start = this.runnerFor(session.runtime).start({
      cwd: session.projectRoot,
      sessionId: session.sessionId,
      settings: session.settings,
      mode,
      previousAcpSessionId: previousRuntimeSessionId,
      emit: (type, payload) => this.emit(session, type, payload),
      requestApproval: (request) => this.requestApproval(session, request),
      signal,
      log: (record) => this.options.logger.info({ sessionId: session.sessionId, ...record }),
    }).then(async (runnerSession) => {
      if (signal.aborted || this.sessions.get(session.sessionId) !== session) {
        await runnerSession.dispose().catch(() => undefined);
        throw new ClientSafeError(409, "runner_start_cancelled", `${runtimeLabel(session.runtime)} startup was cancelled.`);
      }
      session.runnerSession = runnerSession;
      session.runtimeSessionIds[session.runtime] = runnerSession.acpSessionId;
      session.memoryFallbackPending = session.contextTransferPending === true || (
        runnerSession.resumeAttempted
          && !runnerSession.contextResumed
          && (session.memory.recentTurns.length > 0 || session.memory.recentFiles.length > 0 || session.memory.plan.length > 0)
      );
      this.updateResumeNote(session, runnerSession);
      this.flushPersist();
      this.setStatus(session, "connected");
      return runnerSession;
    });
    session.runnerStartInFlight = start;
    this.notifyActivity();
    try {
      return await start;
    } finally {
      if (session.runnerStartInFlight === start) session.runnerStartInFlight = undefined;
      this.notifyActivity();
    }
  }

  private assertRunnerCanStart(session: ManagedSession): void {
    if (session.runnerSession || session.runnerStartInFlight) return;
    if (session.workspace.removedAt) {
      throw new ClientSafeError(
        409,
        "workspace_removed",
        "This session's isolated worktree was removed. Start a new session from the source project to continue.",
      );
    }
    const sameProject = [...this.sessions.values()].find((candidate) =>
      candidate !== session && sameProjectRoot(candidate.projectRoot, session.projectRoot) && this.runnerIsActive(candidate));
    if (sameProject) {
      throw new ClientSafeError(
        409,
        "project_in_use",
        "This exact working directory already has a live agent session. Open or stop that session first.",
      );
    }
    const activeCount = [...this.sessions.values()].filter((candidate) => this.runnerIsActive(candidate)).length;
    if (activeCount >= this.maxConcurrentSessions) {
      throw new ClientSafeError(
        409,
        "concurrent_session_limit",
        `All ${this.maxConcurrentSessions} agent session slots are in use. Stop one before starting another.`,
      );
    }
  }

  private runnerIsActive(session: ManagedSession): boolean {
    return Boolean(session.runnerSession || session.runnerStartInFlight || session.runnerStopInFlight);
  }

  private runnerFor(runtime: AgentRuntime): AcpRunner {
    const runner = this.options.runners?.[runtime] ?? (runtime === "copilot" ? this.options.runner : undefined);
    if (!runner) {
      throw new ClientSafeError(503, "agent_runtime_unavailable", `${runtimeLabel(runtime)} is not available on this Desk.`);
    }
    return runner;
  }

  private requestApproval(
    session: ManagedSession,
    request: NormalizedPermissionRequest,
  ): Promise<{ outcome: { outcome: "cancelled" } | { outcome: "selected"; optionId: string } }> {
    const assessment = classifyApprovalRisk(request);
    const alwaysApproveGitPush = this.options.alwaysApproveGitPush !== false;
    const mustGateGitPush = alwaysApproveGitPush && assessment.isGitPush;
    if (session.settings.permissionMode === "yolo" && !mustGateGitPush) {
      const selected = chooseOption(request.options, "allow");
      this.emit(session, "approval.resolved", {
        approvalId: randomUUID(),
        status: selected ? "approved" : "cancelled",
      });
      return Promise.resolve(
        selected ? { outcome: { outcome: "selected", optionId: selected.optionId } } : { outcome: { outcome: "cancelled" } },
      );
    }
    if (session.pendingApproval && !session.pendingApproval.resolved) {
      return Promise.resolve({ outcome: { outcome: "cancelled" } });
    }
    this.setStatus(session, "waiting_for_approval");
    return new Promise((resolve) => {
      const pending: PendingApproval = {
        approvalId: randomUUID(),
        title: request.title,
        command: request.command,
        cwd: request.cwd,
        risk: mustGateGitPush ? assessment.summary : request.risk,
        riskLevel: assessment.level,
        riskCategory: assessment.category,
        riskLabel: assessment.label,
        isGitPush: assessment.isGitPush,
        options: request.options,
        resolved: false,
        resolve,
      };
      session.pendingApproval = pending;
      this.emit(session, "approval.requested", {
        approvalId: pending.approvalId,
        title: pending.title,
        command: pending.command,
        cwd: pending.cwd,
        risk: pending.risk,
        riskLevel: pending.riskLevel,
        riskCategory: pending.riskCategory,
        riskLabel: pending.riskLabel,
        isGitPush: pending.isGitPush,
        options: pending.options,
      });
    });
  }

  private emit<TType extends string, TPayload>(
    session: ManagedSession,
    type: TType,
    payload: TPayload,
  ): DeskEvent<TType, TPayload> {
    const event = session.sequencer.next(type, payload);
    session.events.push(event);
    if (session.events.length > MAX_RESTORED_EVENTS_PER_SESSION) {
      session.events.splice(0, session.events.length - MAX_RESTORED_EVENTS_PER_SESSION);
    }
    try {
      this.store.appendEvent?.(event);
    } catch (error) {
      this.options.logger.error({
        event: "session.event.persist_failed",
        sessionId: session.sessionId,
        error: error instanceof Error ? redactForClient(error.message) : "unknown",
      });
    }
    session.updatedAt = event.emittedAt;
    for (const subscriber of session.subscribers) subscriber(event);
    if (
      type === "session.status"
      || type === "memory.updated"
      || type === "approval.requested"
      || type === "approval.resolved"
      || type === "queue.prompt_added"
      || type === "queue.prompt_changed"
    ) {
      this.notifyActivity();
    }
    if (type === "session.status" && isTerminalStatus((payload as { status?: DeskSessionStatus }).status)) {
      this.flushPersist();
    } else {
      this.schedulePersist();
    }
    return event;
  }

  private setStatus(session: ManagedSession, status: DeskSessionStatus, reason?: string): void {
    session.status = status;
    this.emit(session, "session.status", { status, reason });
  }

  private getSession(sessionId: string): ManagedSession {
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new ClientSafeError(404, "session_not_found", "Session not found.");
    }
    return session;
  }

  private snapshot(session: ManagedSession): SessionSnapshot {
    const pending = session.pendingApproval;
    return {
      sessionId: session.sessionId,
      name: session.name,
      pinned: session.pinned,
      projectRoot: session.projectRoot,
      workspace: session.workspace,
      status: session.status,
      events: session.events,
      settings: session.settings,
      mode: session.mode,
      runtime: session.runtime,
      runtimeSessionIds: { ...session.runtimeSessionIds },
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      acpSessionId: session.runtimeSessionIds[session.runtime],
      restored: session.restored,
      resumeNote: session.resumeNote,
      memory: sessionMemoryView(session.memory),
      pendingApproval: pending
        ? {
            approvalId: pending.approvalId,
            title: pending.title,
            command: pending.command,
            cwd: pending.cwd,
            risk: pending.risk,
            riskLevel: pending.riskLevel,
            riskCategory: pending.riskCategory,
            riskLabel: pending.riskLabel,
            isGitPush: pending.isGitPush,
            options: pending.options,
          }
        : undefined,
      promptQueue: [...session.promptQueue],
      runnerActive: this.runnerIsActive(session),
      promptActive: Boolean(session.promptInFlight),
      latestAgentMessage: latestAgentMessage(session.events),
    };
  }

  private activitySnapshot(session: ManagedSession): SessionActivitySnapshot {
    const { events: _events, ...activity } = this.snapshot(session);
    return activity;
  }

  private notifyActivity(): void {
    if (this.activitySubscribers.size === 0) return;
    const state = this.getActivityState();
    for (const subscriber of this.activitySubscribers) subscriber(state);
  }

  private async disposeSession(session: ManagedSession, reason: string): Promise<void> {
    await this.stopRunner(session, reason);
    this.setStatus(session, "stopped", reason);
  }

  private async stopRunner(session: ManagedSession, reason: string): Promise<void> {
    if (session.runnerStopInFlight) return session.runnerStopInFlight;
    session.abortController.abort();
    this.cancelPendingApproval(session, "cancelled");
    const runnerAtStop = session.runnerSession;
    const startAtStop = session.runnerStartInFlight;
    if (!runnerAtStop && !startAtStop) {
      this.notifyActivity();
      return;
    }
    session.runnerStopInFlight = (async () => {
      let runnerSession = runnerAtStop;
      if (!runnerSession && startAtStop) {
        runnerSession = await startAtStop.catch(() => undefined);
      }
      runnerSession ??= session.runnerSession;
      if (!runnerSession) return;
      this.options.logger.info({ event: "session.runner.stop", sessionId: session.sessionId, reason });
      await withTimeout(
        runnerSession.cancel().catch((error) => {
          this.options.logger.warn({
            event: "session.runner.cancel.failed",
            sessionId: session.sessionId,
            error: error instanceof Error ? redactForClient(error.message) : "unknown",
          });
        }),
        this.options.cancelGraceMs ?? 1_500,
      );
      await runnerSession.dispose().catch((error) => {
        this.options.logger.warn({
          event: "session.dispose.failed",
          sessionId: session.sessionId,
          error: error instanceof Error ? redactForClient(error.message) : "unknown",
        });
      });
      if (session.runnerSession === runnerSession) session.runnerSession = undefined;
      session.projectMemoryInjected = false;
      this.options.logger.info({ event: "session.runner.stopped", sessionId: session.sessionId, reason });
    })().finally(() => {
      session.runnerStopInFlight = undefined;
      this.notifyActivity();
    });
    this.notifyActivity();
    return session.runnerStopInFlight;
  }

  private cancelPendingApproval(session: ManagedSession, status: Exclude<ApprovalStatus, "pending">): void {
    const pending = session.pendingApproval;
    if (!pending || pending.resolved) return;
    pending.resolved = true;
    session.pendingApproval = undefined;
    this.emit(session, "approval.resolved", {
      approvalId: pending.approvalId,
      status,
    });
    pending.resolve({ outcome: { outcome: "cancelled" } });
  }

  private updateResumeNote(session: ManagedSession, runnerSession: RunningAcpSession): void {
    if (session.contextTransferPending) {
      session.resumeNote = `${runtimeLabel(session.runtime)} resumed its native context and will also receive the cross-agent handoff on the next message.`;
      session.restored = false;
      return;
    }
    if (!runnerSession.resumeAttempted) {
      session.resumeNote = undefined;
      session.restored = false;
      return;
    }
    if (runnerSession.contextResumed) {
      session.resumeNote = `Visible history was restored and ${runtimeLabel(session.runtime)} context resumed for this turn.`;
      session.restored = false;
      return;
    }
    session.resumeNote =
      `Visible history was restored, but this turn started a fresh ${runtimeLabel(session.runtime)} context.`;
    session.restored = true;
  }

  private restoreStoredSessions(): void {
    const storedSessions = this.store.load();
    for (const stored of storedSessions) {
      const maxSeq = stored.events.reduce((max, event) => Math.max(max, event.seq), 0);
      let workspace: SessionWorkspace;
      try {
        workspace = this.options.workspaceManager
          ? this.options.workspaceManager.validate(stored.workspace ?? directWorkspace(stored.projectRoot))
          : directWorkspace(assertAllowedProjectRoot(stored.projectRoot, this.options.projectRoots));
      } catch (error) {
        this.options.logger.error({
          event: "session.workspace.restore_rejected",
          sessionId: stored.sessionId,
          error: error instanceof Error ? redactForClient(error.message) : "unknown",
        });
        continue;
      }
      const session: ManagedSession = {
        sessionId: stored.sessionId,
        name: stored.name,
        pinned: stored.pinned ?? false,
        projectRoot: workspace.workingRoot,
        workspace,
        status: stored.status,
        events: [...stored.events],
        settings: stored.settings,
        mode: stored.mode ?? "ask",
        runtime: stored.runtime ?? "copilot",
        runtimeSessionIds: stored.runtimeSessionIds ?? (stored.acpSessionId ? { copilot: stored.acpSessionId } : {}),
        createdAt: stored.createdAt,
        updatedAt: stored.updatedAt,
        sequencer: createEventSequencer(stored.sessionId, () => new Date(), maxSeq),
        abortController: new AbortController(),
        subscribers: new Set(),
        memory: stored.memory ?? createSessionMemory(stored.events),
        contextTransferPending: stored.contextTransferPending,
        memoryFallbackPending: stored.contextTransferPending,
        promptQueue: [...(stored.promptQueue ?? [])],
        restored: true,
        resumeNote: stored.runtimeSessionIds?.[stored.runtime ?? "copilot"] ?? stored.acpSessionId
          ? `Visible history was restored. Desk will try to resume the ${runtimeLabel(stored.runtime ?? "copilot")} context for the next turn.`
          : `Visible history was restored. The next turn starts a new ${runtimeLabel(stored.runtime ?? "copilot")} context.`,
      };
      this.sessions.set(session.sessionId, session);
      this.cancelRestoredPendingApproval(session);
      if (isActiveStatus(session.status)) {
        this.setStatus(session, "stopped", "server_restarted");
      }
    }
    this.flushPersist();
  }

  private cancelRestoredPendingApproval(session: ManagedSession): void {
    const requested = [...session.events].reverse().find((event) => event.type === "approval.requested");
    if (!requested) return;
    const approvalId = (requested.payload as { approvalId?: string }).approvalId;
    if (!approvalId) return;
    const resolved = [...session.events].reverse().find(
      (event) => event.type === "approval.resolved" && (event.payload as { approvalId?: string }).approvalId === approvalId,
    );
    if (!resolved) {
      this.emit(session, "approval.resolved", { approvalId, status: "cancelled" });
    }
  }

  private deleteFallbackProjectMemory(projectRoot: string, memoryId: string): boolean {
    const entries = this.fallbackProjectMemory.get(projectRoot) ?? [];
    const next = entries.filter((entry) => entry.memoryId !== memoryId);
    if (next.length === entries.length) return false;
    this.fallbackProjectMemory.set(projectRoot, next);
    return true;
  }

  private invalidateProjectMemory(projectRoot: string): void {
    for (const session of this.sessions.values()) {
      if (memoryProjectRoot(session) === projectRoot) session.projectMemoryInjected = false;
    }
  }

  private schedulePersist(): void {
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      this.persist();
    }, 250);
  }

  private flushPersist(): void {
    if (this.persistTimer) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
    }
    this.persist();
  }

  private persist(): void {
    this.store.save([...this.sessions.values()].map(toStoredSession));
  }
}

function latestAgentMessage(events: DeskEvent[]): string | undefined {
  let turnStart = -1;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (events[index]?.type === "timeline.user_message") {
      turnStart = index;
      break;
    }
  }
  const text = events
    .slice(turnStart + 1)
    .filter((event) => event.type === "timeline.agent_text_delta")
    .map((event) => String((event.payload as { text?: string }).text ?? ""))
    .join("")
    .trim();
  if (!text) return undefined;
  if (text.length <= MAX_ACTIVITY_MESSAGE_LENGTH) return text;
  return `...${text.slice(-(MAX_ACTIVITY_MESSAGE_LENGTH - 3))}`;
}

function memoryProjectRoot(session: Pick<ManagedSession, "workspace">): string {
  return session.workspace.sourceRoot;
}

function toStoredSession(session: ManagedSession): StoredSession {
  return {
    sessionId: session.sessionId,
    name: session.name,
    pinned: session.pinned,
    projectRoot: session.projectRoot,
    workspace: session.workspace,
    status: session.status,
    settings: session.settings,
    mode: session.mode,
    runtime: session.runtime,
    runtimeSessionIds: { ...session.runtimeSessionIds },
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    events: session.events,
    acpSessionId: session.runtimeSessionIds[session.runtime],
    contextTransferPending: session.contextTransferPending,
    memory: session.memory,
    promptQueue: session.promptQueue,
  };
}

function directWorkspace(projectRoot: string): SessionWorkspace {
  return {
    strategy: "direct",
    sourceRoot: projectRoot,
    workingRoot: projectRoot,
    managed: false,
  };
}

function runtimeLabel(runtime: AgentRuntime): string {
  if (runtime === "copilot") return "Copilot";
  return AGENT_RUNTIME_OPTIONS.find((option) => option.id === runtime)?.label ?? runtime;
}

function validateSessionName(value: unknown): string | undefined {
  if (typeof value !== "string") {
    throw new ClientSafeError(400, "invalid_session_name", "Session name must be text.");
  }
  const normalized = value.trim().replace(/\s+/g, " ");
  if (!normalized) return undefined;
  if (normalized.length > 80 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new ClientSafeError(400, "invalid_session_name", "Session name must be 80 characters or fewer.");
  }
  return normalized;
}

function compareSessions(left: ManagedSession, right: ManagedSession): number {
  if (left.pinned !== right.pinned) return left.pinned ? -1 : 1;
  return Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
}

function isActiveStatus(status: DeskSessionStatus): boolean {
  return status === "starting" || status === "connected" || status === "streaming" || status === "waiting_for_approval" || status === "reconnecting";
}

function isTerminalStatus(status: DeskSessionStatus | undefined): boolean {
  return status === "stopped" || status === "completed" || status === "failed";
}

function sameProjectRoot(left: string, right: string): boolean {
  return normalizeProjectRoot(left) === normalizeProjectRoot(right);
}

function normalizeProjectRoot(candidate: string): string {
  return candidate.replace(/\/+$/, "") || "/";
}

function validateCompactFocus(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== "string") {
    throw new ClientSafeError(400, "invalid_compact_focus", "Compaction focus must be text.");
  }
  const focus = input.trim();
  if (!focus) return undefined;
  if (focus.length > 500) {
    throw new ClientSafeError(400, "compact_focus_too_long", "Compaction focus must be 500 characters or fewer.");
  }
  return focus;
}

async function withTimeout(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function chooseOption(
  options: Array<{ optionId: string; kind: string }> | undefined,
  intent: "allow" | "reject",
): { optionId: string } | undefined {
  return options?.find((option) => isOptionKind(option.kind, intent));
}

function isOptionKind(kind: string, intent: "allow" | "reject"): boolean {
  return kind === intent || kind.startsWith(`${intent}_`);
}
