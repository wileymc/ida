import { workspaceHeaders } from "../lib/workspaceHeaders";
import { useCallback, useEffect, useState, type JSX } from "react";
import "./SubscriptionResultModal.css";

interface ConfirmedSubscription {
  is_active: boolean;
  status: string;
  trial_end?: number | null;
}

interface SubscriptionResultModalProps {
  variant: "success" | "canceled";
  sessionId?: string | null;
  userEmail: string;
  workspaceId: string | null;
  onContinue: () => void;
  onSubscriptionConfirmed?: () => void;
}

type ConfirmationState =
  | { status: "confirming" }
  | { status: "confirmed"; subscription: ConfirmedSubscription }
  | { status: "error"; message: string };

export function SubscriptionResultModal({
  variant,
  sessionId,
  userEmail,
  workspaceId,
  onContinue,
  onSubscriptionConfirmed,
}: SubscriptionResultModalProps): JSX.Element {
  const [confirmation, setConfirmation] = useState<ConfirmationState>(
    variant === "success"
      ? { status: "confirming" }
      : {
          status: "error",
          message: "Checkout was canceled. No changes were made.",
        },
  );

  const confirmCheckout = useCallback(async () => {
    if (variant !== "success") return;
    if (!sessionId) {
      setConfirmation({
        status: "error",
        message: "This confirmation link is missing its Checkout Session ID.",
      });
      return;
    }

    setConfirmation({ status: "confirming" });
    try {
      const response = await fetch(
        `/api/subscription/subscription/checkout/confirm?session_id=${encodeURIComponent(sessionId)}`,
        { credentials: "include", headers: workspaceHeaders(workspaceId) },
      );

      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          message?: string;
        } | null;
        throw new Error(
          body?.message ||
            "We couldn't confirm your subscription yet. Try again in a moment.",
        );
      }

      const subscription =
        (await response.json()) as ConfirmedSubscription;
      if (!subscription.is_active) {
        throw new Error(
          "Your subscription is still being activated. Try again in a moment.",
        );
      }
      setConfirmation({ status: "confirmed", subscription });
      onSubscriptionConfirmed?.();
    } catch (error) {
      setConfirmation({
        status: "error",
        message:
          error instanceof Error
            ? error.message
            : "We couldn't confirm your subscription yet. Try again in a moment.",
      });
    }
  }, [onSubscriptionConfirmed, sessionId, variant, workspaceId]);

  useEffect(() => {
    void confirmCheckout();
  }, [confirmCheckout]);

  const isCanceled = variant === "canceled";
  const isConfirming = confirmation.status === "confirming";
  const isConfirmed = confirmation.status === "confirmed";
  const isTrialing =
    isConfirmed && confirmation.subscription.status === "trialing";

  return (
    <div
      className="subscription-result-page"
      role="dialog"
      aria-modal="true"
      aria-labelledby="subscription-result-title"
    >
      <div className="subscription-result-card">
        <div
          className={`subscription-result-icon ${
            isCanceled
              ? "is-canceled"
              : isConfirmed
                ? "is-success"
                : isConfirming
                  ? "is-confirming"
                  : "is-error"
          }`}
          aria-hidden="true"
        >
          {isConfirming ? (
            <span className="subscription-result-spinner" />
          ) : isConfirmed ? (
            <CheckIcon />
          ) : (
            <InfoIcon />
          )}
        </div>

        <div className="subscription-result-copy">
          <h1 id="subscription-result-title">
            {isCanceled
              ? "Checkout canceled"
              : isConfirming
                ? "Confirming your subscription"
                : isConfirmed
                  ? "You're all set"
                  : "We couldn't confirm your subscription"}
          </h1>
          <p>
            {isCanceled
              ? "Your Ida access has not changed."
              : isConfirming
                ? "Hang tight while we verify your purchase with Stripe."
                : isConfirmed
                  ? isTrialing
                    ? "Your Ida subscription is set up and your trial is active."
                    : "Your Ida subscription is active. Thanks for supporting Ida."
                  : confirmation.message}
          </p>
        </div>

        <div className="subscription-result-account">
          <span>Signed in as</span>
          <strong>{userEmail}</strong>
        </div>

        <div className="subscription-result-actions">
          {!isCanceled && confirmation.status === "error" ? (
            <button
              type="button"
              className="subscription-result-button secondary"
              onClick={() => void confirmCheckout()}
            >
              Try again
            </button>
          ) : null}
          <button
            type="button"
            className="subscription-result-button primary"
            onClick={onContinue}
            disabled={isConfirming}
          >
            {isConfirmed ? "Continue to Ida" : "Back to Ida"}
          </button>
        </div>
      </div>
    </div>
  );
}

function CheckIcon(): JSX.Element {
  return (
    <svg width="28" height="28" viewBox="0 0 28 28" fill="none">
      <path
        d="m7 14.5 4.25 4.25L21.5 8.5"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function InfoIcon(): JSX.Element {
  return (
    <svg width="24" height="24" viewBox="0 0 24 24" fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M12 10.5v6M12 7.5h.01"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}
