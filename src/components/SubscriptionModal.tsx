import { useEffect, useState } from "react";
import { invoke } from "../lib/platform";
import { getErrorMessage } from "../utils/toastUtils";
import { IdaPremiumLogo } from "./icons/IdaPremiumLogo";
import "./SubscriptionModal.css";

interface SubscriptionModalProps {
  isOpen: boolean;
  workspaceId: string | null;
  onClose: () => void;
  initialStatus?: SubscriptionStatus | null;
  onStatusChange?: (status: SubscriptionStatus) => void;
}

export interface SubscriptionStatus {
  is_active: boolean;
  customer_id?: string;
  subscription_id?: string;
  plan_name?: string;
  status: string;
  trial_end?: number;
  current_period_end?: number;
  cancel_at_period_end: boolean;
  trial_eligible?: boolean;
  is_beta?: boolean;
}

const FEATURES = [
  { text: "Live transcription", icon: "mic" as const },
  { text: "AI recommendations & chat", icon: "sparkle" as const },
  { text: "Document indexing & search", icon: "search" as const },
  { text: "AI-generated follow-ups", icon: "support" as const },
];

export function SubscriptionModal({
  isOpen,
  onClose,
  workspaceId,
  initialStatus = null,
  onStatusChange,
}: SubscriptionModalProps) {
  const [status, setStatus] = useState<SubscriptionStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [launchingCheckout, setLaunchingCheckout] = useState(false);
  const [launchingPortal, setLaunchingPortal] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    if (initialStatus) {
      setStatus(initialStatus);
      setLoading(false);
    } else {
      loadSubscriptionStatus();
    }
    // Refresh on window refocus — covers the case where the user finished Stripe
    // Checkout in another tab/window and came back. Without webhooks this is how the
    // app learns the trial just started.
    const onFocus = () => loadSubscriptionStatus();
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen]);

  const loadSubscriptionStatus = async () => {
    setLoading(true);
    setError(null);
    try {
      const result = await invoke<SubscriptionStatus>("get_subscription_status", { workspaceId });
      setStatus(result);
      onStatusChange?.(result);
    } catch (e) {
      console.error("Failed to load subscription status:", e);
      setError("Could not verify your access. Try again in a moment.");
    } finally {
      setLoading(false);
    }
  };

  const handleStartCheckout = async () => {
    setError(null);
    setLaunchingCheckout(true);
    try {
      await invoke("open_subscription_checkout", { workspaceId });
    } catch (e) {
      console.error("Failed to open checkout:", e);
      setError(getErrorMessage(e) || "Could not open checkout. Try again.");
    } finally {
      setLaunchingCheckout(false);
    }
  };

  const handleOpenPortal = async () => {
    setError(null);
    setLaunchingPortal(true);
    try {
      await invoke("open_customer_portal", { workspaceId });
    } catch (e) {
      console.error("Failed to open customer portal:", e);
      setError(getErrorMessage(e) || "Could not open billing portal. Try again.");
    } finally {
      setLaunchingPortal(false);
    }
  };

  if (!isOpen) return null;

  const displayedStatus = initialStatus ?? status;
  if (displayedStatus?.status === "sponsored") return null;
  const showLoading = loading && !displayedStatus;
  const showStatusError = !displayedStatus && Boolean(error);
  const s = displayedStatus?.status ?? "free_tier";
  const isBeta = s === "beta" || displayedStatus?.is_beta;
  const isTrialing = s === "trialing";
  const isActive = s === "active";
  const isPastDue = s === "past_due" || s === "unpaid";
  const trialEndTs = displayedStatus?.trial_end;
  const daysRemaining = trialEndTs
    ? Math.max(0, Math.ceil((trialEndTs * 1000 - Date.now()) / (1000 * 60 * 60 * 24)))
    : 0;

  return (
    <div
      className="modal-overlay"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Ida subscription"
    >
      <div
        className="modal-content subscription-modal"
        onClick={(e) => e.stopPropagation()}
      >
        <button
          className="subscription-close"
          onClick={onClose}
          aria-label="Close subscription prompt"
        >
          <CloseIcon />
        </button>

        {showLoading ? (
          <div className="subscription-loading">
            <div className="loading-spinner" />
          </div>
        ) : showStatusError ? (
          <div className="subscription-content subscription-expired">
            <div className="expired-header">
              <h2>Could not verify access</h2>
              <p>The server may still be starting. Try again in a moment.</p>
            </div>
            <button
              className="subscription-btn secondary"
              onClick={() => void loadSubscriptionStatus()}
            >
              Try again
            </button>
          </div>
        ) : isBeta ? (
          <BetaView />
        ) : isActive ? (
          <ActiveView
            status={displayedStatus!}
            onManage={handleOpenPortal}
            launchingPortal={launchingPortal}
          />
        ) : isTrialing ? (
          <TrialingView
            daysRemaining={daysRemaining}
            trialEndTs={trialEndTs}
            hasStripeSubscription={Boolean(displayedStatus?.subscription_id)}
            onManage={handleOpenPortal}
            onUpgrade={handleStartCheckout}
            launchingPortal={launchingPortal}
            launchingCheckout={launchingCheckout}
          />
        ) : isPastDue ? (
          <PastDueView
            onManage={handleOpenPortal}
            launchingPortal={launchingPortal}
          />
        ) : (
          <SubscribeView
            onSubscribe={handleStartCheckout}
            launching={launchingCheckout}
          />
        )}

        {error && !showStatusError && (
          <p className="subscription-error">{error}</p>
        )}
      </div>
    </div>
  );
}

// ----- Subviews -----

function TrialingView({
  daysRemaining,
  trialEndTs,
  hasStripeSubscription,
  onManage,
  onUpgrade,
  launchingPortal,
  launchingCheckout,
}: {
  daysRemaining: number;
  trialEndTs?: number;
  hasStripeSubscription: boolean;
  onManage: () => void;
  onUpgrade: () => void;
  launchingPortal: boolean;
  launchingCheckout: boolean;
}) {
  return (
    <div className="subscription-content subscription-trial">
      <div className="trial-header">
        <div className="trial-countdown">
          <span className="trial-number">{daysRemaining}</span>
          <span className="trial-unit">day{daysRemaining !== 1 ? "s" : ""}</span>
        </div>
        <div className="trial-info">
          <h2>Trial Active</h2>
          <p>
            {hasStripeSubscription ? "Renews at $50/mo on " : "Free trial ends "}
            {trialEndTs &&
              new Date(trialEndTs * 1000).toLocaleDateString(undefined, {
                month: "short",
                day: "numeric",
              })}
          </p>
        </div>
      </div>

      <div className="subscription-divider" />

      <FeatureGrid />

      <button
        className="subscription-btn secondary"
        onClick={hasStripeSubscription ? onManage : onUpgrade}
        disabled={launchingPortal || launchingCheckout}
      >
        {launchingPortal || launchingCheckout
          ? "Opening…"
          : hasStripeSubscription
            ? "Manage subscription"
            : "Upgrade to Ida Pro · $50/mo"}
      </button>
      <p className="subscription-note muted">
        {hasStripeSubscription
          ? "Manage or cancel anytime from the Stripe billing portal."
          : "No card on file and no automatic charge when your trial ends."}
      </p>
    </div>
  );
}

function ActiveView({
  status,
  onManage,
  launchingPortal,
}: {
  status: SubscriptionStatus;
  onManage: () => void;
  launchingPortal: boolean;
}) {
  return (
    <div className="subscription-content subscription-active">
      <div className="subscription-header">
        <div className="subscription-badge active">
          <CheckIcon />
        </div>
        <div className="subscription-title-group">
          <h2>Ida</h2>
          <span className="subscription-status-pill active">Active</span>
        </div>
      </div>

      {status.current_period_end && (
        <p className="subscription-renewal">
          {status.cancel_at_period_end ? "Cancels" : "Renews"}{" "}
          {new Date(status.current_period_end * 1000).toLocaleDateString(
            undefined,
            { month: "short", day: "numeric", year: "numeric" }
          )}
        </p>
      )}

      <button
        className="subscription-btn secondary"
        onClick={onManage}
        disabled={launchingPortal}
      >
        {launchingPortal ? "Opening…" : "Manage subscription"}
      </button>
    </div>
  );
}

function SubscribeView({
  onSubscribe,
  launching,
}: {
  onSubscribe: () => void;
  launching: boolean;
}) {
  return (
    <div className="subscription-content subscription-expired">
      <IdaPremiumLogo />

      <div className="expired-header">
        <h2>Unlock Ida Pro</h2>
        <p>
          AI features require Pro. Your notes, transcripts, accounts, and the
          rest of your workspace remain available.
        </p>
      </div>

      <FeatureGrid compact />

      <button
        className="subscription-btn primary glow"
        onClick={onSubscribe}
        disabled={launching}
      >
        {launching ? (
          <>
            <div className="btn-spinner" />
            <span>Opening checkout…</span>
          </>
        ) : (
          <>
            <span>Upgrade to Ida Pro</span>
            <span className="btn-price">$50/mo</span>
          </>
        )}
      </button>
    </div>
  );
}

function PastDueView({
  onManage,
  launchingPortal,
}: {
  onManage: () => void;
  launchingPortal: boolean;
}) {
  return (
    <div className="subscription-content subscription-expired">
      <div className="expired-header">
        <div className="expired-icon">
          <ClockIcon />
        </div>
        <h2>Payment failed</h2>
        <p>
          Your last charge didn't go through. Update your card to restore access
          to Ida.
        </p>
      </div>

      <button
        className="subscription-btn primary glow"
        onClick={onManage}
        disabled={launchingPortal}
      >
        {launchingPortal ? "Opening…" : "Update payment method"}
      </button>
    </div>
  );
}

function BetaView() {
  return (
    <div className="subscription-content subscription-active">
      <div className="subscription-header">
        <div className="subscription-badge active">
          <StarIcon size={18} />
        </div>
        <div className="subscription-title-group">
          <h2>Beta Tester</h2>
          <span className="subscription-status-pill active">Active</span>
        </div>
      </div>
      <p className="subscription-renewal">
        Thanks for helping test Ida! You have full access to all features.
      </p>
    </div>
  );
}

function FeatureGrid({ compact = false }: { compact?: boolean }) {
  return (
    <div className={`features-grid${compact ? " compact" : ""}`}>
      {FEATURES.map((feature) => (
        <div className="feature-card" key={feature.text}>
          <div className="feature-icon">
            <FeatureIcon type={feature.icon} />
          </div>
          <span>{feature.text}</span>
        </div>
      ))}
    </div>
  );
}

// ----- Icons -----

function CloseIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
      <path
        d="M1 1L13 13M1 13L13 1"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function StarIcon({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none">
      <path
        d="M12 2L15.09 8.26L22 9.27L17 14.14L18.18 21.02L12 17.77L5.82 21.02L7 14.14L2 9.27L8.91 8.26L12 2Z"
        fill="currentColor"
        stroke="currentColor"
        strokeWidth="1.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
      <path
        d="M20 6 9 17 4 12"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function ClockIcon() {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="2" />
      <path
        d="M12 6v6l4 2"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
      />
    </svg>
  );
}

function FeatureIcon({
  type,
}: {
  type: "mic" | "sparkle" | "search" | "support";
}) {
  switch (type) {
    case "mic":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path
            d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M19 10v2a7 7 0 0 1-14 0v-2M12 19v4M8 23h8"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "sparkle":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path
            d="M12 3l1.5 4.5L18 9l-4.5 1.5L12 15l-1.5-4.5L6 9l4.5-1.5L12 3zM5 19l1 3 1-3 3-1-3-1-1-3-1 3-3 1 3 1z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    case "search":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <circle cx="11" cy="11" r="8" stroke="currentColor" strokeWidth="2" />
          <path
            d="M21 21l-4.35-4.35"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      );
    case "support":
      return (
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none">
          <path
            d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
  }
}
