export interface SpeechTranscriptCandidate {
  transcript: string;
  isFinal: boolean;
}

export function composeSpeechPrompt(
  basePrompt: string,
  candidates: SpeechTranscriptCandidate[],
): string {
  const spoken = mergeSpeechCandidates(candidates.map((candidate) => candidate.transcript));
  const base = basePrompt.trimEnd();
  if (!spoken) return base;
  return `${base}${base ? " " : ""}${spoken}`;
}

export function mergeSpeechCandidates(candidates: string[]): string {
  let merged = "";

  for (const rawCandidate of candidates) {
    const candidate = normalizeTranscript(rawCandidate);
    if (!candidate) continue;
    if (!merged) {
      merged = candidate;
      continue;
    }

    const mergedKey = comparisonKey(merged);
    const candidateKey = comparisonKey(candidate);
    if (candidateKey === mergedKey || mergedKey.includes(candidateKey)) continue;

    // Some Android engines emit increasingly complete versions of the same
    // utterance as separate results. Keep the most complete version once.
    if (candidateKey.includes(mergedKey)) {
      merged = candidate;
      continue;
    }

    const overlap = suffixPrefixOverlap(merged, candidate);
    merged = overlap > 0
      ? `${merged}${candidate.slice(overlap)}`
      : `${merged} ${candidate}`;
  }

  return merged;
}

function normalizeTranscript(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function comparisonKey(value: string): string {
  return value.replace(/\s+/g, "").toLocaleLowerCase();
}

function suffixPrefixOverlap(left: string, right: string): number {
  const maximum = Math.min(left.length, right.length);
  for (let length = maximum; length >= 2; length -= 1) {
    if (left.slice(-length).toLocaleLowerCase() === right.slice(0, length).toLocaleLowerCase()) {
      return length;
    }
  }
  return 0;
}
