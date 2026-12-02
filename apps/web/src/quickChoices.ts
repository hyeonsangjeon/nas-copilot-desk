export interface QuickChoice {
  id: string;
  label: string;
  response: string;
}

const QUESTION_SIGNAL = /(?:\?|선택|고르|골라|어느|어떤|원하|알려\s*주|which|choose|select|would you like)/i;

export function extractQuickChoices(text: string): QuickChoice[] {
  const lines = text.split(/\r?\n/);
  const candidates: Array<{ index: number; number: string; label: string }> = [];
  for (let index = 0; index < lines.length; index += 1) {
    const match = lines[index].match(/^\s*(\d{1,2})[.)]\s+(.{1,140}?)\s*$/);
    if (!match) continue;
    candidates.push({ index, number: match[1], label: cleanLabel(match[2]) });
  }
  if (candidates.length < 2 || candidates.length > 6) return [];

  const first = candidates[0].index;
  const last = candidates.at(-1)?.index ?? first;
  const contiguous = candidates.every((candidate, index) => index === 0 || candidate.index - candidates[index - 1].index <= 2);
  if (!contiguous) return [];
  const context = [...lines.slice(Math.max(0, first - 4), first), ...lines.slice(last + 1, last + 4)].join(" ");
  if (!QUESTION_SIGNAL.test(context)) return [];

  return candidates.map((candidate) => ({
    id: `${candidate.number}-${candidate.index}`,
    label: candidate.label,
    response: `선택: ${candidate.number}. ${candidate.label}`,
  }));
}

function cleanLabel(label: string): string {
  return label
    .replace(/^\*\*(.+)\*\*$/, "$1")
    .replace(/\s+/g, " ")
    .trim();
}
