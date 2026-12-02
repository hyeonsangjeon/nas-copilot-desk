import type { DeskEvent, DeskSessionStatus } from "@nas-copilot-desk/core";

export interface SessionNotice {
  tone: "info" | "warning";
  message: string;
}

export interface TurnStatusPresentation {
  tone: "active" | "attention" | "ready" | "idle" | "error";
  label: string;
  detail: string;
}

export function activeActivityLabel(status: DeskSessionStatus, agentName = "Copilot"): string | undefined {
  if (status === "starting" || status === "connected") return `Starting ${agentName}`;
  if (status === "streaming") return "Thinking";
  if (status === "waiting_for_approval") return "Waiting for approval";
  return undefined;
}

export function isActiveStatus(status: DeskSessionStatus): boolean {
  return Boolean(activeActivityLabel(status));
}

export function turnStatusPresentation(
  status: DeskSessionStatus,
  promptActive: boolean,
  queuedCount: number,
  agentName = "Copilot",
): TurnStatusPresentation {
  const queueDetail = queuedCount > 0 ? ` · ${queuedCount} queued` : "";
  if (status === "waiting_for_approval") {
    return { tone: "attention", label: "Needs your choice", detail: `${agentName} is waiting for a selection${queueDetail}.` };
  }
  if (status === "starting" || status === "connected" && promptActive) {
    return { tone: "active", label: `Starting ${agentName}`, detail: `Preparing this turn${queueDetail}.` };
  }
  if (status === "streaming" || promptActive) {
    return { tone: "active", label: "Working", detail: `You can keep sending messages to the queue${queueDetail}.` };
  }
  if (status === "completed") {
    return { tone: "ready", label: "Completed", detail: `Ready for your next message${queueDetail}.` };
  }
  if (status === "connected") {
    return { tone: "ready", label: "Ready", detail: `${agentName} is connected${queueDetail}.` };
  }
  if (status === "reconnecting") {
    return { tone: "active", label: "Reconnecting", detail: `Restoring the ACP connection${queueDetail}.` };
  }
  if (status === "failed") {
    return { tone: "error", label: "Failed", detail: `This turn needs attention${queueDetail}.` };
  }
  return { tone: "idle", label: "Stopped", detail: `Send a message to continue${queueDetail}.` };
}

export function terminalSessionNotice(events: DeskEvent[], agentName = "Copilot"): SessionNotice | undefined {
  const event = [...events].reverse().find((item) => item.type === "session.status");
  const payload = event?.payload as { reason?: string; status?: DeskSessionStatus } | undefined;
  if (payload?.reason === "prompt_timeout") {
    return {
      tone: "warning",
      message: `${agentName} timed out before replying. Try lower reasoning or turn off Long context.`,
    };
  }
  if (payload?.status === "stopped" && payload.reason === "cancelled") {
    return { tone: "info", message: "Turn stopped." };
  }
  return undefined;
}
