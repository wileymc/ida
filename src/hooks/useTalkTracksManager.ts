import { useState, useRef, useCallback, useEffect } from "react";
import { invoke } from "../lib/platform";
import type { TalkTrack } from "../types";

export function useTalkTracksManager(
  isAuthenticated: boolean,
  hasJoinedWorkspaceVault: boolean,
) {
  const [talkTracks, setTalkTracks] = useState<TalkTrack[]>([]);
  const [activeTalkTrackId, setActiveTalkTrackId] = useState<number | string | null>(null);
  const talkTracksRetryTimeoutRef = useRef<number | null>(null);
  const talkTracksRetryCountRef = useRef(0);

  const loadTalkTracks = useCallback(async () => {
    if (!isAuthenticated || !hasJoinedWorkspaceVault) {
      setTalkTracks([]);
      return;
    }

    try {
      const tracks = await invoke<TalkTrack[]>("list_talk_tracks");
      talkTracksRetryCountRef.current = 0;
      if (talkTracksRetryTimeoutRef.current !== null) {
        window.clearTimeout(talkTracksRetryTimeoutRef.current);
        talkTracksRetryTimeoutRef.current = null;
      }
      setTalkTracks(tracks);
    } catch (error) {
      const message = String(error ?? "");
      const isDbNotReady = message.includes("Session DB not initialized");

      if (isDbNotReady) {
        if (
          talkTracksRetryTimeoutRef.current === null &&
          talkTracksRetryCountRef.current < 5
        ) {
          const retryDelayMs = Math.min(
            4000,
            500 * 2 ** talkTracksRetryCountRef.current,
          );
          talkTracksRetryCountRef.current += 1;
          talkTracksRetryTimeoutRef.current = window.setTimeout(() => {
            talkTracksRetryTimeoutRef.current = null;
            void loadTalkTracks();
          }, retryDelayMs);
        }
        return;
      }

      console.error("Failed to load talk tracks:", error);
    }
  }, [hasJoinedWorkspaceVault, isAuthenticated]);

  // Initial load + cleanup
  useEffect(() => {
    if (isAuthenticated && hasJoinedWorkspaceVault) {
      loadTalkTracks();
    }

    return () => {
      if (talkTracksRetryTimeoutRef.current !== null) {
        window.clearTimeout(talkTracksRetryTimeoutRef.current);
        talkTracksRetryTimeoutRef.current = null;
      }
      talkTracksRetryCountRef.current = 0;
    };
  }, [hasJoinedWorkspaceVault, isAuthenticated, loadTalkTracks]);

  const clearTalkTracks = useCallback(() => {
    setTalkTracks([]);
    setActiveTalkTrackId(null);
  }, []);

  return {
    talkTracks,
    setTalkTracks,
    activeTalkTrackId,
    setActiveTalkTrackId,
    loadTalkTracks,
    clearTalkTracks,
  };
}
