import { useState, useRef, useEffect, useCallback } from "react";
import { toast } from "sonner";
import { invoke } from "../lib/platform";
import { toastError } from "../utils/toastUtils";
import type { EntityId, NullableEntityId, TranscriptTurn } from "../types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type EnhanceNotesGateState = {
  sessionId: EntityId;
  transcriptTurnCountAtEnhance: number;
  hasNewTranscript: boolean;
  hasNewNotes: boolean;
};

const ENHANCE_NOTES_PRESERVED_SESSION_STORAGE_KEY =
  "enhance-notes-preserved-by-session";
const ENHANCE_NOTES_GATE_SESSION_STORAGE_KEY = "enhance-notes-gate";

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export interface NotesEnhancementDeps {
  currentSessionId: NullableEntityId;
  isCapturing: boolean;
  transcriptTurns: TranscriptTurn[];
  showNotes: boolean;
  navSection: string;
  onSessionNotesEnhanced?: (payload: {
    sessionId: EntityId;
    notes: string;
  }) => void;
}

export function useNotesEnhancement(
  depsRef: React.RefObject<NotesEnhancementDeps>,
) {
  const [isEnhancingSessionNotes, setIsEnhancingSessionNotes] = useState(false);
  const [isEnhanceNotesLanding, setIsEnhanceNotesLanding] = useState(false);
  const [preservedNotesBySession, setPreservedNotesBySession] = useState<
    Record<string, string>
  >(() => {
    if (typeof window === "undefined") return {};
    try {
      const raw = sessionStorage.getItem(ENHANCE_NOTES_PRESERVED_SESSION_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  });
  const [enhanceNotesGate, setEnhanceNotesGate] =
    useState<EnhanceNotesGateState | null>(() => {
      if (typeof window === "undefined") return null;
      try {
        const raw = sessionStorage.getItem(ENHANCE_NOTES_GATE_SESSION_STORAGE_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as EnhanceNotesGateState;
        if (
          !parsed ||
          typeof parsed !== "object" ||
          (typeof parsed.sessionId !== "number" &&
            typeof parsed.sessionId !== "string") ||
          typeof parsed.transcriptTurnCountAtEnhance !== "number" ||
          typeof parsed.hasNewTranscript !== "boolean" ||
          typeof parsed.hasNewNotes !== "boolean"
        ) {
          return null;
        }
        return parsed;
      } catch {
        return null;
      }
    });
  const suppressNextNotesMutationRef = useRef(false);
  const lastObservedNotesTextRef = useRef("");

  // ---- Handlers ----

  const handleEnhanceSessionNotes = useCallback(async () => {
    const deps = depsRef.current!;
    if (deps.isCapturing) {
      toast.info("Stop recording before enhancing notes");
      return;
    }
    if (!deps.currentSessionId) {
      toastError("No active meeting selected");
      return;
    }

    const transcriptText = deps.transcriptTurns
      .map((turn) => (turn.text.trim() ? `${turn.speaker}: ${turn.text.trim()}` : ""))
      .filter(Boolean)
      .join("\n");

    if (!transcriptText.trim()) {
      toastError("No transcript found for this meeting yet");
      return;
    }

    setIsEnhanceNotesLanding(false);

    window.dispatchEvent(new CustomEvent("force-save-notes"));
    await new Promise((resolve) => setTimeout(resolve, 120));

    const notesEditable = document.querySelector(
      ".notes-panel .notes-content-editable",
    ) as HTMLElement | null;
    const currentNotes = notesEditable?.innerText?.trim() ?? "";

    if (currentNotes.trim()) {
      const sessionKey = String(deps.currentSessionId);
      setPreservedNotesBySession((prev) => ({
        ...prev,
        [sessionKey]: currentNotes,
      }));
    }

    setIsEnhancingSessionNotes(true);
    try {
      const enhancedNotes = await invoke<string>("enhance_session_notes", {
        sessionId: deps.currentSessionId,
        currentNotes,
        preserveOriginal: false,
      });

      window.dispatchEvent(
        new CustomEvent("replace-generated-notes", {
          detail: { notes: enhancedNotes },
        }),
      );
      suppressNextNotesMutationRef.current = true;
      setEnhanceNotesGate({
        sessionId: deps.currentSessionId,
        transcriptTurnCountAtEnhance: deps.transcriptTurns.length,
        hasNewTranscript: false,
        hasNewNotes: false,
      });
      setIsEnhanceNotesLanding(true);
      setTimeout(() => {
        window.dispatchEvent(new CustomEvent("force-save-notes"));
      }, 220);
      deps.onSessionNotesEnhanced?.({
        sessionId: deps.currentSessionId,
        notes: enhancedNotes,
      });
      setTimeout(() => {
        setIsEnhanceNotesLanding(false);
      }, 900);
    } catch (error) {
      console.error("Failed to enhance session notes:", error);
      toastError("Failed to enhance meeting notes");
    } finally {
      setIsEnhancingSessionNotes(false);
    }
  }, [depsRef]);

  const handleRestorePreservedNotes = useCallback(() => {
    const deps = depsRef.current!;
    if (!deps.currentSessionId) return;

    const sessionKey = String(deps.currentSessionId);
    const preserved = preservedNotesBySession[sessionKey];
    if (!preserved?.trim()) return;

    window.dispatchEvent(
      new CustomEvent("replace-generated-notes", {
        detail: { notes: preserved },
      }),
    );
    setTimeout(() => {
      window.dispatchEvent(new CustomEvent("force-save-notes"));
    }, 120);

    setPreservedNotesBySession((prev) => {
      const next = { ...prev };
      delete next[sessionKey];
      return next;
    });
  }, [depsRef, preservedNotesBySession]);

  // ---- Derived values ----

  const currentSessionId = depsRef.current?.currentSessionId ?? null;
  const transcriptTurns = depsRef.current?.transcriptTurns ?? [];

  const hasTranscriptForEnhancement = transcriptTurns.some(
    (turn) => turn.text.trim().length > 0,
  );

  const isEnhanceGateSatisfied =
    !enhanceNotesGate ||
    enhanceNotesGate.sessionId !== currentSessionId ||
    (enhanceNotesGate.hasNewTranscript && enhanceNotesGate.hasNewNotes);

  const hasLocalPreservedNotesForSession =
    currentSessionId !== null &&
    !!preservedNotesBySession[String(currentSessionId)]?.trim();

  const canShowEnhanceAction =
    hasTranscriptForEnhancement && isEnhanceGateSatisfied;

  // ---- Effects: gate tracking ----

  // Check if transcript grew since last enhance — driven by transcriptTurns length.
  const transcriptTurnsLength = transcriptTurns.length;
  useEffect(() => {
    setEnhanceNotesGate((prev) => {
      if (!prev || prev.sessionId !== currentSessionId || prev.hasNewTranscript) {
        return prev;
      }
      if (transcriptTurnsLength > prev.transcriptTurnCountAtEnhance) {
        return { ...prev, hasNewTranscript: true };
      }
      return prev;
    });
  }, [currentSessionId, transcriptTurnsLength]);

  // Observe notes DOM mutations to detect user edits after an enhance.
  const showNotes = depsRef.current?.showNotes ?? false;
  const navSection = depsRef.current?.navSection ?? "";
  useEffect(() => {
    if (!showNotes || navSection !== "sessions") return;

    const notesEditable = document.querySelector(
      ".notes-panel .notes-content-editable",
    ) as HTMLElement | null;
    if (!notesEditable) return;

    const updateNotesGate = () => {
      const nextText = (notesEditable.innerText || "").trim();
      if (nextText === lastObservedNotesTextRef.current) return;
      lastObservedNotesTextRef.current = nextText;

      if (suppressNextNotesMutationRef.current) {
        suppressNextNotesMutationRef.current = false;
        return;
      }

      setEnhanceNotesGate((prev) => {
        const cid = depsRef.current?.currentSessionId ?? null;
        if (!prev || prev.sessionId !== cid || prev.hasNewNotes) return prev;
        return { ...prev, hasNewNotes: true };
      });
    };

    updateNotesGate();
    const observer = new MutationObserver(updateNotesGate);
    observer.observe(notesEditable, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    notesEditable.addEventListener("input", updateNotesGate);

    return () => {
      observer.disconnect();
      notesEditable.removeEventListener("input", updateNotesGate);
    };
  }, [showNotes, navSection, currentSessionId]);

  // ---- Effects: sessionStorage persistence ----

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const hasEntries = Object.keys(preservedNotesBySession).length > 0;
      if (!hasEntries) {
        sessionStorage.removeItem(ENHANCE_NOTES_PRESERVED_SESSION_STORAGE_KEY);
        return;
      }
      sessionStorage.setItem(
        ENHANCE_NOTES_PRESERVED_SESSION_STORAGE_KEY,
        JSON.stringify(preservedNotesBySession),
      );
    } catch {
      // Best-effort
    }
  }, [preservedNotesBySession]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      if (!enhanceNotesGate) {
        sessionStorage.removeItem(ENHANCE_NOTES_GATE_SESSION_STORAGE_KEY);
        return;
      }
      sessionStorage.setItem(
        ENHANCE_NOTES_GATE_SESSION_STORAGE_KEY,
        JSON.stringify(enhanceNotesGate),
      );
    } catch {
      // Best-effort
    }
  }, [enhanceNotesGate]);

  return {
    isEnhancingSessionNotes,
    isEnhanceNotesLanding,
    preservedNotesBySession,
    enhanceNotesGate,
    setEnhanceNotesGate,
    handleEnhanceSessionNotes,
    handleRestorePreservedNotes,
    hasTranscriptForEnhancement,
    isEnhanceGateSatisfied,
    hasLocalPreservedNotesForSession,
    canShowEnhanceAction,
  };
}
