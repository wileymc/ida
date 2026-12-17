import { AccountCardsView } from "../AccountCardsView";
import type { EntityId, NullableEntityId } from "../../types";

interface AccountsIndexRouteViewProps {
  prospectsEnabled: boolean;
  assigneeAvatarStyle: "google" | "pixel" | "sumi-e" | "radial-mandala";
  createAccountRequest: number;
  emptyStateReady: boolean;
  onViewAccount: (accountId: EntityId) => void;
  onSelectAccount: (accountId: NullableEntityId) => void;
}

export function AccountsIndexRouteView({
  prospectsEnabled,
  assigneeAvatarStyle,
  createAccountRequest,
  emptyStateReady,
  onViewAccount,
  onSelectAccount,
}: AccountsIndexRouteViewProps) {
  return (
    <AccountCardsView
      prospectsEnabled={prospectsEnabled}
      onViewAccount={onViewAccount}
      onSelectAccount={onSelectAccount}
      assigneeAvatarStyle={assigneeAvatarStyle}
      createAccountRequest={createAccountRequest}
      emptyStateReady={emptyStateReady}
    />
  );
}
