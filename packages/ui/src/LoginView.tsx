import type { MouseEvent, ReactNode } from "react";
import { SiteHeaderAnimatedLogo } from "./SiteHeaderAnimatedLogo";
export function LoginView({isAuthSuccess, headingCopy, reasonCopy, handleLogin, shouldDisablePrimaryCta, isWaitingForBrowser, secondaryCtaLabel, secondaryCtaLinkLabel, secondaryCtaLinkHref, handleSecondaryAuthRouteClick, learnMoreUrl, handleCancelLogin, error, status, setStatus, setError,children,brandLogo,isInitializing=false}: {isAuthSuccess:boolean;headingCopy:string;reasonCopy:string;handleLogin:()=>void;shouldDisablePrimaryCta:boolean;isWaitingForBrowser:boolean;secondaryCtaLabel?:string;secondaryCtaLinkLabel?:string;secondaryCtaLinkHref?:string;handleSecondaryAuthRouteClick?:(event:MouseEvent<HTMLAnchorElement>)=>void;learnMoreUrl?:string;handleCancelLogin:()=>void;error:string;status:string;setStatus:(s:"idle")=>void;setError:(s:string)=>void;children?:ReactNode;brandLogo?:ReactNode;isInitializing?:boolean;}) {
  return (
    <div
      className={`login-route-view error-state-view error-state-view--fullscreen${
        isAuthSuccess ? " login-route-view--success" : isInitializing ? " login-route-view--initializing" : ""
      }`}
    >
      <div className="login-prompt-drag-region" data-tauri-drag-region />
      <div
        className={`login-route-content${
          isAuthSuccess ? " login-route-content--success" : ""
        }`}
      >
        {brandLogo ? (
          <div key={isWaitingForBrowser ? "loading" : "ready"} className={`login-brand-transition ${isWaitingForBrowser ? "login-brand-transition--loading" : "login-brand-transition--ready"}`}>
            <div className="login-brand-transition-ida"><SiteHeaderAnimatedLogo size={48} /></div>
            <div className="login-brand-transition-customer">{brandLogo}</div>
          </div>
        ) : <SiteHeaderAnimatedLogo />}
        <h2 className="error-state-title">{headingCopy}</h2>
        <p className="login-route-secondary-copy">
          {isAuthSuccess ? "Success. Preparing your workspace..." : reasonCopy}
        </p>

        <button
          className="google-signin-button"
          onClick={handleLogin}
          disabled={shouldDisablePrimaryCta}
        >
          {isAuthSuccess ? (
            <span className="loading-text">Redirecting...</span>
          ) : isWaitingForBrowser ? (
            <span className="loading-text">Waiting for browser...</span>
          ) : (
            <>
              <svg
                width="18"
                height="18"
                viewBox="0 0 18 18"
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                style={{ marginRight: "12px" }}
              >
                <path
                  d="M17.64 9.20454C17.64 8.56636 17.5827 7.95272 17.4764 7.36363H9V10.845H13.8436C13.635 11.97 13.0009 12.9231 12.0477 13.5613V15.8195H14.9564C16.6582 14.2527 17.64 11.9454 17.64 9.20454Z"
                  fill="#4285F4"
                />
                <path
                  d="M9 18C11.43 18 13.4673 17.1941 14.9564 15.8195L12.0477 13.5613C11.2418 14.1013 10.2109 14.4204 9 14.4204C6.65591 14.4204 4.67182 12.8372 3.96409 10.71H0.957275V13.0418C2.43818 15.9831 5.48182 18 9 18Z"
                  fill="#34A853"
                />
                <path
                  d="M3.96409 10.71C3.78409 10.17 3.68182 9.59318 3.68182 9C3.68182 8.40682 3.78409 7.83 3.96409 7.29V4.95818H0.957275C0.347727 6.17318 0 7.54772 0 9C0 10.4523 0.347727 11.8268 0.957275 13.0418L3.96409 10.71Z"
                  fill="#FBBC05"
                />
                <path
                  d="M9 3.57955C10.3214 3.57955 11.5077 4.03364 12.4405 4.92545L15.0218 2.34409C13.4632 0.891818 11.4259 0 9 0C5.48182 0 2.43818 2.01682 0.957275 4.95818L3.96409 7.29C4.67182 5.16273 6.65591 3.57955 9 3.57955Z"
                  fill="#EA4335"
                />
              </svg>
              Continue with Google
            </>
          )}
        </button>

        {secondaryCtaLinkHref && <p className="login-route-secondary-copy">
          {secondaryCtaLabel}{" "}
          <a
            href={secondaryCtaLinkHref}
            className="login-route-secondary-link"
            onClick={handleSecondaryAuthRouteClick}
          >
            {secondaryCtaLinkLabel}
          </a>
          {learnMoreUrl && <>{" or "}
          <a href={learnMoreUrl} target="_blank" rel="noreferrer" className="login-route-secondary-link">
            learn more
          </a></>}
          .
        </p>}
        {children}

        <button
          className="cancel-login-button"
          onClick={handleCancelLogin}
          style={{ visibility: isWaitingForBrowser ? "visible" : "hidden" }}
        >
          Cancel and try again
        </button>

        {error ? (
          <p className="login-error login-route-error">
            {error}
            {status === "error" ? (
              <button
                className="retry-link"
                onClick={() => {
                  setStatus("idle");
                  setError("");
                }}
              >
                Try again
              </button>
            ) : null}
          </p>
        ) : null}
      </div>
    </div>
  );
}
