import { useCallback, useEffect, useMemo, useRef } from "react";
import { createSyncLogger } from "../utils/syncLogger";

interface DebouncedSaveQueueOptions<T> {
  debounceMs: number;
  save: (payload: T) => Promise<void>;
  getPayloadKey?: (payload: T) => string;
  loggerScope?: string;
}

interface ResetOptions {
  clearLastKey?: boolean;
  preservePending?: boolean;
}

interface DebouncedSaveQueue<T> {
  schedule: (payload: T) => void;
  flushLatest: (payload?: T) => Promise<void>;
  cancel: () => void;
  reset: (options?: ResetOptions) => void;
  isBusy: () => boolean;
}

export function useDebouncedSaveQueue<T>({
  debounceMs,
  save,
  getPayloadKey,
  loggerScope = "debounced-save-queue",
}: DebouncedSaveQueueOptions<T>): DebouncedSaveQueue<T> {
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingPayloadRef = useRef<T | null>(null);
  const queuedPayloadRef = useRef<T | null>(null);
  const inFlightRef = useRef(false);
  const lastSavedKeyRef = useRef<string | null>(null);
  const logger = useMemo(() => createSyncLogger(loggerScope), [loggerScope]);

  const processQueue = useCallback(
    async (initialPayload: T) => {
      let nextPayload: T | null = initialPayload;

      while (nextPayload) {
        const nextKey = getPayloadKey?.(nextPayload) ?? null;
        if (nextKey && lastSavedKeyRef.current === nextKey) {
          logger.debug("skip duplicate payload", { key: nextKey });
          nextPayload = queuedPayloadRef.current;
          queuedPayloadRef.current = null;
          continue;
        }

        inFlightRef.current = true;
        try {
          logger.debug("saving payload", { key: nextKey });
          await save(nextPayload);
          if (nextKey) {
            lastSavedKeyRef.current = nextKey;
          }
          logger.debug("payload saved", { key: nextKey });
        } catch (error) {
          logger.error("payload save failed", error);
        } finally {
          inFlightRef.current = false;
        }

        nextPayload = queuedPayloadRef.current;
        queuedPayloadRef.current = null;
      }
    },
    [save, getPayloadKey],
  );

  const schedule = useCallback(
    (payload: T) => {
      pendingPayloadRef.current = payload;

      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }

      timeoutRef.current = setTimeout(() => {
        timeoutRef.current = null;
        const pending = pendingPayloadRef.current;
        pendingPayloadRef.current = null;
        if (!pending) {
          return;
        }

        if (inFlightRef.current) {
          logger.debug("queueing payload while in flight");
          queuedPayloadRef.current = pending;
          return;
        }

        void processQueue(pending);
      }, debounceMs);
    },
    [debounceMs, processQueue],
  );

  const flushLatest = useCallback(
    async (payload?: T) => {
      if (payload !== undefined) {
        pendingPayloadRef.current = payload;
      }

      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }

      const pending = pendingPayloadRef.current;
      pendingPayloadRef.current = null;
      if (!pending) {
        return;
      }

      if (inFlightRef.current) {
        logger.debug("queueing flushed payload while in flight");
        queuedPayloadRef.current = pending;
        return;
      }

      await processQueue(pending);
    },
    [processQueue],
  );

  const cancel = useCallback(() => {
    logger.debug("cancelling queue state");
    if (timeoutRef.current) {
      clearTimeout(timeoutRef.current);
      timeoutRef.current = null;
    }
    pendingPayloadRef.current = null;
    queuedPayloadRef.current = null;
  }, [logger]);

  const reset = useCallback(
    (options?: ResetOptions) => {
      if (!options?.preservePending) cancel();
      if (options?.clearLastKey) {
        lastSavedKeyRef.current = null;
        logger.debug("cleared last saved key");
      }
    },
    [cancel, logger],
  );

  const isBusy = useCallback(() => {
    return (
      inFlightRef.current ||
      timeoutRef.current !== null ||
      pendingPayloadRef.current !== null ||
      queuedPayloadRef.current !== null
    );
  }, []);

  useEffect(() => {
    return () => {
      logger.debug("cleanup on unmount");
      cancel();
    };
  }, [cancel, logger]);

  return useMemo(
    () => ({
      schedule,
      flushLatest,
      cancel,
      reset,
      isBusy,
    }),
    [schedule, flushLatest, cancel, reset, isBusy],
  );
}
