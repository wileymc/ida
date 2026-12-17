import { useState, useRef } from "react";
import type { TranscriptTurn } from "../types";

// ---------------------------------------------------------------------------
// Types (moved from App.tsx)
// ---------------------------------------------------------------------------

export interface TranscriptWord {
  text: string;
  start: number;
  end: number;
  confidence: number;
  word_is_final: boolean;
  speaker?: string;
}

export interface TranscriptUpdate {
  text: string;
  is_partial: boolean;
  speaker: string;
  turn_order?: number;
  words?: TranscriptWord[];
  turn_is_formatted: boolean;
  end_of_turn: boolean;
  speaker_label?: string;
  utterance?: string;
}

export interface SpeakerRevisionWord {
  text: string;
  start: number;
  end: number;
  speaker?: string;
}

export interface SpeakerRevisionTurnUpdate {
  turn_order: number;
  speaker: string;
  speaker_label?: string;
  words?: SpeakerRevisionWord[];
}

export interface SpeakerRevisionUpdate {
  revisions: SpeakerRevisionTurnUpdate[];
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useTranscription() {
  const [transcriptTurns, setTranscriptTurns] = useState<TranscriptTurn[]>([]);
  const [partialTranscript, setPartialTranscript] = useState("");
  const [partialWords, setPartialWords] = useState<TranscriptWord[]>([]);
  const [partialSpeaker, setPartialSpeaker] = useState<string | null>(null);

  const lastSpeakerRef = useRef<string | null>(null);
  const partialSpeakerRef = useRef<string | null>(null);
  const partialTranscriptRef = useRef("");
  const streamInstanceIdRef = useRef(0);
  const partialStreamInstanceIdRef = useRef<number | null>(null);
  const processedTurnOrdersRef = useRef<Set<string>>(new Set());
  const lastUtteranceRef = useRef<string>("");
  const lastEndOfTurnRef = useRef<string>("");
  const partialTurnOrderRef = useRef<number | null>(null);

  return {
    // State
    transcriptTurns,
    setTranscriptTurns,
    partialTranscript,
    setPartialTranscript,
    partialWords,
    setPartialWords,
    partialSpeaker,
    setPartialSpeaker,

    // Refs
    lastSpeakerRef,
    partialSpeakerRef,
    partialTranscriptRef,
    streamInstanceIdRef,
    partialStreamInstanceIdRef,
    processedTurnOrdersRef,
    lastUtteranceRef,
    lastEndOfTurnRef,
    partialTurnOrderRef,
  };
}
