import type { ConversationProjection } from "./conversation.js";
import type { SessionSnapshot } from "./types.js";

export interface SessionExportContext {
  title: string;
  projectLabel: string;
  modelLabel: string;
  session: SessionSnapshot;
  conversation: ConversationProjection;
}

export function createSessionMarkdown(context: SessionExportContext): string {
  const { conversation, modelLabel, projectLabel, session, title } = context;
  const lines = [
    `# ${title}`,
    "",
    `- Project: ${projectLabel}`,
    `- Working directory: \`${session.projectRoot}\``,
    `- Model: ${modelLabel}`,
    `- Mode: ${session.mode}`,
    `- Status: ${session.status}`,
    `- Created: ${session.createdAt}`,
    `- Updated: ${session.updatedAt}`,
    `- Session: \`${session.sessionId}\``,
    "",
    "## Conversation",
  ];

  for (const turn of conversation.turns) {
    if (turn.turnIndex > 0) lines.push("", `### Turn ${turn.turnIndex}`);
    for (const message of turn.messages) {
      lines.push("", `#### ${message.role === "user" ? "You" : "Copilot"}`, "", message.text.trim() || "_(empty)_");
    }
    if (turn.activities.length > 0) {
      lines.push("", "#### Work log", "");
      for (const activity of turn.activities) {
        const status = activity.status ? ` [${activity.status.replaceAll("_", " ")}]` : "";
        const detail = activity.detail ? `: ${activity.detail}` : "";
        lines.push(`- ${activity.title}${status}${detail}`);
      }
    }
  }

  return `${lines.join("\n").trim()}\n`;
}

export function sessionExportFilename(title: string, updatedAt: string): string {
  const safeTitle = title
    .normalize("NFKC")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 64) || "copilot-session";
  const date = Number.isNaN(Date.parse(updatedAt)) ? "export" : new Date(updatedAt).toISOString().slice(0, 10);
  return `${safeTitle}-${date}.md`;
}
