import type { TranscriptTurn } from "../types";

export interface SessionTranscriptData {
  transcriptions: Array<{
    id: number;
    speaker: string;
    content: string;
    timestamp: number;
  }>;
}

export function mapSessionTranscriptions({
  transcriptions,
}: SessionTranscriptData): TranscriptTurn[] {
  return transcriptions
    .filter((turn) => turn.content.trim())
    .map((turn) => ({
      id: turn.id,
      speaker: turn.speaker,
      text: turn.content,
      timestamp: new Date(turn.timestamp * 1000),
    }));
}
