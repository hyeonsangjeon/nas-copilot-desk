import type { ConversationTurn } from "./conversation.js";

export type SessionSearchKind = "user" | "assistant" | "activity";

export interface SessionSearchEntry {
  targetId: string;
  kind: SessionSearchKind;
  title: string;
  text: string;
  eventSeq: number;
}

export interface SessionSearchResult extends SessionSearchEntry {
  snippet: string;
}

const MAX_ACTIVITY_RESULTS_PER_TURN = 12;

export function buildSessionSearchIndex(turns: ConversationTurn[]): SessionSearchEntry[] {
  const entries: SessionSearchEntry[] = [];
  for (const turn of turns) {
    for (const message of turn.messages) {
      entries.push({
        targetId: message.id,
        kind: message.role,
        title: message.role === "user" ? "You" : "Copilot",
        text: message.text,
        eventSeq: message.eventSeq,
      });
    }
    for (const activity of turn.activities.slice(-MAX_ACTIVITY_RESULTS_PER_TURN)) {
      const details = activity.details?.map((item) => `${item.label}: ${item.value}`) ?? [];
      entries.push({
        targetId: activity.id,
        kind: "activity",
        title: activity.title,
        text: [activity.detail, ...details, ...(activity.output ?? [])].filter(Boolean).join("\n"),
        eventSeq: activity.eventSeq,
      });
    }
  }
  return entries.sort((left, right) => left.eventSeq - right.eventSeq);
}

export function searchSessionEntries(
  entries: SessionSearchEntry[],
  query: string,
  limit = 60,
): SessionSearchResult[] {
  const normalizedQuery = normalize(query);
  if (!normalizedQuery) return [];
  return entries
    .map((entry) => {
      const haystack = normalize(`${entry.title}\n${entry.text}`);
      const matchIndex = haystack.indexOf(normalizedQuery);
      return matchIndex < 0 ? undefined : {
        ...entry,
        snippet: createSnippet(entry.text || entry.title, query),
      };
    })
    .filter((entry): entry is SessionSearchResult => Boolean(entry))
    .slice(-limit)
    .reverse();
}

function createSnippet(text: string, query: string): string {
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return "Matching work log entry";
  const normalizedText = normalize(compact);
  const matchIndex = normalizedText.indexOf(normalize(query));
  const start = Math.max(0, matchIndex - 48);
  const end = Math.min(compact.length, Math.max(matchIndex + query.length + 72, start + 120));
  return `${start > 0 ? "..." : ""}${compact.slice(start, end)}${end < compact.length ? "..." : ""}`;
}

function normalize(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().trim();
}
