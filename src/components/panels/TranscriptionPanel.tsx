import React, { useEffect, useRef, useState } from "react";
import {
  useTranscriptSpeakers,
  type TranscriptSpeakerScope,
} from "../../hooks/useTranscriptSpeakers";
import { DownloadIcon, TrashIcon } from "../icons";
import { TaskAssigneePicker } from "../tasks/TaskAssigneePicker";
import { Tooltip } from "../Tooltip";
import { AddSpeakerPersonModal } from "./AddSpeakerPersonModal";

interface TranscriptWord {
  text: string;
  start: number;
  end: number;
  confidence: number;
  word_is_final: boolean;
  speaker?: string;
}

interface TranscriptTurn {
  speaker: string;
  alignmentSpeaker?: string;
  text: string;
  isPartial?: boolean;
  words?: TranscriptWord[];
  turnIsFormatted?: boolean;
  endOfTurn?: boolean;
  turnOrder?: number;
  streamInstanceId?: number;
  id?: number;
}

interface TranscriptionPanelProps {
  transcriptTurns: TranscriptTurn[];
  partialTranscript?: string;
  partialWords?: TranscriptWord[];
  partialSpeaker?: string | null;
  speakerScope?: TranscriptSpeakerScope | null;
  allowSpeakerEditing?: boolean;
  onClear: () => void;
  onExport?: (lines: string[]) => void | Promise<void>;
  onImportFromGong?: () => void | Promise<void>;
  canImportFromGong?: boolean;
  isImportingFromGong?: boolean;
  isVisible: boolean;
  inSidebar?: boolean;
}

function getSpeakerClass(
  speaker: string,
  speakerOrder: Map<string, number>,
): string {
  const normalized = speaker.trim().toLowerCase();
  if (normalized === "you") return "legacy-you";
  if (normalized === "them") return "legacy-them";
  if (normalized === "unknown speaker" || normalized === "unknown") {
    return "provider provider-unknown";
  }

  let index = speakerOrder.get(speaker);
  if (index === undefined) {
    index = speakerOrder.size;
    speakerOrder.set(speaker, index);
  }
  return `provider provider-${index % 2}`;
}

function renderTranscriptText(
  text: string,
  words: TranscriptWord[] | undefined,
  isPartial: boolean | undefined,
) {
  if (!isPartial || !words?.length) {
    return text;
  }

  return words.map((word, index) => {
    const wordKey = `${word.start}-${word.end}-${index}-${word.text}`;
    const stateClass = word.word_is_final ? "final" : "pending";
    const streamDelay = Math.max(0, index - words.length + 12) * 22;
    const style = {
      "--stream-delay": `${streamDelay}ms`,
    } as React.CSSProperties;

    return (
      <span
        key={wordKey}
        className={`transcript-word ${stateClass}`}
        style={style}
      >
        {word.text}
        {index < words.length - 1 ? " " : ""}
      </span>
    );
  });
}

export const TranscriptionPanel = React.memo(function TranscriptionPanel({
  transcriptTurns,
  partialTranscript = "",
  partialWords = [],
  partialSpeaker = null,
  speakerScope = null,
  allowSpeakerEditing = true,
  onClear,
  onExport,
  onImportFromGong,
  canImportFromGong = false,
  isImportingFromGong = false,
  isVisible,
  inSidebar = false,
}: TranscriptionPanelProps) {
  const turns = transcriptTurns;
  const speakers = useTranscriptSpeakers(
    isVisible && (turns.length > 0 || partialSpeaker) ? speakerScope : null,
    allowSpeakerEditing,
  );
  const [newSpeaker, setNewSpeaker] = useState<{ label: string; search: string } | null>(null);
  useEffect(() => {
    setNewSpeaker(null);
  }, [speakerScope?.sessionId, speakerScope?.accountId, speakerScope?.vaultId]);
  const speakerOrder = new Map<string, number>();
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const latestTurn = turns[turns.length - 1];
  const latestTurnContentKey = latestTurn
    ? [
        turns.length,
        latestTurn.text,
        latestTurn.isPartial ? "partial" : "final",
        latestTurn.words?.map((word) => `${word.text}:${word.word_is_final ? 1 : 0}`).join("|") ?? "",
      ].join("::")
    : "";

  // Keep the speaker menu's anchor in view while new turns arrive.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (container && !container.querySelector(".bubble-speaker button[aria-expanded='true']")) {
      container.scrollTop = container.scrollHeight;
    }
  }, [latestTurnContentKey, partialTranscript]);

  function renderSpeaker(label: string) {
    const speaker = speakers.getSpeaker(label);
    return (
      <div className="bubble-speaker">
        {speakers.canEdit && label.trim() ? (
          <TaskAssigneePicker
            key={label}
            multiple={false}
            assignees={speaker.id ? [speaker.id] : []}
            orgUsers={speakers.users}
            orgUsersByEmail={speakers.usersById}
            onChange={([id]) => void speakers.assignSpeaker(label, id ?? null)}
            onBeforeOpen={() => void speakers.refetchUsers()}
            buttonClassName="ui-inline-edit-field"
            triggerContent={speaker.name}
            triggerLabel={`Edit speaker: ${speaker.name}`}
            searchPlaceholder="Search people…"
            unassignedLabel="Clear speaker assignment"
            tooltipContent={null}
            menuFooter={speakers.supportsPeople ? (search, close) => (
              speakerScope?.accountId != null ? (
                <button
                  type="button"
                  className="task-assignee-picker__option transcription-speaker-add"
                  onClick={() => {
                    close();
                    setNewSpeaker({ label, search });
                  }}
                >
                  Add person…
                </button>
              ) : (
                <div className="task-assignee-picker__empty">
                  Link this meeting to an account to add people.
                </div>
              )
            ) : undefined}
          />
        ) : speaker.name}
      </div>
    );
  }

  function exportTranscript() {
    const lines = turns
      .filter((turn) => turn.text.trim())
      .map((turn) => `- **${speakers.getSpeaker(turn.speaker).name}:** ${turn.text.trim()}`);
    if (partialSpeaker && partialTranscript.trim()) {
      lines.push(`- **${speakers.getSpeaker(partialSpeaker).name}:** ${partialTranscript.trim()} _(partial)_`);
    }
    void onExport?.(lines);
  }

  return (
    <section
      className={`panel transcription-panel ${!isVisible ? "hidden" : ""} ${
        inSidebar ? "in-sidebar" : ""
      }`}
    >
      {newSpeaker && speakers.canEdit && speakerScope?.accountId != null && (
        <AddSpeakerPersonModal
          search={newSpeaker.search}
          accountName={speakerScope.accountName}
          onSave={(person) => speakers.addPerson(newSpeaker.label, person)}
          onClose={() => setNewSpeaker(null)}
        />
      )}
      <div className="panel-header">
        <h2>Transcription</h2>
        <div className="panel-header-actions">
          <Tooltip content="Clear transcription" position="bottom">
            <button
              onClick={onClear}
              className="btn-action btn-action--sm btn-action--icon transcription-header-icon-btn transcription-clear-btn"
              disabled={turns.length === 0 && !partialTranscript}
              aria-label="Clear transcription"
            >
              <TrashIcon width={12} height={12} />
            </button>
          </Tooltip>
          <Tooltip content="Export transcription" position="bottom">
            <button
              onClick={exportTranscript}
              className="btn-action btn-action--sm btn-action--icon transcription-export-btn transcription-header-icon-btn"
              disabled={turns.length === 0 && !partialTranscript}
              aria-label="Export transcription"
            >
              <DownloadIcon width={12} height={12} className="transcription-export-btn__icon" />
            </button>
          </Tooltip>
        </div>
      </div>
      <div className="panel-content" ref={scrollContainerRef} aria-live="polite">
        {turns.length > 0 || partialSpeaker ? (
          <div className="transcript-bubbles">
            {turns.map((turn, idx) => {
              const alignmentSpeaker = turn.alignmentSpeaker ?? turn.speaker;
              const turnKey = [
                turn.streamInstanceId ?? "stream",
                alignmentSpeaker,
                turn.turnOrder ?? turn.id ?? idx,
              ].join(":");
              return (
                <div
                  key={turnKey}
                  className={`transcript-bubble ${getSpeakerClass(alignmentSpeaker, speakerOrder)} ${turn.isPartial ? "partial" : "final"}`}
                >
                  <div className="bubble-content">
                    {renderSpeaker(turn.speaker)}
                    <span className="bubble-text">
                      {renderTranscriptText(turn.text, turn.words, turn.isPartial)}
                    </span>
                    {turn.isPartial && <span className="streaming-indicator" />}
                  </div>
                </div>
              );
            })}
            {partialSpeaker && partialTranscript && (
              <div
                className={`transcript-bubble ${getSpeakerClass(partialSpeaker, speakerOrder)} partial`}
              >
                <div className="bubble-content">
                  {renderSpeaker(partialSpeaker)}
                  <span className="bubble-text">
                    {renderTranscriptText(partialTranscript, partialWords, true)}
                  </span>
                  <span className="streaming-indicator" />
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="transcription-empty-state">
            <span className="placeholder">
              {canImportFromGong
                ? "No transcript has been imported for this meeting."
                : "Link this meeting to a calendar event to import its Gong transcript."}
            </span>
            {canImportFromGong && onImportFromGong && (
              <button
                type="button"
                className="btn-action transcription-gong-import-btn"
                onClick={() => void onImportFromGong()}
                disabled={isImportingFromGong}
              >
                {isImportingFromGong
                  ? "Looking for this meeting…"
                  : "Import transcript from Gong"}
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
});
