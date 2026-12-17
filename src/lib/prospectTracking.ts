import { invoke } from "./platform";
import {
  isProspectAccount,
  isQualifiedAccount,
  prospectTrackingProperties,
  PROSPECT_PROPERTY_KEYS,
  setAccountProperties,
} from "./prospects";
import type { Account, EntityId } from "../types";

export async function updateProspectTracking(
  accountId: EntityId,
  action: "track" | "stop" | "qualify",
  source?: string,
): Promise<void> {
  // Refetch and retry a conflicting property edit without losing the other edit.
  for (let attempt = 0; ; attempt++) {
    const account = await invoke<Account | null>("get_account", { accountId });
    if (!account) throw new Error("Account not found");
    const tracking = isProspectAccount(account);
    if (action === "qualify" && isQualifiedAccount(account)) return;
    if (action !== "qualify" && tracking === (action === "track")) return;

    const customProperties = action === "qualify"
      ? setAccountProperties(account, {
          [PROSPECT_PROPERTY_KEYS.lifecycle]: "Account",
          [PROSPECT_PROPERTY_KEYS.tracking]: String(tracking),
          [PROSPECT_PROPERTY_KEYS.convertedAt]: new Date().toISOString(),
        })
      : prospectTrackingProperties(account, action === "track", source);
    try {
      await invoke("update_account", {
        accountId: account.id,
        customProperties,
        expectedCustomProperties: account.custom_properties ?? "",
      });
      return;
    } catch (error) {
      if (attempt >= 2 || !String(error).includes("Account properties changed")) throw error;
    }
  }
}
