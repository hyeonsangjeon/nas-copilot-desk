import type { QueuedPrompt } from "@nas-copilot-desk/core";
import type { SessionActivitySnapshot } from "./types.js";

export type InboxSendIntent = "send" | "queue" | "steer";
export type InboxSessionState = "busy" | "resume" | "ready";

const ACTIVE_STATUSES = new Set([
  "starting",
  "streaming",
  "waiting_for_approval",
  "reconnecting",
]);

export function inboxSessionState(session: SessionActivitySnapshot): InboxSessionState {
  if (session.promptActive || ACTIVE_STATUSES.has(session.status)) return "busy";
  if (session.status === "failed" || session.status === "stopped") return "resume";
  return "ready";
}

export function addedQueuedPrompt(before: QueuedPrompt[], after: QueuedPrompt[]): QueuedPrompt | undefined {
  const existing = new Set(before.map((item) => item.queueId));
  return [...after].reverse().find((item) => !existing.has(item.queueId));
}

export function inboxSendLabel(state: InboxSessionState): string {
  if (state === "busy") return "Queue";
  if (state === "resume") return "Resume";
  return "Send now";
}
