import { useState, useRef, useEffect, useCallback } from "react";
import { invoke } from "../lib/platform";
import { toastError, getErrorMessage } from "../utils/toastUtils";
import type { NullableEntityId } from "../types";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface AudioRecordingDeps {
  addLog: (type: "info" | "error" | "transcription", message: string) => void;
  currentSessionId: NullableEntityId;
  setCurrentSessionId: (id: NullableEntityId) => void;
  setCurrentSessionSlug: (slug: string | null) => void;
  setCurrentSessionCalendarEventId: (id: string | null) => void;
  setCurrentSessionCalendarEventSummary: (summary: string | null) => void;
  openSessionRoute: (id: NullableEntityId) => void;
  // Transcription refs to reset on start/stop
  setPartialTranscript: (text: string) => void;
  setPartialWords: (words: any[]) => void;
  setPartialSpeaker: (speaker: string | null) => void;
  partialSpeakerRef: React.MutableRefObject<string | null>;
  partialTranscriptRef: React.MutableRefObject<string>;
  partialTurnOrderRef: React.MutableRefObject<number | null>;
  partialStreamInstanceIdRef: React.MutableRefObject<number | null>;
  streamInstanceIdRef: React.MutableRefObject<number>;
  processedTurnOrdersRef: React.MutableRefObject<Set<string>>;
  lastUtteranceRef: React.MutableRefObject<string>;
  lastEndOfTurnRef: React.MutableRefObject<string>;
  telemetry: { trackEvent: (event: any) => Promise<void> };
}

// ---------------------------------------------------------------------------
// Hook
// ---------------------------------------------------------------------------

export function useAudioRecording(
  depsRef: React.RefObject<AudioRecordingDeps>,
) {
  const [isCapturing, setIsCapturing] = useState(false);
  const [audioLevel, setAudioLevel] = useState(0);
  const [inputDeviceLevel, setInputDeviceLevel] = useState(0);
  const [inputDeviceName, setInputDeviceName] = useState("Loading...");
  const [_audioSource, setAudioSource] = useState("Unknown");
  const [showInputDeviceDropdown, setShowInputDeviceDropdown] = useState(false);
  const inputDeviceDropdownRef = useRef<HTMLDivElement>(null);
  const recordingStartTimeRef = useRef<number | null>(null);

  // ---- Effects: input device dropdown ----

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        inputDeviceDropdownRef.current &&
        !inputDeviceDropdownRef.current.contains(event.target as Node)
      ) {
        setShowInputDeviceDropdown(false);
      }
    };

    if (showInputDeviceDropdown) {
      document.addEventListener("mousedown", handleClickOutside);
      return () =>
        document.removeEventListener("mousedown", handleClickOutside);
    }
  }, [showInputDeviceDropdown]);

  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | null = null;

    if (showInputDeviceDropdown) {
      invoke("start_input_monitor").catch((err) => {
        console.error("Failed to start input monitor:", err);
      });

      interval = setInterval(async () => {
        try {
          const level = await invoke<number>("get_input_monitor_level");
          setInputDeviceLevel(level);
        } catch (error) {
          console.error("Failed to get input monitor level:", error);
        }
      }, 100);
    }

    return () => {
      if (interval) clearInterval(interval);
      invoke("stop_input_monitor").catch((err) => {
        console.error("Failed to stop input monitor:", err);
      });
    };
  }, [showInputDeviceDropdown]);

  // ---- Handlers ----

  const resetLiveTranscriptionState = useCallback((deps: AudioRecordingDeps) => {
    deps.streamInstanceIdRef.current += 1;
    deps.processedTurnOrdersRef.current.clear();
    deps.lastUtteranceRef.current = "";
    deps.lastEndOfTurnRef.current = "";
    deps.setPartialTranscript("");
    deps.setPartialWords([]);
    deps.setPartialSpeaker(null);
    deps.partialSpeakerRef.current = null;
    deps.partialTranscriptRef.current = "";
    deps.partialTurnOrderRef.current = null;
    deps.partialStreamInstanceIdRef.current = null;
  }, []);

  const toggleCapture = useCallback(async () => {
    const deps = depsRef.current!;
    try {
      if (isCapturing) {
        deps.addLog("info", "Stopping audio capture");

        await invoke("stop_audio_capture");
        setIsCapturing(false);

        const stopSessionId = deps.currentSessionId;
        const stopRecordingStartMs = recordingStartTimeRef.current;
        recordingStartTimeRef.current = null;

        // Clear partial transcript indicators immediately
        deps.setPartialTranscript("");
        deps.setPartialWords([]);
        deps.setPartialSpeaker(null);
        deps.partialSpeakerRef.current = null;
        deps.partialTranscriptRef.current = "";
        deps.partialTurnOrderRef.current = null;
        deps.partialStreamInstanceIdRef.current = null;

        void (async () => {
          if (stopRecordingStartMs !== null && stopSessionId !== null) {
            const durationSecs = Math.floor(
              (Date.now() - stopRecordingStartMs) / 1000,
            );
            if (durationSecs > 0) {
              try {
                await invoke("add_session_duration", {
                  sessionId: stopSessionId,
                  durationSecs,
                });
                deps.addLog(
                  "info",
                  `Added ${durationSecs}s recording duration to session ${stopSessionId}`,
                );
                window.dispatchEvent(new CustomEvent("session-updated"));
              } catch (error) {
                console.error("Failed to save recording duration:", error);
                deps.addLog("error", `Failed to save recording duration: ${error}`);
              }
            }
          }
        })();

        deps.addLog("info", `Session ${deps.currentSessionId} continues for notes`);
      } else {
        deps.addLog("info", "Starting audio capture");

        recordingStartTimeRef.current = Date.now();

        // Clear partial/in-progress transcription state only
        resetLiveTranscriptionState(deps);

        // Use existing session or create new one
        if (deps.currentSessionId === null) {
          try {
            const sessionId = await invoke<number>("create_session", {
              title: null,
              metadata: JSON.stringify({
                startTime: new Date().toISOString(),
              }),
            });
            deps.setCurrentSessionId(sessionId);
            deps.setCurrentSessionSlug(null);
            deps.setCurrentSessionCalendarEventId(null);
            deps.setCurrentSessionCalendarEventSummary(null);
            deps.openSessionRoute(sessionId);
            window.dispatchEvent(new CustomEvent("session-updated"));
            deps.addLog("info", `Created session ${sessionId} for recording`);
          } catch (error) {
            console.error("Failed to create session:", error);
            toastError(`Failed to create meeting: ${getErrorMessage(error)}`);
          }
        } else {
          deps.addLog(
            "info",
            `Using existing session ${deps.currentSessionId} for recording`,
          );
        }

        await invoke("start_audio_capture");
        setIsCapturing(true);
        deps.telemetry.trackEvent("audio_capture_started").catch(console.error);
      }
    } catch (error) {
      const errorMsg = `Error toggling capture: ${error}`;
      deps.addLog("error", errorMsg);
      alert(errorMsg);
    }
  }, [depsRef, isCapturing, resetLiveTranscriptionState]);

  const startCaptureForSession = useCallback(async (sessionId: NullableEntityId) => {
    if (sessionId === null) return;
    const deps = depsRef.current!;

    if (isCapturing) {
      deps.addLog("info", `Audio capture is already running for session ${sessionId}`);
      return;
    }

    try {
      deps.addLog("info", `Starting audio capture for session ${sessionId}`);
      recordingStartTimeRef.current = Date.now();
      resetLiveTranscriptionState(deps);
      deps.setCurrentSessionId(sessionId);

      await invoke("set_current_session_id", { sessionId });
      await invoke("start_audio_capture");
      setIsCapturing(true);
      deps.telemetry.trackEvent("audio_capture_started").catch(console.error);
    } catch (error) {
      recordingStartTimeRef.current = null;
      const errorMsg = `Error starting capture: ${error}`;
      deps.addLog("error", errorMsg);
      throw error;
    }
  }, [depsRef, isCapturing, resetLiveTranscriptionState]);

  return {
    isCapturing,
    setIsCapturing,
    audioLevel,
    setAudioLevel,
    inputDeviceLevel,
    setInputDeviceLevel,
    inputDeviceName,
    setInputDeviceName,
    setAudioSource,
    showInputDeviceDropdown,
    setShowInputDeviceDropdown,
    inputDeviceDropdownRef,
    recordingStartTimeRef,
    toggleCapture,
    startCaptureForSession,
  };
}
