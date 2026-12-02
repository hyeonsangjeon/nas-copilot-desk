import type { SessionActivitySnapshot } from "./types.js";
import { extractQuickChoices } from "./quickChoices.js";

const DRAFTS_KEY = "nas-copilot-desk:drafts:v1";
const PREFERENCES_KEY = "nas-copilot-desk:mobile-preferences:v1";
const SEEN_KEY = "nas-copilot-desk:session-seen:v1";
const MAX_STORED_DRAFTS = 30;
const MAX_SEEN_SESSIONS = 200;

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface MobilePreferences {
  notifications: boolean;
  keepAwake: boolean;
}

interface StoredDraft {
  text: string;
  updatedAt: string;
}

export interface AttentionGroups {
  needsYou: SessionActivitySnapshot[];
  working: SessionActivitySnapshot[];
  recentlyDone: SessionActivitySnapshot[];
  unreadCount: number;
}

export interface SessionNotification {
  sessionId: string;
  kind: "approval" | "completed" | "failed";
  title: string;
  body: string;
}

export const DEFAULT_MOBILE_PREFERENCES: MobilePreferences = {
  notifications: false,
  keepAwake: false,
};

export function readDraft(storage: StorageLike | undefined, scope: string): string {
  if (!storage || !scope) return "";
  return readRecord<Record<string, StoredDraft>>(storage, DRAFTS_KEY)?.[scope]?.text ?? "";
}

export function writeDraft(storage: StorageLike | undefined, scope: string, text: string): void {
  if (!storage || !scope) return;
  const drafts = readRecord<Record<string, StoredDraft>>(storage, DRAFTS_KEY) ?? {};
  if (!text.trim()) {
    delete drafts[scope];
  } else {
    drafts[scope] = { text, updatedAt: new Date().toISOString() };
  }
  const bounded = Object.fromEntries(
    Object.entries(drafts)
      .sort(([, left], [, right]) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
      .slice(0, MAX_STORED_DRAFTS),
  );
  writeRecord(storage, DRAFTS_KEY, bounded);
}

export function readMobilePreferences(storage: StorageLike | undefined): MobilePreferences {
  const saved = storage ? readRecord<Partial<MobilePreferences>>(storage, PREFERENCES_KEY) : undefined;
  return {
    notifications: saved?.notifications === true,
    keepAwake: saved?.keepAwake === true,
  };
}

export function writeMobilePreferences(storage: StorageLike | undefined, preferences: MobilePreferences): void {
  if (storage) writeRecord(storage, PREFERENCES_KEY, preferences);
}

export function readSeenSessions(storage: StorageLike | undefined): Record<string, string> {
  return storage ? readRecord<Record<string, string>>(storage, SEEN_KEY) ?? {} : {};
}

export function markSessionSeen(
  storage: StorageLike | undefined,
  current: Record<string, string>,
  sessionId: string,
  updatedAt: string,
): Record<string, string> {
  const next = { ...current, [sessionId]: updatedAt };
  const bounded = Object.fromEntries(
    Object.entries(next)
      .sort(([, left], [, right]) => Date.parse(right) - Date.parse(left))
      .slice(0, MAX_SEEN_SESSIONS),
  );
  if (storage) writeRecord(storage, SEEN_KEY, bounded);
  return bounded;
}

export function markAllSessionsSeen(
  storage: StorageLike | undefined,
  sessions: SessionActivitySnapshot[],
): Record<string, string> {
  const next = Object.fromEntries(sessions.slice(0, MAX_SEEN_SESSIONS).map((session) => [session.sessionId, session.updatedAt]));
  if (storage) writeRecord(storage, SEEN_KEY, next);
  return next;
}

export function groupAttentionSessions(
  sessions: SessionActivitySnapshot[],
  seen: Record<string, string>,
  now = Date.now(),
): AttentionGroups {
  const sorted = [...sessions].sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt));
  const needsYou = sorted.filter((session) => (
    session.status === "waiting_for_approval"
    || session.status === "failed"
    || hasReplyChoices(session)
  ));
  const needsYouIds = new Set(needsYou.map((session) => session.sessionId));
  const working = sorted.filter((session) => (
    session.status !== "waiting_for_approval"
    && session.status !== "failed"
    && (session.promptActive || session.status === "streaming" || session.status === "starting" || session.status === "reconnecting")
  ));
  const recentCutoff = now - 24 * 60 * 60 * 1000;
  const recentlyDone = sorted.filter((session) => (
    (session.status === "completed" || session.status === "stopped")
    && !needsYouIds.has(session.sessionId)
    && Date.parse(session.updatedAt) >= recentCutoff
  )).slice(0, 12);
  const unreadCount = sorted.filter((session) => {
    if (session.status === "waiting_for_approval" || hasReplyChoices(session)) return true;
    if (session.status !== "failed" && session.status !== "completed") return false;
    return (Date.parse(seen[session.sessionId] ?? "") || 0) < Date.parse(session.updatedAt);
  }).length;
  return { needsYou, working, recentlyDone, unreadCount };
}

function hasReplyChoices(session: SessionActivitySnapshot): boolean {
  return session.status === "completed" && extractQuickChoices(session.latestAgentMessage ?? "").length > 1;
}

export function notificationForTransition(
  previous: SessionActivitySnapshot | undefined,
  next: SessionActivitySnapshot,
  label: string,
): SessionNotification | undefined {
  if (previous?.status === next.status) return undefined;
  if (next.status === "waiting_for_approval") {
    return { sessionId: next.sessionId, kind: "approval", title: "Copilot needs your choice", body: label };
  }
  if (next.status === "failed") {
    return { sessionId: next.sessionId, kind: "failed", title: "Copilot task failed", body: label };
  }
  if (next.status === "completed" && (previous?.promptActive || previous?.status === "streaming" || previous?.status === "starting")) {
    return { sessionId: next.sessionId, kind: "completed", title: "Copilot task completed", body: label };
  }
  return undefined;
}

function readRecord<T>(storage: StorageLike, key: string): T | undefined {
  try {
    const raw = storage.getItem(key);
    return raw ? JSON.parse(raw) as T : undefined;
  } catch {
    return undefined;
  }
}

function writeRecord(storage: StorageLike, key: string, value: unknown): void {
  try {
    storage.setItem(key, JSON.stringify(value));
  } catch {
    // Storage can be unavailable in private mode; the live session still works.
  }
}
