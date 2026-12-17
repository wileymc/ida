import type { EntityId, NullableEntityId } from "../../types";
import { getSessionRouteIdFromCache } from "../../hooks/sessionCacheHelpers";
import { SessionCardsView } from "../SessionCardsView";

type SessionNavigationHint = {
  routeId?: string | null;
  slug?: string | null;
};

interface SessionsIndexRouteViewProps {
  currentSessionId: EntityId | null;
  currentAccountId: NullableEntityId;
  hasBootstrappedSessionsCache: boolean;
  setNewSessionAccountId: (accountId: NullableEntityId) => void;
  setShowNewSessionModal: (show: boolean) => void;
  setIsSessionSwitching: (isSwitching: boolean) => void;
  setCurrentAccountId: (accountId: NullableEntityId) => void;
  navigateToSessionRoute: (sessionId: EntityId | null, preferredRouteParam?: string | null) => Promise<void>;
}

export function SessionsIndexRouteView({
  currentSessionId,
  currentAccountId,
  hasBootstrappedSessionsCache,
  setNewSessionAccountId,
  setShowNewSessionModal,
  setIsSessionSwitching,
  setCurrentAccountId,
  navigateToSessionRoute,
}: SessionsIndexRouteViewProps) {
  return (
    <SessionCardsView
      onNewSession={(accountId) => {
        setNewSessionAccountId(accountId ?? null);
        setShowNewSessionModal(true);
      }}
      onViewSession={(sessionId, hint?: SessionNavigationHint) => {
        if (sessionId !== currentSessionId) {
          setIsSessionSwitching(true);
        }
        void navigateToSessionRoute(
          sessionId,
          hint?.routeId ?? getSessionRouteIdFromCache(sessionId) ?? hint?.slug ?? null,
        );
      }}
      currentAccountId={currentAccountId}
      onClearAccountFilter={() => setCurrentAccountId(null)}
      emptyStateReady={hasBootstrappedSessionsCache}
    />
  );
}
