import { LoginView } from "../../packages/ui/src/LoginView";
import { useEffect, useState, type MouseEvent } from "react";
import { useNavigate } from "@tanstack/react-router";
import { invoke, listen } from "../lib/platform";
import "./LoginPrompt.css";

type LoginStatus = "idle" | "loading" | "success" | "error";
type LoginPromptReason = "required" | "expired" | "signed-out";
type LoginPromptVariant = "login" | "signup";

interface LoginPromptProps {
  reason?: LoginPromptReason;
  variant?: LoginPromptVariant;
  forceSuccess?: boolean;
  onSuccess?: () => void;
}

const SIGN_UP_URL = "/signup";
const LOG_IN_URL = "/login";
const AUTH_IN_FLIGHT_KEY = "ida.auth.inFlight";

const LOGIN_REASON_COPY: Record<LoginPromptReason, string> = {
  required: "Sign in to continue to your workspace.",
  expired: "Your session expired. Sign in again to continue.",
  "signed-out": "You signed out successfully. Sign in again anytime.",
};

const SIGNUP_REASON_COPY: Record<LoginPromptReason, string> = {
  required: "Create your Ida account to get started.",
  expired: "Your session expired. Sign in again to continue.",
  "signed-out": "You signed out successfully. Sign in again anytime.",
};

export function LoginPrompt({
  reason = "required",
  variant = "login",
  forceSuccess = false,
  onSuccess,
}: LoginPromptProps) {
  const navigate = useNavigate();
  const [status, setStatus] = useState<LoginStatus>("idle");
  const [error, setError] = useState("");
  const learnMoreUrl = import.meta.env?.VITE_PROJECT_URL;
  const reasonCopy =
    variant === "signup" ? SIGNUP_REASON_COPY[reason] : LOGIN_REASON_COPY[reason];
  const headingCopy = variant === "signup" ? "Get started with Ida" : "Log in to Ida";
  const secondaryCtaLabel = variant === "signup" ? "Already have an account?" : "Don't have an account?";
  const secondaryCtaLinkLabel = variant === "signup" ? "Log in" : "Sign up";
  const secondaryCtaLinkHref = variant === "signup" ? LOG_IN_URL : SIGN_UP_URL;
  const isAuthSuccess = status === "success";

  useEffect(() => {
    if (!forceSuccess) return;
    setStatus("success");
    setError("");
  }, [forceSuccess]);

  useEffect(() => {
    let successTimeoutId: number | null = null;

    const unlistenSuccess = listen("oauth-success", () => {
      try {
        sessionStorage.removeItem(AUTH_IN_FLIGHT_KEY);
      } catch {
        // ignore
      }
      setStatus("success");
      setError("");
      successTimeoutId = window.setTimeout(() => {
        onSuccess?.();
      }, 320);
    });

    const unlistenError = listen("oauth-error", () => {
      try {
        sessionStorage.removeItem(AUTH_IN_FLIGHT_KEY);
      } catch {
        // ignore
      }
      setStatus("error");
      setError("Authentication failed. Please try again.");
    });

    return () => {
      if (successTimeoutId !== null) {
        window.clearTimeout(successTimeoutId);
      }
      unlistenSuccess.then((fn) => fn()).catch(() => {});
      unlistenError.then((fn) => fn()).catch(() => {});
    };
  }, [onSuccess]);

  const handleLogin = async () => {
    try {
      setStatus("loading");
      setError("");
      try {
        sessionStorage.setItem(AUTH_IN_FLIGHT_KEY, "1");
      } catch {
        // ignore
      }
      await invoke("authenticate");
    } catch {
      try {
        sessionStorage.removeItem(AUTH_IN_FLIGHT_KEY);
      } catch {
        // ignore
      }
      setStatus("error");
      setError("Failed to start authentication.");
    }
  };

  const handleCancelLogin = () => {
    try {
      sessionStorage.removeItem(AUTH_IN_FLIGHT_KEY);
    } catch {
      // ignore
    }
    setStatus("idle");
    setError("");
  };

  const isWaitingForBrowser = status === "loading";
  const shouldDisablePrimaryCta = isWaitingForBrowser || isAuthSuccess;

  const handleSecondaryAuthRouteClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }

    event.preventDefault();

    if (window.location.pathname === secondaryCtaLinkHref) {
      return;
    }

    const navigateToAuthRoute = () => {
      void navigate({ to: secondaryCtaLinkHref as "/login" | "/signup" });
    };

    navigateToAuthRoute();
  };

  return <LoginView isAuthSuccess={isAuthSuccess} headingCopy={headingCopy} reasonCopy={reasonCopy} handleLogin={handleLogin} shouldDisablePrimaryCta={shouldDisablePrimaryCta} isWaitingForBrowser={isWaitingForBrowser} secondaryCtaLabel={secondaryCtaLabel} secondaryCtaLinkLabel={secondaryCtaLinkLabel} secondaryCtaLinkHref={secondaryCtaLinkHref} handleSecondaryAuthRouteClick={handleSecondaryAuthRouteClick} learnMoreUrl={learnMoreUrl} handleCancelLogin={handleCancelLogin} error={error} status={status} setStatus={setStatus} setError={setError} />;
}
