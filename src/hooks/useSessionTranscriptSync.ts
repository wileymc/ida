import { useEffect } from "react";
import { invoke, listen } from "../lib/platform";
import { mapSessionTranscriptions, type SessionTranscriptData } from "../utils/sessionTranscript";
import type { NullableEntityId, TranscriptTurn } from "../types";

/** Keep the displayed transcript in step with persisted sync changes. */
export function useSessionTranscriptSync(
  sessionId: NullableEntityId,
  isCapturing: boolean,
  isSessionSwitching: boolean,
  setTranscriptTurns: (turns: TranscriptTurn[]) => void,
) {
  useEffect(() => {
    // The recording stream owns live turns, including turns not yet persisted.
    if (sessionId === null || isCapturing || isSessionSwitching) return;

    let disposed = false;
    let revision = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const refresh = async (requestedRevision: number) => {
      try {
        const data = await invoke<SessionTranscriptData>("get_session_data", {
          sessionId,
        });
        if (disposed || requestedRevision !== revision) return;
        // Replace the snapshot so remote edits and deletions also appear.
        setTranscriptTurns(mapSessionTranscriptions(data));
      } catch (error) {
        if (!disposed) {
          console.error("Failed to refresh synced session transcript:", error);
        }
      }
    };

    const scheduleRefresh = () => {
      if (disposed) return;
      revision += 1;
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        void refresh(revision);
      }, 120);
    };

    const unlisten = listen<{ domains?: string[] }>(
      "sync-data-changed",
      ({ payload }) => {
        const domains = payload?.domains ?? [];
        if (domains.length === 0 || domains.includes("sessions")) {
          scheduleRefresh();
        }
      },
    );
    // Reconcile after subscription, including changes received during recording
    // or session loading when refreshing the displayed turns was unsafe.
    void unlisten.then(scheduleRefresh).catch((error) => {
      if (!disposed) console.error("Failed to subscribe to transcript sync:", error);
    });

    return () => {
      disposed = true;
      if (timer !== null) clearTimeout(timer);
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [sessionId, isCapturing, isSessionSwitching, setTranscriptTurns]);
}
