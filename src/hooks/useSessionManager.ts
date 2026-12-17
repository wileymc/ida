import { useState, useRef, useCallback } from "react";
import { toast } from "sonner";
import { invoke, writeClipboardText } from "../lib/platform";
import { toastError } from "../utils/toastUtils";
import { queryClient, queryKeys } from "../lib/queryClient";
import { getSessionFromCache, mapSessionsInCachedQueryData } from "./sessionCacheHelpers";
import { mapSessionTranscriptions } from "../utils/sessionTranscript";
import type {
  EntityId,
  NullableEntityId,
  Session,
  TranscriptTurn,
  DocumentSource,
  PinnedResource,
  PersistedPinnedResource,
} from "../types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SessionSwitchHint {
  title?: string | null;
  slug?: string | null;
}

interface SessionData {
  session: {
    id: EntityId;
    title: string | null;
    slug: string | null;
    account_id: NullableEntityId;
    account_name: string | null;
    meeting_class: Session["meeting_class"];
    vault_id: string | null;
    calendar_event_id: string | null;
    calendar_event_summary: string | null;
  };
  transcriptions: Array<{
    id: number;
    session_id: EntityId;
    speaker: string;
    content: string;
    timestamp: number;
  }>;
  recommendations: Array<{
    id?: number;
    content?: string;
    sources?: unknown;
    timestamp?: number;
  }>;
}

interface SessionDetailCacheEntry {
  sessionNote: SessionNoteSnapshot | null;
  sessionData: SessionData;
  pinnedResources: PinnedResource[];
}

export interface SessionNoteSnapshot {
  sessionId: EntityId;
  id: string;
  content: string;
}

/** Deps injected by App so the hook can clear cross-domain state on switch. */
export interface SessionManagerDeps {
  setTranscriptTurns: (turns: TranscriptTurn[]) => void;
  setPinnedResources: (pins: PinnedResource[]) => void;
  setPartialTranscript: (text: string) => void;
  setPartialWords: (words: any[]) => void;
  setPartialSpeaker: (speaker: string | null) => void;
  partialTranscriptRef: React.MutableRefObject<string>;
  partialSpeakerRef: React.MutableRefObject<string | null>;
  lastSpeakerRef: React.MutableRefObject<string | null>;
  setRecommendations: (recs: any[]) => void;
  mapSessionRecommendations: (
    recs: Array<{ id?: number; content?: string; sources?: unknown; timestamp?: number }>,
  ) => Array<{ type: "recommendation"; id: number; content: string; sources: DocumentSource[]; timestamp: string }>;
  addLog: (type: "info" | "error" | "transcription", message: string) => void;
}

function getSessionDetailCacheKey(sessionId: EntityId): string {
  return String(sessionId);
}

function toSessionNoteSnapshot(
  sessionId: EntityId,
  note: { id: string; content: string } | null,
): SessionNoteSnapshot | null {
  if (!note?.content) return null;
  return {
    sessionId,
    id: note.id,
    content: note.content,
  };
}

function mapPersistedPinnedResources(
  persistedPins: PersistedPinnedResource[],
): PinnedResource[] {
  return persistedPins.map((pin) => ({
    id: pin.id,
    type: pin.resource_type as PinnedResource["type"],
    title: pin.title,
    content: pin.content,
    url: pin.url,
    timestamp: new Date(pin.timestamp * 1000).toISOString(),
  }));
}

function patchSessionListCache(
  sessionId: EntityId,
  patcher: (session: Session) => Session,
): void {
  queryClient.setQueriesData<Session[]>(
    { queryKey: queryKeys.sessions.all },
    (old) =>
      mapSessionsInCachedQueryData(old, (session) =>
        String(session.id) === String(sessionId) ? patcher(session) : session,
      ) as Session[],
  );
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useSessionManager(depsRef: React.RefObject<SessionManagerDeps>) {
  // ---- State ----
  const [currentSessionId, setCurrentSessionId] = useState<NullableEntityId>(null);
  const [currentSessionSlug, setCurrentSessionSlug] = useState<string | null>(null);
  const [currentSessionCalendarEventId, setCurrentSessionCalendarEventId] = useState<string | null>(null);
  const [currentSessionCalendarEventSummary, setCurrentSessionCalendarEventSummary] = useState<string | null>(null);
  const [isSessionSwitching, setIsSessionSwitching] = useState(false);
  const [editingSessionTitle, setEditingSessionTitle] = useState(false);
  const [editingSessionTitleText, setEditingSessionTitleText] = useState("");
  const [isSessionNoteLoading, setIsSessionNoteLoading] = useState(false);
  const [currentSessionNote, setCurrentSessionNote] =
    useState<SessionNoteSnapshot | null>(null);

  const sessionSwitchTokenRef = useRef(0);
  const currentSessionIdRef = useRef<NullableEntityId>(null);
  const sessionDetailCacheRef = useRef<Map<string, SessionDetailCacheEntry>>(
    new Map(),
  );
  currentSessionIdRef.current = currentSessionId;

  // ---- Handlers ----

  const handleSaveSessionTitle = useCallback(async () => {
    if (!currentSessionId || !editingSessionTitleText.trim()) {
      setEditingSessionTitle(false);
      return;
    }
    try {
      const trimmedTitle = editingSessionTitleText.trim();
      await invoke("update_session_title", {
        sessionId: currentSessionId,
        title: trimmedTitle,
      });
      // Optimistically patch the title in every cached sessions-list query so
      // the breadcrumb (and any other consumer) reflects the rename instantly.
      queryClient.setQueriesData<Session[]>(
        { queryKey: queryKeys.sessions.all },
        (old) =>
          mapSessionsInCachedQueryData(old, (s) =>
            String(s.id) === String(currentSessionId)
              ? { ...s, title: trimmedTitle }
              : s,
          ) as Session[],
      );
      const cacheKey = getSessionDetailCacheKey(currentSessionId);
      const cachedDetail = sessionDetailCacheRef.current.get(cacheKey);
      if (cachedDetail) {
        sessionDetailCacheRef.current.set(cacheKey, {
          ...cachedDetail,
          sessionData: {
            ...cachedDetail.sessionData,
            session: {
              ...cachedDetail.sessionData.session,
              title: trimmedTitle,
            },
          },
        });
      }
      try {
        const sessionData = await invoke<{ session: { slug: string | null } }>(
          "get_session_data",
          { sessionId: currentSessionId },
        );
        if (sessionData.session?.slug) setCurrentSessionSlug(sessionData.session.slug);
      } catch {
        // slug refresh is best-effort
      }
      window.dispatchEvent(new CustomEvent("session-updated"));
    } catch (error) {
      console.error("Failed to rename session:", error);
      toastError("Failed to rename session");
    } finally {
      setEditingSessionTitle(false);
    }
  }, [currentSessionId, editingSessionTitleText]);

  const applySessionDetail = useCallback(
    (sessionId: EntityId, detail: SessionDetailCacheEntry) => {
      const freshSession = detail.sessionData.session;

      if (freshSession) {
        patchSessionListCache(sessionId, (session) => ({
          ...session,
          title: freshSession.title,
          slug: freshSession.slug,
          account_id: freshSession.account_id ?? null,
          account_name: freshSession.account_name ?? null,
          meeting_class: freshSession.meeting_class ?? null,
          vault_id: freshSession.vault_id ?? session.vault_id,
        }));
      }

      setCurrentSessionNote(detail.sessionNote);
      setIsSessionNoteLoading(false);
      setCurrentSessionId(sessionId);
      setCurrentSessionSlug(freshSession?.slug || null);
      setCurrentSessionCalendarEventId(
        detail.sessionData.session?.calendar_event_id || null,
      );
      setCurrentSessionCalendarEventSummary(
        detail.sessionData.session?.calendar_event_summary || null,
      );
      depsRef.current!.setTranscriptTurns(
        mapSessionTranscriptions(detail.sessionData),
      );
      depsRef.current!.setRecommendations(
        depsRef.current!.mapSessionRecommendations(
          detail.sessionData.recommendations ?? [],
        ),
      );
      depsRef.current!.setPinnedResources(detail.pinnedResources);
    },
    [depsRef],
  );

  const loadSessionDetail = useCallback(async (sessionId: EntityId) => {
    const [sessionNoteResult, sessionDataResult, pinnedResourcesResult] =
      await Promise.allSettled([
        invoke<{ id: string; content: string } | null>("get_session_note", {
          sessionId,
        }),
        invoke<SessionData>("get_session_data", { sessionId }),
        invoke<PersistedPinnedResource[]>("get_session_pinned_resources", {
          sessionId,
        }),
      ]);

    if (sessionDataResult.status !== "fulfilled") {
      throw sessionDataResult.reason;
    }

    if (sessionNoteResult.status === "rejected") {
      console.error("Failed to load session note:", sessionNoteResult.reason);
    }
    if (pinnedResourcesResult.status === "rejected") {
      console.error(
        "Failed to load pinned resources:",
        pinnedResourcesResult.reason,
      );
    }

    return {
      sessionNote:
        sessionNoteResult.status === "fulfilled"
          ? toSessionNoteSnapshot(sessionId, sessionNoteResult.value)
          : null,
      sessionData: sessionDataResult.value,
      pinnedResources:
        pinnedResourcesResult.status === "fulfilled"
          ? mapPersistedPinnedResources(pinnedResourcesResult.value)
          : [],
    };
  }, []);

  const handleCopySessionLink = useCallback(async () => {
    if (!currentSessionId) {
      toastError("No session selected");
      return;
    }
    try {
      const link = await invoke<string>("get_session_share_link", {
        sessionId: currentSessionId,
      });
      try {
        await writeClipboardText(link);
      } catch {
        await navigator.clipboard.writeText(link);
      }
      toast.success("Session link copied");
    } catch (error) {
      console.error("Failed to copy session link:", error);
      toastError("Failed to copy session link");
    }
  }, [currentSessionId]);

  const handleSessionSwitch = useCallback(
    async (sessionId: EntityId, hint?: SessionSwitchHint) => {
      if (sessionId === currentSessionIdRef.current) {
        return;
      }

      const previousSessionId = currentSessionIdRef.current;
      const isInitialSessionSelection = previousSessionId === null;
      const switchToken = ++sessionSwitchTokenRef.current;
      const cacheKey = getSessionDetailCacheKey(sessionId);
      const cachedDetail = sessionDetailCacheRef.current.get(cacheKey);

      // Eagerly resolve session title from hint or React Query cache.
      let eagerTitle = hint?.title ?? null;
      let eagerSlug = hint?.slug ?? null;
      if (!eagerTitle) {
        const match = getSessionFromCache(sessionId);
        if (match) {
          eagerTitle = match.title ?? match.calendar_event_summary ?? null;
          eagerSlug = eagerSlug ?? match.slug ?? null;
        }
      }

      setIsSessionSwitching(!cachedDetail);
      setEditingSessionTitle(false);
      setEditingSessionTitleText("");
      if (!cachedDetail) {
        depsRef.current!.setTranscriptTurns([]);
        depsRef.current!.setPinnedResources([]);
        depsRef.current!.setRecommendations([]);
        setCurrentSessionNote(null);
        setIsSessionNoteLoading(true);
      }
      depsRef.current!.setPartialTranscript("");
      depsRef.current!.setPartialWords([]);
      depsRef.current!.setPartialSpeaker(null);
      // Eagerly patch the cache so the breadcrumb picks up the new title
      // immediately (no flash of the previous session's name).
      if (eagerTitle) {
        patchSessionListCache(sessionId, (session) => ({
          ...session,
          title: eagerTitle,
        }));
      }
      setCurrentSessionSlug(eagerSlug);
      setCurrentSessionCalendarEventId(null);
      setCurrentSessionCalendarEventSummary(null);
      depsRef.current!.partialTranscriptRef.current = "";
      depsRef.current!.partialSpeakerRef.current = null;
      depsRef.current!.lastSpeakerRef.current = null;

      if (isInitialSessionSelection) {
        // On refresh/deep-link there is no previous session state to flush.
        // Set this immediately so detail panes can hydrate from local SQLite
        // without waiting on the async switch pipeline.
        setCurrentSessionId(sessionId);
      }

      window.dispatchEvent(new CustomEvent("force-save-notes"));

      if (cachedDetail) {
        applySessionDetail(sessionId, cachedDetail);
        setIsSessionSwitching(false);
        depsRef.current!.addLog("info", `Switched to session ${sessionId}`);
        void invoke("set_current_session_id", { sessionId }).catch((error) => {
          console.error("Failed to update backend session ID:", error);
        });
        void loadSessionDetail(sessionId)
          .then((freshDetail) => {
            sessionDetailCacheRef.current.set(cacheKey, freshDetail);
            if (switchToken !== sessionSwitchTokenRef.current) return;
            applySessionDetail(sessionId, freshDetail);
          })
          .catch((error) => {
            console.error("Failed to refresh cached session data:", error);
          });
        return;
      }

      const switchDelayMs = isInitialSessionSelection ? 0 : 100;

      setTimeout(async () => {
        if (switchToken !== sessionSwitchTokenRef.current) return;

        try {
          const detail = await loadSessionDetail(sessionId);

          if (switchToken !== sessionSwitchTokenRef.current) return;

          sessionDetailCacheRef.current.set(cacheKey, detail);
          applySessionDetail(sessionId, detail);
          depsRef.current!.addLog("info", `Switched to session ${sessionId}`);
          void invoke("set_current_session_id", { sessionId }).catch((error) => {
            console.error("Failed to update backend session ID:", error);
          });
          depsRef.current!.addLog(
            "info",
            `Loaded ${detail.pinnedResources.length} pinned resources`,
          );

          depsRef.current!.addLog(
            "info",
            `Loaded ${detail.sessionData.transcriptions.length} transcriptions and ${detail.sessionData.recommendations?.length ?? 0} recommendations`,
          );
          setIsSessionSwitching(false);
        } catch (error) {
          console.error("Failed to load session data:", error);
          setIsSessionNoteLoading(false);
          depsRef.current!.setRecommendations([]);
          depsRef.current!.setTranscriptTurns([]);
          setIsSessionSwitching(false);
        }
      }, switchDelayMs);
    },
    [applySessionDetail, depsRef, loadSessionDetail],
  );

  const refreshSession = useCallback(
    async (sessionId: EntityId) => {
      const detail = await loadSessionDetail(sessionId);
      sessionDetailCacheRef.current.set(getSessionDetailCacheKey(sessionId), detail);
      if (String(currentSessionIdRef.current) === String(sessionId)) {
        applySessionDetail(sessionId, detail);
      }
    },
    [applySessionDetail, loadSessionDetail],
  );

  // ---- Public API ----

  return {
    // State
    currentSessionId,
    setCurrentSessionId,
    currentSessionSlug,
    setCurrentSessionSlug,
    currentSessionCalendarEventId,
    setCurrentSessionCalendarEventId,
    currentSessionCalendarEventSummary,
    setCurrentSessionCalendarEventSummary,
    isSessionSwitching,
    setIsSessionSwitching,
    editingSessionTitle,
    setEditingSessionTitle,
    editingSessionTitleText,
    setEditingSessionTitleText,
    isSessionNoteLoading,
    currentSessionNote,
    sessionSwitchTokenRef,
    currentSessionIdRef,

    // Handlers
    handleSaveSessionTitle,
    handleCopySessionLink,
    handleSessionSwitch,
    refreshSession,
  };
}
