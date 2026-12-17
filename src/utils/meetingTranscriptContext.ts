const DEFAULT_TRANSCRIPT_CONTEXT_CHAR_LIMIT = 24_000;
const COMMITMENT_CUES = [
  "i'll",
  "i will",
  "we'll",
  "we will",
  "follow up",
  "follow-up",
  "next step",
  "action item",
  "send you",
  "share with",
  "get you",
  "circle back",
  "introduce you",
  "connect you",
  "schedule",
  "by friday",
  "by monday",
  "promise",
];

type TranscriptTurnForContext = {
  speaker?: string | null;
  content?: string | null;
};

export function extractSessionIdFromViewContext(
  viewContext: string,
): string | null {
  const match = viewContext.match(/session\s*\(ID:\s*([^)]+?)\s*\)/i);
  return match?.[1]?.trim() || null;
}

/**
 * Keep both ends of long transcripts. Commitments and next steps are commonly
 * stated during meeting wrap-up, so retaining only the beginning hides the
 * exact details the agent is most often asked to find.
 */
export function excerptTranscriptForContext(
  transcript: string,
  maxChars = DEFAULT_TRANSCRIPT_CONTEXT_CHAR_LIMIT,
): string {
  const chars = Array.from(transcript);
  if (chars.length <= maxChars) return transcript;

  const headChars = Math.floor(maxChars / 4);
  const tailChars = Math.floor(maxChars / 2);
  const momentBudget = maxChars - headChars - tailChars;
  const notableMoments: string[] = [];
  let notableMomentChars = 0;
  for (const rawLine of transcript.split("\n")) {
    const line = rawLine.trim();
    if (!line || !COMMITMENT_CUES.some((cue) => line.toLowerCase().includes(cue))) {
      continue;
    }
    const snippet = Array.from(line).slice(0, 800).join("");
    if (notableMomentChars + snippet.length > momentBudget) break;
    notableMoments.push(snippet);
    notableMomentChars += snippet.length + 1;
  }

  const middle = notableMoments.length > 0
    ? `\n... (middle abbreviated) ...\n\nPotential commitments and next steps from across the meeting:\n${notableMoments.join("\n")}\n\n... (meeting ending follows) ...\n`
    : "\n... (middle of transcript omitted; meeting ending preserved) ...\n";
  return [
    chars.slice(0, headChars).join(""),
    middle,
    chars.slice(chars.length - tailChars).join(""),
  ].join("");
}

export function formatTranscriptForContext(
  turns: TranscriptTurnForContext[],
  maxChars = DEFAULT_TRANSCRIPT_CONTEXT_CHAR_LIMIT,
): string {
  const transcript = turns
    .map((turn) => {
      const content = turn.content?.trim() ?? "";
      const speaker = turn.speaker?.trim() ?? "";
      return speaker ? `[${speaker}]: ${content}` : content;
    })
    .filter(Boolean)
    .join("\n");

  return excerptTranscriptForContext(transcript, maxChars);
}
