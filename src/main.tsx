import React from "react";
import ReactDOM from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { invoke, isDesktop, openUrl, setWebviewZoom } from "./lib/platform";
import { queryClient } from "./lib/queryClient";
import { TauriQuerySync } from "./components/TauriQuerySync";
import { OpenSessionLinkPage } from "./components/OpenSessionLinkPage";
import { router } from "./router";
import { PanelHeaderButtonsCatalog } from "./components/design-system/PanelHeaderButtonsCatalog";
import { patchBtoaForUnicode } from "./utils/patchBtoa";
import { installFileDropNavigationGuard } from "./utils/fileDrop";
import {
  enableManualSplashMode,
  hideSplashScreenImmediately,
  showSplashScreen,
} from "./utils/splashScreen";

const WEBAPP_CONSOLE_BANNER = [
  "",
  "  ▀█▀ █▀▄ ▄▀█",
  "   █  █ █ █▀█",
  "  ▀▀▀ ▀▀  ▀ ▀",
  "",
  "  Internal Deal Assistant, Inc.",
  "",
].join("\n");

const setupWebappConsoleBanner = () => {
  if (isDesktop()) return;

  console.log(
    `%c${WEBAPP_CONSOLE_BANNER}`,
    "color: #587df9; font-weight: 700; font-family: Menlo, Monaco, Consolas, monospace;",
  );
};

// Performance instrumentation: mark the very start of app bootstrap
performance.mark("ida-bootstrap-start");

patchBtoaForUnicode();
const removeFileDropNavigationGuard = installFileDropNavigationGuard(window);
if (import.meta.hot) import.meta.hot.dispose(removeFileDropNavigationGuard);
setupWebappConsoleBanner();
document.documentElement.dataset.runtime = isDesktop() ? "desktop" : "web";

if (!isDesktop() && import.meta.env.PROD && "serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js").catch((error) => {
      console.warn("Unable to register Ida for offline use", error);
    });
  });
}

const isAuthStartupPath = (() => {
  if (typeof window === "undefined") return false;
  const normalizedPath = window.location.pathname.replace(/\/+$/, "") || "/";
  return normalizedPath === "/login" || normalizedPath === "/signup";
})();

const sharedSessionMatch = window.location.pathname.match(/^\/open\/session\/([^/?#]+)/);
const sharedSessionId = sharedSessionMatch ? decodeURIComponent(sharedSessionMatch[1]) : null;

const isDesignSystemPath =
  typeof window !== "undefined" &&
  window.location.pathname.replace(/\/+$/, "").startsWith("/design-system");

// Expose invoke globally for DevTools testing
(window as any).invoke = invoke;

// Expose React Query client for DevTools testing (dev builds only)
if (import.meta.env.DEV) {
  (window as any).__idaQueryClient = queryClient;
}

// The native window is already hidden until the document has loaded. Once it is
// shown, render the local-first shell immediately: desktop startup must never be
// gated by cloud reconciliation or a decorative fade. Browser startup retains
// the splash through local storage initialization and the first workspace sync.
const shouldShowStartupSplash =
  !isDesktop() && !isAuthStartupPath && !isDesignSystemPath && !sharedSessionId;

if (shouldShowStartupSplash) {
  enableManualSplashMode();
  showSplashScreen({ message: "Loading workspace", announceOnly: true });
} else {
  hideSplashScreenImmediately();
}

if (isDesktop()) {
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 3;
  const ZOOM_STEP = 0.1;
  const clampZoom = (value: number) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, value));

  const storedZoom = Number(localStorage.getItem("webviewZoomFactor") ?? "1");
  let currentZoom = Number.isFinite(storedZoom) ? clampZoom(storedZoom) : 1;

  const applyWebviewZoom = async (nextZoom: number) => {
    currentZoom = clampZoom(Math.round(nextZoom * 100) / 100);
    document.documentElement.style.setProperty("--webview-zoom-factor", currentZoom.toString());
    localStorage.setItem("webviewZoomFactor", currentZoom.toString());
    await setWebviewZoom(currentZoom);
  };

  void applyWebviewZoom(currentZoom).catch((error) => {
    console.error("Failed to apply initial webview zoom", error);
  });

  document.addEventListener(
    "keydown",
    (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey) return;

      const key = e.key;
      const code = e.code;
      if (key === "0" || code === "Digit0" || code === "Numpad0") {
        e.preventDefault();
        e.stopPropagation();
        void applyWebviewZoom(1);
        return;
      }

      if (key === "+" || key === "=" || code === "Equal" || code === "NumpadAdd") {
        e.preventDefault();
        e.stopPropagation();
        void applyWebviewZoom(currentZoom + ZOOM_STEP);
        return;
      }

      if (key === "-" || key === "_" || code === "Minus" || code === "NumpadSubtract") {
        e.preventDefault();
        e.stopPropagation();
        void applyWebviewZoom(currentZoom - ZOOM_STEP);
      }
    },
    true,
  );

  // Prevent pinch zoom in desktop webview to avoid zoom conflicts.
  document.addEventListener("wheel", (e) => {
    if (e.ctrlKey) {
      e.preventDefault();
    }
  }, { passive: false });

  // Also prevent gesture events (Safari/WebKit pinch).
  document.addEventListener("gesturestart", (e) => {
    e.preventDefault();
  }, { passive: false });

  document.addEventListener("gesturechange", (e) => {
    e.preventDefault();
  }, { passive: false });

  document.addEventListener("gestureend", (e) => {
    e.preventDefault();
  }, { passive: false });

  // Never let an external link navigate the Tauri webview itself.
  // Anything http/https/mailto/tel goes to the system browser via openUrl.
  // Bubble phase + defaultPrevented check so per-component handlers (e.g. the
  // notes editor's LinkClickPlugin) can still suppress this when they need to.
  const EXTERNAL_SCHEMES = /^(https?|mailto|tel):/i;
  const handleExternalLinkClick = (event: MouseEvent) => {
    if (event.defaultPrevented) return;
    if (event.button !== 0 && event.button !== 1) return;

    const link = (event.target as HTMLElement | null)?.closest?.("a");
    if (!link) return;

    const href = link.getAttribute("href");
    if (!href || !EXTERNAL_SCHEMES.test(href)) return;

    event.preventDefault();
    openUrl(href).catch((err) => {
      console.error("Failed to open external URL", href, err);
    });
  };

  document.addEventListener("click", handleExternalLinkClick);
  document.addEventListener("auxclick", handleExternalLinkClick);
}

ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
  <React.StrictMode>
    {(() => {
      if (sharedSessionId) {
        return <OpenSessionLinkPage cloudId={sharedSessionId} />;
      }

      if (isDesignSystemPath) {
        return <PanelHeaderButtonsCatalog />;
      }

      return (
        <QueryClientProvider client={queryClient}>
          <TauriQuerySync />
          <RouterProvider router={router} />
        </QueryClientProvider>
      );
    })()}
  </React.StrictMode>
);

// Performance instrumentation: mark after React tree is committed to DOM
performance.mark("ida-react-rendered");
performance.measure("ida-bootstrap-to-render", "ida-bootstrap-start", "ida-react-rendered");
if (import.meta.env.DEV) {
  const entry = performance.getEntriesByName("ida-bootstrap-to-render")[0];
  if (entry) console.log(`[perf] Bootstrap → React render: ${entry.duration.toFixed(1)}ms`);
}

// Record the first frame after React has had a chance to commit. This is the
// startup number that matters for the desktop contract: visible and able to
// accept input, independent of background cloud work.
window.requestAnimationFrame(() => {
  window.requestAnimationFrame(() => {
    performance.mark("ida-first-interactive-frame");
    try {
      performance.measure(
        "ida-bootstrap-to-interactive",
        "ida-bootstrap-start",
        "ida-first-interactive-frame",
      );
      if (import.meta.env.DEV) {
        const entry = performance.getEntriesByName(
          "ida-bootstrap-to-interactive",
        )[0];
        if (entry) {
          console.log(
            `[perf] Bootstrap → interactive frame: ${entry.duration.toFixed(1)}ms`,
          );
        }
      }
    } catch {
      // Ignore duplicate/missing marks during unusual hot-reload sequences.
    }
  });
});
