import { invoke } from '../lib/platform';
import { useCallback, useMemo } from 'react';

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

type JsonObject = { [key: string]: JsonValue };

type TelemetryEventPayloads = {
  app_launch: undefined;
  desktop_authenticated: { user_email: string };
  audio_capture_started: undefined;
  doc_indexed: { count: number };
  audio_transcribed: { duration_secs: number };
  recommendation_generated: undefined;
  session_created: undefined;
  vault_created: undefined;
  chat_message: { source: string };
  warning: {
    warning_type: string;
    message: string;
    context?: JsonObject;
  };
};

type TelemetryEventType = keyof TelemetryEventPayloads;

type NormalizedErrorDetails = {
  message: string;
  details: JsonObject;
};

function normalizeUnknownError(error: unknown): NormalizedErrorDetails {
  if (error instanceof Error) {
    const details: JsonObject = {
      name: error.name,
    };

    if (error.stack) {
      details.stack = error.stack;
    }

    const withCode = error as Error & { code?: unknown };
    if (typeof withCode.code === 'string' || typeof withCode.code === 'number') {
      details.code = withCode.code;
    }

    return {
      message: error.message || 'Unknown error',
      details,
    };
  }

  if (typeof error === 'string') {
    return {
      message: error,
      details: { raw: error },
    };
  }

  if (typeof error === 'number' || typeof error === 'boolean') {
    return {
      message: String(error),
      details: { raw: String(error) },
    };
  }

  try {
    const serialized = JSON.stringify(error);
    return {
      message: 'Non-Error exception',
      details: {
        raw: serialized,
      },
    };
  } catch {
    return {
      message: 'Non-Error exception (unserializable)',
      details: {},
    };
  }
}

/**
 * Hook for tracking internal telemetry events in the Ida app
 * Events are sent to the server asynchronously and don't block the UI
 */
export function useTelemetry() {
  const trackEvent = useCallback(
    async <T extends TelemetryEventType>(eventType: T, eventData?: TelemetryEventPayloads[T]) => {
      try {
        await invoke('track_telemetry_event', {
          eventType,
          eventData: eventData ?? null,
        });
      } catch (error) {
        console.error('Failed to track event:', error);
        // Silently fail - don't impact user experience
      }
    },
    []
  );

  const trackFeature = useCallback(async (feature: string) => {
    try {
      await invoke('track_telemetry_feature', { feature });
    } catch (error) {
      console.error('Failed to track feature:', error);
    }
  }, []);

  const trackDocIndexed = useCallback(
    async (count: number) => {
      await trackEvent('doc_indexed', { count });
    },
    [trackEvent]
  );

  const trackAudioTranscribed = useCallback(
    async (durationSecs: number) => {
      await trackEvent('audio_transcribed', { duration_secs: durationSecs });
    },
    [trackEvent]
  );

  const trackRecommendationGenerated = useCallback(
    async () => {
      await trackEvent('recommendation_generated');
    },
    [trackEvent]
  );

  const trackSessionCreated = useCallback(
    async () => {
      await trackEvent('session_created');
    },
    [trackEvent]
  );

  const trackVaultCreated = useCallback(
    async () => {
      await trackEvent('vault_created');
    },
    [trackEvent]
  );

  const trackChatMessage = useCallback(
    async (source: string) => {
      await trackEvent('chat_message', { source });
    },
    [trackEvent]
  );

  const trackError = useCallback(
    async (errorType: string, errorMessage: string, context?: { [key: string]: JsonValue }) => {
      try {
        await invoke('track_telemetry_error', {
          errorType,
          errorMessage,
          context: context ?? null,
        });
      } catch (error) {
        console.error('Failed to track error:', error);
      }
    },
    []
  );

  const trackErrorWithDetails = useCallback(
    async (errorType: string, error: unknown, context?: JsonObject) => {
      const normalized = normalizeUnknownError(error);
      await trackError(errorType, normalized.message, {
        ...(context || {}),
        ...normalized.details,
      });
    },
    [trackError]
  );

  const trackWarning = useCallback(
    async (warningType: string, warningMessage: string, context?: JsonObject) => {
      await trackEvent('warning', {
        warning_type: warningType,
        message: warningMessage,
        context,
      });
    },
    [trackEvent]
  );

  const trackPerformance = useCallback(
    async (operation: string, durationMs: number, metadata?: { [key: string]: JsonValue }) => {
      try {
        await invoke('track_telemetry_performance', {
          operation,
          durationMs,
          metadata: metadata ?? null,
        });
      } catch (error) {
        console.error('Failed to track performance:', error);
      }
    },
    []
  );

  return useMemo(() => ({
    trackEvent,
    trackFeature,
    trackDocIndexed,
    trackAudioTranscribed,
    trackRecommendationGenerated,
    trackSessionCreated,
    trackVaultCreated,
    trackChatMessage,
    trackError,
    trackErrorWithDetails,
    trackWarning,
    trackPerformance,
  }), [
    trackEvent,
    trackFeature,
    trackDocIndexed,
    trackAudioTranscribed,
    trackRecommendationGenerated,
    trackSessionCreated,
    trackVaultCreated,
    trackChatMessage,
    trackError,
    trackErrorWithDetails,
    trackWarning,
    trackPerformance,
  ]);
}
