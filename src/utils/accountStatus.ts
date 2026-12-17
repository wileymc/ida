import type { Account } from "../types";

const INACTIVE_ACCOUNT_STAGES = new Set(["Closed Lost", "Disqualified"]);
const PIPELINE_ACCOUNT_STAGES = new Set([
  "Discovery",
  "Demo",
  "POC",
  "Negotiation",
  "Stalled",
]);
const CLOSED_WON_STAGE = "Closed Won";

/**
 * Single source of truth for whether an account should be considered active.
 */
export function isAccountActive(account: Account): boolean {
  if (account.disqualified_reason && account.disqualified_reason.trim().length > 0) {
    return false;
  }

  if (account.stage && INACTIVE_ACCOUNT_STAGES.has(account.stage)) {
    return false;
  }

  return true;
}

export function isClosedWonAccount(account: Account): boolean {
  return account.stage === CLOSED_WON_STAGE;
}

export function isPipelineAccount(account: Account): boolean {
  return account.stage !== null && PIPELINE_ACCOUNT_STAGES.has(account.stage);
}
