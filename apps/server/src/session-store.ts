import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AGENT_RUNTIME_OPTIONS,
  ClientSafeError,
  validateAgentRuntime,
  validateCopilotMode,
  validateSessionSettings,
  type AgentRuntime,
  type CopilotMode,
  type DeskEvent,
  type DeskSessionStatus,
  type ProjectMemoryEntry,
  type QueuedPrompt,
  type SessionWorkspace,
  type SessionSettings,
} from "@nas-copilot-desk/core";
import { validateSessionMemory, type SessionMemory } from "./session-memory.js";

export const STATE_SCHEMA_VERSION = 1;
export const MAX_STORED_SESSIONS = 25;
export const MAX_STORED_EVENTS_PER_SESSION = 600;
export const MAX_QUEUED_PROMPTS_PER_SESSION = 20;
export const MAX_STATE_FILE_BYTES = 5 * 1024 * 1024;
export const SQLITE_SCHEMA_VERSION = 3;
export const MAX_SQLITE_SESSIONS = 200;
export const MAX_SQLITE_EVENTS_PER_SESSION = 20_000;
export const MAX_RESTORED_EVENTS_PER_SESSION = 2_500;

export interface StoredSession {
  sessionId: string;
  name?: string;
  pinned?: boolean;
  projectRoot: string;
  workspace?: SessionWorkspace;
  status: DeskSessionStatus;
  settings: SessionSettings;
  mode?: CopilotMode;
  runtime?: AgentRuntime;
  runtimeSessionIds?: Partial<Record<AgentRuntime, string>>;
  createdAt: string;
  updatedAt: string;
  events: DeskEvent[];
  acpSessionId?: string;
  contextTransferPending?: boolean;
  memory?: SessionMemory;
  promptQueue?: QueuedPrompt[];
}

export interface SessionStore {
  load(): StoredSession[];
  save(sessions: StoredSession[]): void;
  appendEvent?(event: DeskEvent): void;
  listEvents?(sessionId: string, beforeSeq?: number, limit?: number): { events: DeskEvent[]; hasMore: boolean };
  listPushSubscriptions?(): StoredPushSubscription[];
  savePushSubscription?(subscription: StoredPushSubscription): void;
  deletePushSubscription?(endpoint: string): void;
  listProjectMemory?(projectRoot: string): ProjectMemoryEntry[];
  saveProjectMemory?(entry: ProjectMemoryEntry): void;
  deleteProjectMemory?(projectRoot: string, memoryId: string): boolean;
  close?(): void;
}

export interface StoredPushSubscription {
  endpoint: string;
  expirationTime?: number | null;
  keys: { p256dh: string; auth: string };
  githubId: number;
  createdAt: string;
  updatedAt: string;
}

export interface SessionStoreOptions {
  databaseFile?: string;
  legacyStateFile?: string;
}

export class MemorySessionStore implements SessionStore {
  private readonly pushSubscriptions = new Map<string, StoredPushSubscription>();
  private readonly projectMemory = new Map<string, ProjectMemoryEntry>();
  load(): StoredSession[] {
    return [];
  }

  save(): void {
    // Intentionally empty for local development without DESK_STATE_FILE.
  }

  listPushSubscriptions(): StoredPushSubscription[] {
    return [...this.pushSubscriptions.values()].map((subscription) => structuredClone(subscription));
  }

  savePushSubscription(subscription: StoredPushSubscription): void {
    this.pushSubscriptions.set(subscription.endpoint, structuredClone(subscription));
  }

  deletePushSubscription(endpoint: string): void {
    this.pushSubscriptions.delete(endpoint);
  }

  listProjectMemory(projectRoot: string): ProjectMemoryEntry[] {
    return [...this.projectMemory.values()]
      .filter((entry) => entry.projectRoot === projectRoot)
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .map((entry) => structuredClone(entry));
  }

  saveProjectMemory(entry: ProjectMemoryEntry): void {
    this.projectMemory.set(entry.memoryId, structuredClone(entry));
  }

  deleteProjectMemory(projectRoot: string, memoryId: string): boolean {
    const entry = this.projectMemory.get(memoryId);
    if (!entry || entry.projectRoot !== projectRoot) return false;
    return this.projectMemory.delete(memoryId);
  }
}

export class FileSessionStore implements SessionStore {
  constructor(private readonly stateFile: string) {}

  load(): StoredSession[] {
    if (!fs.existsSync(this.stateFile)) return [];
    let raw: unknown;
    try {
      const stat = fs.statSync(this.stateFile);
      if (stat.size > MAX_STATE_FILE_BYTES) {
        throw new ClientSafeError(500, "state_file_too_large", "State file is too large.");
      }
      raw = JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as unknown;
      return validateState(raw);
    } catch (error) {
      this.quarantine();
      if (error instanceof ClientSafeError) return [];
      return [];
    }
  }

  save(sessions: StoredSession[]): void {
    const directory = path.dirname(this.stateFile);
    fs.mkdirSync(directory, { recursive: true });
    const body = serializeBoundedState(sessions);
    const tempFile = path.join(directory, `.${path.basename(this.stateFile)}.${process.pid}.${Date.now()}.tmp`);
    fs.writeFileSync(tempFile, body, { mode: 0o600 });
    fs.chmodSync(tempFile, 0o600);
    fs.renameSync(tempFile, this.stateFile);
    fs.chmodSync(this.stateFile, 0o600);
  }

  private quarantine(): void {
    try {
      if (!fs.existsSync(this.stateFile)) return;
      const quarantineFile = `${this.stateFile}.corrupt-${Date.now()}`;
      fs.renameSync(this.stateFile, quarantineFile);
      fs.chmodSync(quarantineFile, 0o600);
    } catch {
      // If quarantine fails, leave startup with an empty in-memory state.
    }
  }
}

export class SqliteSessionStore implements SessionStore {
  private readonly database: DatabaseSync;
  private closed = false;

  constructor(
    private readonly databaseFile: string,
    legacyStateFile?: string,
  ) {
    fs.mkdirSync(path.dirname(databaseFile), { recursive: true });
    this.database = openPrivateSqliteDatabase(databaseFile);
    this.migrateLegacyFile(legacyStateFile);
    secureSqliteFiles(databaseFile);
  }

  load(): StoredSession[] {
    const rows = this.database
      .prepare("SELECT session_id, payload FROM sessions ORDER BY updated_at DESC LIMIT ?")
      .all(MAX_SQLITE_SESSIONS) as unknown as Array<{ session_id: string; payload: string }>;
    const selectEvents = this.database.prepare(
      "SELECT event_json FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?",
    );
    const sessions: StoredSession[] = [];
    for (const row of rows) {
      try {
        const eventRows = selectEvents.all(
          row.session_id,
          MAX_RESTORED_EVENTS_PER_SESSION,
        ) as unknown as Array<{ event_json: string }>;
        const events = eventRows
          .map((eventRow) => validateEvent(JSON.parse(eventRow.event_json) as unknown))
          .reverse();
        sessions.push(validateStoredSession({
          ...(JSON.parse(row.payload) as Record<string, unknown>),
          events,
        }));
      } catch {
        this.deleteCorruptSession(row.session_id);
      }
    }
    return sessions;
  }

  save(sessions: StoredSession[]): void {
    const bounded = [...sessions]
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, MAX_SQLITE_SESSIONS);
    const retainedIds = new Set(bounded.map((session) => session.sessionId));
    const existingRows = this.database.prepare("SELECT session_id FROM sessions").all() as unknown as Array<{ session_id: string }>;
    const upsertSession = this.database.prepare(`
      INSERT INTO sessions(session_id, updated_at, payload)
      VALUES (?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET updated_at = excluded.updated_at, payload = excluded.payload
    `);
    const upsertEvent = this.database.prepare(`
      INSERT INTO events(session_id, seq, emitted_at, type, event_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, seq) DO UPDATE SET
        emitted_at = excluded.emitted_at,
        type = excluded.type,
        event_json = excluded.event_json
    `);
    const pruneEvents = this.database.prepare("DELETE FROM events WHERE session_id = ? AND seq < ?");
    const deleteSession = this.database.prepare("DELETE FROM sessions WHERE session_id = ?");
    const deleteSessionEvents = this.database.prepare("DELETE FROM events WHERE session_id = ?");

    this.database.exec("BEGIN IMMEDIATE");
    try {
      for (const session of bounded) {
        const metadata = { ...session, events: undefined };
        upsertSession.run(session.sessionId, session.updatedAt, JSON.stringify(metadata));
        const recentEvents = session.events.slice(-MAX_SQLITE_EVENTS_PER_SESSION);
        for (const event of recentEvents) {
          upsertEvent.run(event.sessionId, event.seq, event.emittedAt, event.type, JSON.stringify(event));
        }
        const firstRetainedSeq = recentEvents[0]?.seq;
        if (firstRetainedSeq !== undefined) pruneEvents.run(session.sessionId, firstRetainedSeq);
      }
      for (const row of existingRows) {
        if (retainedIds.has(row.session_id)) continue;
        deleteSession.run(row.session_id);
        deleteSessionEvents.run(row.session_id);
      }
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }

  appendEvent(event: DeskEvent): void {
    this.database.prepare(`
      INSERT INTO events(session_id, seq, emitted_at, type, event_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id, seq) DO UPDATE SET
        emitted_at = excluded.emitted_at,
        type = excluded.type,
        event_json = excluded.event_json
    `).run(event.sessionId, event.seq, event.emittedAt, event.type, JSON.stringify(event));
    const firstRetainedSeq = Math.max(1, event.seq - MAX_SQLITE_EVENTS_PER_SESSION + 1);
    this.database
      .prepare("DELETE FROM events WHERE session_id = ? AND seq < ?")
      .run(event.sessionId, firstRetainedSeq);
  }

  listEvents(sessionId: string, beforeSeq?: number, limit = 250): { events: DeskEvent[]; hasMore: boolean } {
    const boundedLimit = Math.max(1, Math.min(500, Math.trunc(limit)));
    const rows = beforeSeq === undefined
      ? this.database.prepare(
          "SELECT event_json FROM events WHERE session_id = ? ORDER BY seq DESC LIMIT ?",
        ).all(sessionId, boundedLimit + 1)
      : this.database.prepare(
          "SELECT event_json FROM events WHERE session_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?",
        ).all(sessionId, beforeSeq, boundedLimit + 1);
    const eventRows = rows as unknown as Array<{ event_json: string }>;
    const hasMore = eventRows.length > boundedLimit;
    const events = eventRows
      .slice(0, boundedLimit)
      .map((row) => validateEvent(JSON.parse(row.event_json) as unknown))
      .reverse();
    return { events, hasMore };
  }

  listPushSubscriptions(): StoredPushSubscription[] {
    const rows = this.database.prepare(
      "SELECT endpoint, expiration_time, p256dh, auth, github_id, created_at, updated_at FROM push_subscriptions ORDER BY updated_at DESC",
    ).all() as unknown as Array<{
      endpoint: string;
      expiration_time: number | null;
      p256dh: string;
      auth: string;
      github_id: number;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      endpoint: row.endpoint,
      expirationTime: row.expiration_time,
      keys: { p256dh: row.p256dh, auth: row.auth },
      githubId: row.github_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  savePushSubscription(subscription: StoredPushSubscription): void {
    this.database.prepare(`
      INSERT INTO push_subscriptions(endpoint, expiration_time, p256dh, auth, github_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET
        expiration_time = excluded.expiration_time,
        p256dh = excluded.p256dh,
        auth = excluded.auth,
        github_id = excluded.github_id,
        updated_at = excluded.updated_at
    `).run(
      subscription.endpoint,
      subscription.expirationTime ?? null,
      subscription.keys.p256dh,
      subscription.keys.auth,
      subscription.githubId,
      subscription.createdAt,
      subscription.updatedAt,
    );
  }

  deletePushSubscription(endpoint: string): void {
    this.database.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(endpoint);
  }

  listProjectMemory(projectRoot: string): ProjectMemoryEntry[] {
    const rows = this.database.prepare(`
      SELECT memory_id, project_root, text, created_at, updated_at
      FROM project_memory
      WHERE project_root = ?
      ORDER BY updated_at DESC
      LIMIT 24
    `).all(projectRoot) as unknown as Array<{
      memory_id: string;
      project_root: string;
      text: string;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      memoryId: row.memory_id,
      projectRoot: row.project_root,
      text: row.text,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  saveProjectMemory(entry: ProjectMemoryEntry): void {
    this.database.prepare(`
      INSERT INTO project_memory(memory_id, project_root, text, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(memory_id) DO UPDATE SET
        text = excluded.text,
        updated_at = excluded.updated_at
    `).run(entry.memoryId, entry.projectRoot, entry.text, entry.createdAt, entry.updatedAt);
    this.database.prepare(`
      DELETE FROM project_memory
      WHERE project_root = ? AND memory_id NOT IN (
        SELECT memory_id FROM project_memory WHERE project_root = ? ORDER BY updated_at DESC LIMIT 24
      )
    `).run(entry.projectRoot, entry.projectRoot);
  }

  deleteProjectMemory(projectRoot: string, memoryId: string): boolean {
    const result = this.database.prepare(
      "DELETE FROM project_memory WHERE project_root = ? AND memory_id = ?",
    ).run(projectRoot, memoryId);
    return Number(result.changes) > 0;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.database.close();
  }

  private migrateLegacyFile(legacyStateFile: string | undefined): void {
    if (!legacyStateFile || !fs.existsSync(legacyStateFile)) return;
    const existing = this.database.prepare("SELECT COUNT(*) AS count FROM sessions").get() as unknown as { count: number };
    if (Number(existing.count) > 0) return;
    const sessions = new FileSessionStore(legacyStateFile).load();
    if (sessions.length > 0) this.save(sessions);
    if (!fs.existsSync(legacyStateFile)) return;
    const migratedFile = `${legacyStateFile}.migrated-${Date.now()}`;
    fs.renameSync(legacyStateFile, migratedFile);
    fs.chmodSync(migratedFile, 0o600);
  }

  private deleteCorruptSession(sessionId: string): void {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      this.database.prepare("DELETE FROM sessions WHERE session_id = ?").run(sessionId);
      this.database.prepare("DELETE FROM events WHERE session_id = ?").run(sessionId);
      this.database.exec("COMMIT");
    } catch (error) {
      this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

export function serializeBoundedState(sessions: StoredSession[]): string {
  const bounded = [...sessions]
    .sort((left, right) => Date.parse(left.updatedAt) - Date.parse(right.updatedAt))
    .slice(-MAX_STORED_SESSIONS)
    .map((session) => ({
      ...session,
      events: session.events.slice(-MAX_STORED_EVENTS_PER_SESSION),
      promptQueue: session.promptQueue?.slice(-MAX_QUEUED_PROMPTS_PER_SESSION),
    }));

  let body = stringifyState(bounded);
  while (Buffer.byteLength(body, "utf8") > MAX_STATE_FILE_BYTES && bounded.length > 1) {
    bounded.shift();
    body = stringifyState(bounded);
  }
  if (Buffer.byteLength(body, "utf8") <= MAX_STATE_FILE_BYTES || bounded.length === 0) return body;

  const newest = bounded[0];
  let low = 0;
  let high = newest.events.length;
  let best = newest.events.length;
  while (low <= high) {
    const dropCount = Math.floor((low + high) / 2);
    const candidate = stringifyState([{ ...newest, events: newest.events.slice(dropCount) }]);
    if (Buffer.byteLength(candidate, "utf8") <= MAX_STATE_FILE_BYTES) {
      best = dropCount;
      high = dropCount - 1;
    } else {
      low = dropCount + 1;
    }
  }
  body = stringifyState([{ ...newest, events: newest.events.slice(best) }]);
  return body;
}

function stringifyState(sessions: StoredSession[]): string {
  return JSON.stringify({ version: STATE_SCHEMA_VERSION, sessions }, null, 2);
}

export function createSessionStore(options: SessionStoreOptions | string | undefined): SessionStore {
  if (typeof options === "string") return new FileSessionStore(options);
  if (options?.databaseFile) return new SqliteSessionStore(options.databaseFile, options.legacyStateFile);
  if (options?.legacyStateFile) return new FileSessionStore(options.legacyStateFile);
  return new MemorySessionStore();
}

function validateState(raw: unknown): StoredSession[] {
  if (!raw || typeof raw !== "object") {
    throw new ClientSafeError(500, "invalid_state_file", "State file is invalid.");
  }
  const state = raw as { version?: unknown; sessions?: unknown };
  if (state.version !== STATE_SCHEMA_VERSION || !Array.isArray(state.sessions)) {
    throw new ClientSafeError(500, "invalid_state_file", "State file schema is invalid.");
  }
  return state.sessions.map(validateStoredSession);
}

export function validateStoredSession(raw: unknown): StoredSession {
  if (!raw || typeof raw !== "object") {
    throw new ClientSafeError(500, "invalid_state_session", "Stored session is invalid.");
  }
  const session = raw as Record<string, unknown>;
  const sessionId = stringField(session.sessionId, "sessionId");
  const name = optionalSessionName(session.name);
  const pinned = session.pinned === true;
  const projectRoot = stringField(session.projectRoot, "projectRoot");
  const workspace = validateStoredWorkspace(session.workspace, projectRoot);
  const status = statusField(session.status);
  const settings = validateSessionSettings(session.settings);
  const mode = validateCopilotMode(session.mode);
  const runtime = validateAgentRuntime(session.runtime);
  const createdAt = stringField(session.createdAt, "createdAt");
  const updatedAt = stringField(session.updatedAt, "updatedAt");
  if (!Array.isArray(session.events)) {
    throw new ClientSafeError(500, "invalid_state_events", "Stored events are invalid.");
  }
  const events = session.events.map(validateEvent);
  const acpSessionId = typeof session.acpSessionId === "string" && session.acpSessionId ? session.acpSessionId : undefined;
  const runtimeSessionIds = validateRuntimeSessionIds(session.runtimeSessionIds, acpSessionId);
  const contextTransferPending = session.contextTransferPending === true;
  const memory = validateSessionMemory(session.memory, events);
  const promptQueue = Array.isArray(session.promptQueue)
    ? session.promptQueue.slice(-MAX_QUEUED_PROMPTS_PER_SESSION).map(validateQueuedPrompt)
    : [];
  return {
    sessionId,
    name,
    pinned,
    projectRoot,
    workspace,
    status,
    settings,
    mode,
    runtime,
    runtimeSessionIds,
    createdAt,
    updatedAt,
    events,
    acpSessionId,
    contextTransferPending,
    memory,
    promptQueue,
  };
}

function validateRuntimeSessionIds(
  value: unknown,
  legacyCopilotSessionId?: string,
): Partial<Record<AgentRuntime, string>> {
  const result: Partial<Record<AgentRuntime, string>> = {};
  if (value !== undefined) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new ClientSafeError(500, "invalid_runtime_session_ids", "Stored agent session ids are invalid.");
    }
    const source = value as Record<string, unknown>;
    for (const option of AGENT_RUNTIME_OPTIONS) {
      const runtime = option.id;
      const id = source[runtime];
      if (id === undefined) continue;
      if (typeof id !== "string" || !id.trim() || id.length > 512) {
        throw new ClientSafeError(500, "invalid_runtime_session_ids", "Stored agent session ids are invalid.");
      }
      result[runtime] = id;
    }
  }
  if (!result.copilot && legacyCopilotSessionId) result.copilot = legacyCopilotSessionId;
  return result;
}

function validateStoredWorkspace(value: unknown, projectRoot: string): SessionWorkspace {
  if (value === undefined) {
    return {
      strategy: "direct",
      sourceRoot: projectRoot,
      workingRoot: projectRoot,
      managed: false,
    };
  }
  if (!value || typeof value !== "object") {
    throw new ClientSafeError(500, "invalid_stored_workspace", "Stored workspace metadata is invalid.");
  }
  const workspace = value as Record<string, unknown>;
  if (workspace.strategy !== "direct" && workspace.strategy !== "worktree") {
    throw new ClientSafeError(500, "invalid_stored_workspace", "Stored workspace strategy is invalid.");
  }
  if (typeof workspace.managed !== "boolean") {
    throw new ClientSafeError(500, "invalid_stored_workspace", "Stored workspace ownership is invalid.");
  }
  const optional = (field: string): string | undefined => {
    const item = workspace[field];
    if (item === undefined) return undefined;
    return stringField(item, `workspace.${field}`);
  };
  return {
    strategy: workspace.strategy,
    sourceRoot: stringField(workspace.sourceRoot, "workspace.sourceRoot"),
    workingRoot: stringField(workspace.workingRoot, "workspace.workingRoot"),
    managed: workspace.managed,
    repositoryRoot: optional("repositoryRoot"),
    worktreeRoot: optional("worktreeRoot"),
    relativePath: optional("relativePath"),
    branch: optional("branch"),
    baseBranch: optional("baseBranch"),
    baseCommit: optional("baseCommit"),
    sourceDirty: workspace.sourceDirty === true,
    createdAt: optional("createdAt"),
    removedAt: optional("removedAt"),
  };
}

function optionalSessionName(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value.trim() || value.length > 80 || /[\u0000-\u001f\u007f]/.test(value)) {
    throw new ClientSafeError(500, "invalid_session_name", "Stored session name is invalid.");
  }
  return value.trim().replace(/\s+/g, " ");
}

function validateQueuedPrompt(raw: unknown): QueuedPrompt {
  if (!raw || typeof raw !== "object") {
    throw new ClientSafeError(500, "invalid_prompt_queue", "Stored prompt queue is invalid.");
  }
  const queued = raw as Record<string, unknown>;
  const text = stringField(queued.text, "promptQueue.text");
  if (text.length > 50_000) {
    throw new ClientSafeError(500, "invalid_prompt_queue", "Stored queued message is too large.");
  }
  return {
    queueId: stringField(queued.queueId, "promptQueue.queueId"),
    text,
    mode: validateCopilotMode(queued.mode),
    createdAt: stringField(queued.createdAt, "promptQueue.createdAt"),
  };
}

function validateEvent(raw: unknown): DeskEvent {
  if (!raw || typeof raw !== "object") {
    throw new ClientSafeError(500, "invalid_state_event", "Stored event is invalid.");
  }
  const event = raw as Record<string, unknown>;
  if (!Number.isSafeInteger(event.seq) || Number(event.seq) <= 0) {
    throw new ClientSafeError(500, "invalid_state_event", "Stored event sequence is invalid.");
  }
  return {
    seq: Number(event.seq),
    sessionId: stringField(event.sessionId, "event.sessionId"),
    emittedAt: stringField(event.emittedAt, "event.emittedAt"),
    type: stringField(event.type, "event.type"),
    payload: event.payload,
  };
}

function stringField(value: unknown, field: string): string {
  if (typeof value !== "string" || !value) {
    throw new ClientSafeError(500, "invalid_state_field", `Stored ${field} is invalid.`);
  }
  return value;
}

function statusField(value: unknown): DeskSessionStatus {
  if (
    value === "starting" ||
    value === "connected" ||
    value === "streaming" ||
    value === "waiting_for_approval" ||
    value === "reconnecting" ||
    value === "stopped" ||
    value === "completed" ||
    value === "failed"
  ) {
    return value;
  }
  throw new ClientSafeError(500, "invalid_state_status", "Stored session status is invalid.");
}

function openSqliteDatabase(databaseFile: string): DatabaseSync {
  let database: DatabaseSync | undefined;
  try {
    database = new DatabaseSync(databaseFile);
    database.exec("PRAGMA quick_check");
    return database;
  } catch {
    try {
      database?.close();
    } catch {
      // The failed handle may already be closed.
    }
    quarantineSqliteFiles(databaseFile);
    return new DatabaseSync(databaseFile);
  }
}

function openPrivateSqliteDatabase(databaseFile: string): DatabaseSync {
  const previousUmask = process.umask(0o077);
  try {
    const database = openSqliteDatabase(databaseFile);
    initializeSqliteSchema(database);
    secureSqliteFiles(databaseFile);
    return database;
  } finally {
    process.umask(previousUmask);
  }
}

function initializeSqliteSchema(database: DatabaseSync): void {
  database.exec("PRAGMA journal_mode = WAL");
  database.exec("PRAGMA synchronous = NORMAL");
  database.exec("PRAGMA busy_timeout = 5000");
  const version = database.prepare("PRAGMA user_version").get() as unknown as { user_version: number };
  if (Number(version.user_version) > SQLITE_SCHEMA_VERSION) {
    throw new ClientSafeError(500, "database_schema_too_new", "Desk database schema is newer than this server supports.");
  }
  database.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_id TEXT PRIMARY KEY,
      updated_at TEXT NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS sessions_updated_at_idx ON sessions(updated_at DESC);
    CREATE TABLE IF NOT EXISTS events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      emitted_at TEXT NOT NULL,
      type TEXT NOT NULL,
      event_json TEXT NOT NULL,
      PRIMARY KEY(session_id, seq)
    );
    CREATE INDEX IF NOT EXISTS events_session_seq_idx ON events(session_id, seq DESC);
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      endpoint TEXT PRIMARY KEY,
      expiration_time INTEGER,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      github_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS push_subscriptions_github_idx ON push_subscriptions(github_id, updated_at DESC);
    CREATE TABLE IF NOT EXISTS project_memory (
      memory_id TEXT PRIMARY KEY,
      project_root TEXT NOT NULL,
      text TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS project_memory_root_idx ON project_memory(project_root, updated_at DESC);
    PRAGMA user_version = ${SQLITE_SCHEMA_VERSION};
  `);
}

function quarantineSqliteFiles(databaseFile: string): void {
  const suffix = `.corrupt-${Date.now()}`;
  for (const candidate of [databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]) {
    try {
      if (!fs.existsSync(candidate)) continue;
      fs.renameSync(candidate, `${candidate}${suffix}`);
      fs.chmodSync(`${candidate}${suffix}`, 0o600);
    } catch {
      // Startup continues with a fresh database if quarantine is partially unavailable.
    }
  }
}

function secureSqliteFiles(databaseFile: string): void {
  for (const candidate of [databaseFile, `${databaseFile}-wal`, `${databaseFile}-shm`]) {
    if (fs.existsSync(candidate)) fs.chmodSync(candidate, 0o600);
  }
}
