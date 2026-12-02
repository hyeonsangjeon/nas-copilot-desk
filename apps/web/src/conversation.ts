import type { AgentRuntime, DeskEvent } from "@nas-copilot-desk/core";
import { runtimeShortLabel } from "./runtimeUi.js";

export interface ConversationProjection {
  messages: ConversationMessage[];
  activities: ConversationActivity[];
  turns: ConversationTurn[];
}

export interface ConversationTurn {
  id: string;
  turnIndex: number;
  messages: ConversationMessage[];
  activities: ConversationActivity[];
}

export type ConversationMessage =
  | {
      id: string;
      role: "user";
      text: string;
      eventSeq: number;
      turnIndex: number;
    }
  | {
      id: string;
      role: "assistant";
      text: string;
      streaming: boolean;
      eventSeq: number;
      turnIndex: number;
      messageId?: string;
    };

export interface ConversationActivity {
  id: string;
  type: "tool" | "approval" | "plan" | "files" | "memory" | "handoff";
  title: string;
  detail?: string;
  status?: string;
  details?: Array<{ label: string; value: string }>;
  output?: string[];
  eventSeq: number;
  turnIndex: number;
  approvalId?: string;
}

export function projectConversation(events: DeskEvent[]): ConversationProjection {
  const messages: ConversationMessage[] = [];
  const activities: ConversationActivity[] = [];
  const assistantByMessageId = new Map<string, Extract<ConversationMessage, { role: "assistant" }>>();
  const toolActivities = new Map<string, ConversationActivity>();
  const approvalActivities = new Map<string, ConversationActivity>();
  let openMemoryActivity: ConversationActivity | undefined;
  let openAssistant: Extract<ConversationMessage, { role: "assistant" }> | undefined;
  let turnIndex = 0;

  for (const event of events) {
    const payload = event.payload as Record<string, unknown>;
    switch (event.type) {
      case "timeline.user_message":
        if (openAssistant) openAssistant.streaming = false;
        openAssistant = undefined;
        assistantByMessageId.clear();
        turnIndex += 1;
        messages.push({
          id: `user-${event.seq}`,
          role: "user",
          text: stringPayload(payload.text),
          eventSeq: event.seq,
          turnIndex,
        });
        break;
      case "timeline.agent_text_delta": {
        const messageId = typeof payload.messageId === "string" && payload.messageId ? payload.messageId : undefined;
        let assistant = (messageId ? assistantByMessageId.get(messageId) : undefined) ?? openAssistant;
        if (!assistant) {
          assistant = {
            id: messageId ? `assistant-${turnIndex}-${messageId}-${event.seq}` : `assistant-${turnIndex || "initial"}-${event.seq}`,
            role: "assistant",
            text: "",
            streaming: true,
            eventSeq: event.seq,
            turnIndex,
            messageId,
          };
          messages.push(assistant);
        }
        if (messageId) assistantByMessageId.set(messageId, assistant);
        assistant.text += stringPayload(payload.text);
        assistant.streaming = true;
        openAssistant = assistant;
        break;
      }
      case "timeline.agent_text_done":
        if (openAssistant) openAssistant.streaming = false;
        openAssistant = undefined;
        break;
      case "tool.started":
        upsertToolActivity(activities, toolActivities, event.seq, turnIndex, payload, false);
        break;
      case "tool.completed":
        upsertToolActivity(activities, toolActivities, event.seq, turnIndex, payload, true);
        break;
      case "tool.output_delta": {
        const toolCallId = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined;
        const tool = toolCallId ? toolActivities.get(toolCallId) : undefined;
        const text = stringPayload(payload.text).trim();
        if (tool && text) {
          tool.output = [...(tool.output ?? []), text].slice(-4);
          tool.eventSeq = event.seq;
        }
        break;
      }
      case "approval.requested":
        upsertApprovalActivity(activities, approvalActivities, event.seq, turnIndex, payload, "pending");
        break;
      case "approval.resolved":
        upsertApprovalActivity(activities, approvalActivities, event.seq, turnIndex, payload, stringPayload(payload.status, "resolved"));
        break;
      case "plan.updated":
        activities.push({
          id: `plan-${event.seq}`,
          type: "plan",
          title: "Plan updated",
          detail: Array.isArray(payload.entries) ? countLabel(payload.entries.length, "item") : undefined,
          details: Array.isArray(payload.entries)
            ? payload.entries.map((entry, index) => ({
                label: `Item ${index + 1}`,
                value: typeof entry === "object" && entry && "title" in entry ? stringPayload((entry as { title?: unknown }).title, "Plan item") : "Plan item",
              }))
            : undefined,
          eventSeq: event.seq,
          turnIndex,
        });
        break;
      case "files.changed":
        activities.push({
          id: `files-${event.seq}`,
          type: "files",
          title: "Files changed",
          detail: Array.isArray(payload.files) ? countLabel(payload.files.length, "file") : undefined,
          details: Array.isArray(payload.files)
            ? payload.files.map((file, index) => {
                const item = file as { path?: unknown; status?: unknown };
                return { label: stringPayload(item.status, `File ${index + 1}`), value: stringPayload(item.path, "unknown") };
              })
            : undefined,
          eventSeq: event.seq,
          turnIndex,
        });
        break;
      case "session.runtime_changed": {
        const from = runtimeLabel(payload.from);
        const to = runtimeLabel(payload.to);
        const contextTransfer = stringPayload(payload.contextTransfer);
        activities.push({
          id: `handoff-${event.seq}`,
          type: "handoff",
          title: "Agent handoff",
          detail: `${from} -> ${to}`,
          status: "ready",
          details: [{
            label: "Continuity",
            value: contextTransfer === "bounded_memory"
              ? "Recent conversation, plan, changed files, and project memory will be supplied on the next turn."
              : "The new agent will continue in the same working directory.",
          }],
          eventSeq: event.seq,
          turnIndex,
        });
        break;
      }
      case "memory.fallback_used": {
        const retainedTurns = numberPayload(payload.retainedTurns);
        const recentFiles = numberPayload(payload.recentFiles);
        activities.push({
          id: `memory-fallback-${event.seq}`,
          type: "memory",
          title: "Session memory restored",
          detail: `${countLabel(retainedTurns, "turn")} · ${countLabel(recentFiles, "file")}`,
          status: "completed",
          details: [
            { label: "Recovery", value: "Bounded Desk memory was supplied after ACP resume was unavailable." },
          ],
          eventSeq: event.seq,
          turnIndex,
        });
        break;
      }
      case "memory.compaction_started": {
        const focus = stringPayload(payload.focus);
        const runtime = runtimeLabel(payload.runtime);
        openMemoryActivity = {
          id: `memory-compact-${event.seq}`,
          type: "memory",
          title: "Compacting context",
          detail: focus || `${runtime} native compaction`,
          status: "in_progress",
          details: focus ? [{ label: "Focus", value: focus }] : undefined,
          eventSeq: event.seq,
          turnIndex,
        };
        activities.push(openMemoryActivity);
        break;
      }
      case "memory.compacted": {
        const activity: ConversationActivity = openMemoryActivity ?? {
          id: `memory-compact-${event.seq}`,
          type: "memory",
          title: "Context compacted",
          eventSeq: event.seq,
          turnIndex,
        };
        if (!openMemoryActivity) activities.push(activity);
        activity.title = "Context compacted";
        activity.detail = `${runtimeLabel(payload.runtime)} native compaction`;
        activity.status = "completed";
        activity.details = [
          { label: "Manual compactions", value: String(numberPayload(payload.compactionCount)) },
          { label: "Completed", value: stringPayload(payload.compactedAt, "now") },
        ];
        activity.eventSeq = event.seq;
        openMemoryActivity = undefined;
        break;
      }
      case "memory.compaction_failed": {
        const activity: ConversationActivity = openMemoryActivity ?? {
          id: `memory-compact-${event.seq}`,
          type: "memory",
          title: "Context compaction failed",
          eventSeq: event.seq,
          turnIndex,
        };
        if (!openMemoryActivity) activities.push(activity);
        activity.title = "Context compaction failed";
        activity.status = "failed";
        activity.eventSeq = event.seq;
        openMemoryActivity = undefined;
        break;
      }
      default:
        break;
    }
  }

  const sortedActivities = [...activities].sort((left, right) => left.eventSeq - right.eventSeq);
  return {
    messages,
    activities: sortedActivities,
    turns: projectTurns(messages, sortedActivities),
  };
}

function runtimeLabel(value: unknown): string {
  if (
    value === "copilot"
    || value === "claude"
    || value === "codex"
    || value === "byok-openai"
    || value === "byok-anthropic"
    || value === "ollama"
    || value === "mlx"
  ) {
    return runtimeShortLabel(value as AgentRuntime);
  }
  return "Copilot";
}

function projectTurns(messages: ConversationMessage[], activities: ConversationActivity[]): ConversationTurn[] {
  const turns = new Map<number, ConversationTurn>();
  const getTurn = (turnIndex: number): ConversationTurn => {
    const existing = turns.get(turnIndex);
    if (existing) return existing;
    const turn: ConversationTurn = {
      id: turnIndex === 0 ? "turn-initial" : `turn-${turnIndex}`,
      turnIndex,
      messages: [],
      activities: [],
    };
    turns.set(turnIndex, turn);
    return turn;
  };

  for (const message of messages) getTurn(message.turnIndex).messages.push(message);
  for (const activity of activities) getTurn(activity.turnIndex).activities.push(activity);
  return [...turns.values()].sort((left, right) => left.turnIndex - right.turnIndex);
}

function upsertToolActivity(
  activities: ConversationActivity[],
  toolActivities: Map<string, ConversationActivity>,
  eventSeq: number,
  turnIndex: number,
  payload: Record<string, unknown>,
  completed: boolean,
): void {
  const key = typeof payload.toolCallId === "string" && payload.toolCallId ? payload.toolCallId : `seq-${eventSeq}`;
  const existing = toolActivities.get(key);
  if (existing) {
    existing.title = stringPayload(payload.title, existing.title);
    existing.detail = stringPayload(payload.path ?? payload.kind, existing.detail ?? "");
    existing.status = stringPayload(payload.status, completed ? "completed" : existing.status);
    existing.details = toolDetails(payload, existing.details);
    existing.eventSeq = eventSeq;
    return;
  }
  const activity: ConversationActivity = {
    id: `tool-${key}`,
    type: "tool",
    title: stringPayload(payload.title ?? payload.toolCallId, completed ? "Tool completed" : "Tool call"),
    detail: stringPayload(payload.path ?? payload.kind),
    status: stringPayload(payload.status, completed ? "completed" : "in progress"),
    details: toolDetails(payload),
    eventSeq,
    turnIndex,
  };
  toolActivities.set(key, activity);
  activities.push(activity);
}

function upsertApprovalActivity(
  activities: ConversationActivity[],
  approvalActivities: Map<string, ConversationActivity>,
  eventSeq: number,
  turnIndex: number,
  payload: Record<string, unknown>,
  status: string,
): void {
  const approvalId = typeof payload.approvalId === "string" && payload.approvalId ? payload.approvalId : `seq-${eventSeq}`;
  const existing = approvalActivities.get(approvalId);
  if (existing) {
    existing.title = stringPayload(payload.title, existing.title);
    existing.detail = stringPayload(payload.command ?? payload.cwd, existing.detail ?? "");
    existing.status = status;
    existing.details = approvalDetails(payload, existing.details);
    existing.eventSeq = eventSeq;
    return;
  }
  const activity: ConversationActivity = {
    id: `approval-${approvalId}`,
    type: "approval",
    title: stringPayload(payload.title, "Permission request"),
    detail: stringPayload(payload.command ?? payload.cwd),
    status,
    approvalId,
    details: approvalDetails(payload),
    eventSeq,
    turnIndex,
  };
  approvalActivities.set(approvalId, activity);
  activities.push(activity);
}

function toolDetails(payload: Record<string, unknown>, fallback: Array<{ label: string; value: string }> = []): Array<{ label: string; value: string }> {
  const details = [...fallback];
  upsertDetail(details, "Kind", payload.kind);
  upsertDetail(details, "Path", payload.path);
  upsertDetail(details, "Tool call", payload.toolCallId);
  return details;
}

function approvalDetails(payload: Record<string, unknown>, fallback: Array<{ label: string; value: string }> = []): Array<{ label: string; value: string }> {
  const details = [...fallback];
  upsertDetail(details, "Category", payload.riskLabel);
  upsertDetail(details, "Command", payload.command);
  upsertDetail(details, "Working directory", payload.cwd);
  upsertDetail(details, "Risk", payload.risk);
  return details;
}

function upsertDetail(details: Array<{ label: string; value: string }>, label: string, value: unknown): void {
  const text = stringPayload(value);
  if (!text) return;
  const existing = details.find((detail) => detail.label === label);
  if (existing) existing.value = text;
  else details.push({ label, value: text });
}

function stringPayload(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function numberPayload(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function countLabel(count: number, singular: string): string {
  return `${count} ${singular}${count === 1 ? "" : "s"}`;
}
