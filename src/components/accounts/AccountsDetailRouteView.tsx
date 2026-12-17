import { AccountOverview } from "../AccountOverview";
import type { Account, EntityId } from "../../types";

type SessionNavigationHint = {
  routeId?: string | null;
  slug?: string | null;
};

interface AccountsDetailRouteViewProps {
  prospectsEnabled: boolean;
  accountId: EntityId;
  emptyStateReady?: boolean;
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";
  onClose: () => void;
  onSessionSelect: (sessionId: EntityId, hint?: SessionNavigationHint) => void;
  onEditAccount: (account: Account) => void;
  onNewSession: (accountId: EntityId) => void;
  onOpenNotes: (accountId: EntityId) => void;
  onNavigateToSessions: (accountId: EntityId) => void;
  onOpenTaskDetail: (taskId: EntityId) => void;
  onSelectAccount: (accountId: EntityId) => void;
}

export function AccountsDetailRouteView({
  prospectsEnabled,
  accountId,
  assigneeAvatarStyle,
  onClose,
  onSessionSelect,
  onEditAccount,
  onNewSession,
  onOpenNotes,
  onNavigateToSessions,
  onOpenTaskDetail,
  onSelectAccount,
}: AccountsDetailRouteViewProps) {
  return (
    <div className="account-panel-wrapper ui-fill">
      <AccountOverview
        prospectsEnabled={prospectsEnabled}
        accountId={accountId}
        onClose={onClose}
        onSessionSelect={onSessionSelect}
        onEditAccount={onEditAccount}
        assigneeAvatarStyle={assigneeAvatarStyle}
        onNewSession={onNewSession}
        onOpenNotes={onOpenNotes}
        onNavigateToSessions={onNavigateToSessions}
        onOpenTaskDetail={onOpenTaskDetail}
        onSelectAccount={onSelectAccount}
      />
    </div>
  );
}
