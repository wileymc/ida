import { useCallback, useMemo, useRef } from "react";
import { createSyncLogger } from "../utils/syncLogger";

interface LocalSaveTracker {
  markSaveStart: () => void;
  markSaveEnd: () => void;
  markSavedAt: () => void;
  runTrackedSave: <T>(saveFn: () => Promise<T>) => Promise<T>;
  isLikelyLocalEcho: (now?: number) => boolean;
}

export function useLocalSaveTracker(
  echoWindowMs = 2000,
  scope = "local-save-tracker",
): LocalSaveTracker {
  const saveInProgressRef = useRef(false);
  const lastSavedAtRef = useRef(0);
  const logger = useMemo(() => createSyncLogger(scope), [scope]);

  const markSaveStart = useCallback(() => {
    saveInProgressRef.current = true;
    logger.debug("save started");
  }, [logger]);

  const markSaveEnd = useCallback(() => {
    saveInProgressRef.current = false;
    logger.debug("save ended");
  }, [logger]);

  const markSavedAt = useCallback(() => {
    lastSavedAtRef.current = Date.now();
    logger.debug("save timestamp marked", { at: lastSavedAtRef.current });
  }, [logger]);

  const runTrackedSave = useCallback(
    async <T,>(saveFn: () => Promise<T>): Promise<T> => {
      markSaveStart();
      try {
        const result = await saveFn();
        markSavedAt();
        return result;
      } catch (error) {
        logger.error("tracked save failed", error);
        throw error;
      } finally {
        markSaveEnd();
      }
    },
    [markSaveStart, markSaveEnd, markSavedAt, logger],
  );

  const isLikelyLocalEcho = useCallback(
    (now = Date.now()) => {
      const isEcho = (
        saveInProgressRef.current ||
        now - lastSavedAtRef.current < echoWindowMs
      );
      logger.debug("local echo check", {
        isEcho,
        inProgress: saveInProgressRef.current,
        ageMs: now - lastSavedAtRef.current,
        windowMs: echoWindowMs,
      });
      return isEcho;
    },
    [echoWindowMs, logger],
  );

  return useMemo(
    () => ({
      markSaveStart,
      markSaveEnd,
      markSavedAt,
      runTrackedSave,
      isLikelyLocalEcho,
    }),
    [markSaveStart, markSaveEnd, markSavedAt, runTrackedSave, isLikelyLocalEcho],
  );
}
