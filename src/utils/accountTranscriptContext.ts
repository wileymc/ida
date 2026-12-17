import { formatTranscriptForContext } from "./meetingTranscriptContext";
import { resolveSessionTitleFromFields } from "./sessionTitles";

type AccountMeeting = {
  id: string;
  account_id: string | null;
  title: string | null;
  calendar_event_summary: string | null;
  created_at: number;
};
type TranscriptTurn = { speaker: string; content: string; timestamp: number };

export function extractAccountIdFromViewContext(context: string): string | null {
  const match = context.match(/\baccount\s+id\s*:\s*([^\)\n,.;]+)/i)
    ?? context.match(/\baccount\s*\(\s*id\s*:\s*([^\)\n,.;]+)/i);
  return match?.[1]?.trim().replace(/^["'`]+|["'`]+$/g, "") || null;
}

/** Return attributed excerpts across linked meetings with explicit coverage. */
export async function buildAccountTranscriptContext(
  accountId: string,
  meetings: AccountMeeting[],
  readTranscript: (sessionId: string) => Promise<TranscriptTurn[]>,
  question: string,
): Promise<string> {
  const scopedMeetings = meetings.filter((meeting) => meeting.account_id === accountId)
    .sort((a, b) => b.created_at - a.created_at || a.id.localeCompare(b.id));
  const loaded: { meeting: AccountMeeting; turns: TranscriptTurn[] }[] = [];
  let failed = 0;
  let empty = 0;
  // Limit concurrent reads without limiting the account's searchable history.
  for (let offset = 0; offset < scopedMeetings.length; offset += 8) {
    const batch = scopedMeetings.slice(offset, offset + 8);
    const results = await Promise.allSettled(batch.map((meeting) => readTranscript(meeting.id)));
    results.forEach((result, index) => {
      if (result.status === "rejected") { failed += 1; return; }
      const turns = result.value.filter((turn) => turn.content.trim())
        .sort((a, b) => a.timestamp - b.timestamp);
      if (!turns.length) { empty += 1; return; }
      loaded.push({ meeting: batch[index], turns });
    });
  }
  const keywords = [...new Set(question.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [])]
    .filter((word) => !["what", "were", "with", "have", "this", "that", "from", "about", "across", "calls", "call", "meetings", "meeting", "their", "they", "them", "summary", "summarize"].includes(word));
  // Give each meeting a share, so a long recent call cannot crowd out older calls.
  const included = loaded.slice(0, 100);
  const budget = Math.min(6_000, Math.floor(48_000 / Math.max(1, included.length)));
  const blocks = included.map(({ meeting, turns }) => {
    const related = turns.flatMap((turn) => {
      const lower = turn.content.toLowerCase();
      const positions = keywords.map((word) => lower.indexOf(word)).filter((index) => index >= 0);
      if (!positions.length) return [];
      const first = Math.min(...positions);
      const start = Math.max(0, first - 300);
      const end = Math.min(turn.content.length, first + 700);
      return [{ ...turn, content: `${start ? "… " : ""}${turn.content.slice(start, end)}${end < turn.content.length ? " …" : ""}` }];
    });
    const text = related.length
      ? `Question-related transcript excerpts:\n${formatTranscriptForContext(related, Math.floor(budget / 2))}\nMeeting overview excerpts:\n${formatTranscriptForContext(turns, Math.floor(budget / 2))}`
      : formatTranscriptForContext(turns, budget);
    return `### ${resolveSessionTitleFromFields(meeting.title, meeting.calendar_event_summary)} (Session ID: ${meeting.id}, Date: ${new Date(meeting.created_at * 1000).toISOString().slice(0, 10)})\n${text}`;
  });
  return `\n\n## Account meeting transcripts (Account ID: ${accountId})\n` +
    `Linked meetings: ${scopedMeetings.length}. Meetings with transcript excerpts below: ${included.length}. No stored transcript: ${empty}. Transcript reads failed: ${failed}. Meetings omitted for context limits: ${loaded.length - included.length}.\n` +
    "These are bounded excerpts, not necessarily complete transcripts. Answer from the available calls, cite meeting titles/dates, and state partial coverage when relevant. Do not request session IDs already supplied here or interpret missing excerpts as proof something was never discussed.\n\n" +
    blocks.join("\n\n");
}
