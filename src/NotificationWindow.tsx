import { useEffect } from "react";
import { invoke, openUrl } from "./lib/platform";
import { DEFAULT_THEME } from "./hooks/useTheme";
import "./App.css";
import "./NotificationWindow.css";
const CUSTOM_THEME_STORAGE_KEY = "ida-custom-theme";

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const trimmed = hex.trim();
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed);
  if (!match) return null;
  const value = match[1];
  const full = value.length === 3 ? `${value[0]}${value[0]}${value[1]}${value[1]}${value[2]}${value[2]}` : value;
  const r = parseInt(full.slice(0, 2), 16);
  const g = parseInt(full.slice(2, 4), 16);
  const b = parseInt(full.slice(4, 6), 16);
  return { r, g, b };
}

function rgbToHsl(rgb: { r: number; g: number; b: number }): { h: number; s: number; l: number } {
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;

  let h = 0;
  if (delta !== 0) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }

  const l = (max + min) / 2;
  const s = delta === 0 ? 0 : delta / (1 - Math.abs(2 * l - 1));
  return { h, s: s * 100, l: l * 100 };
}

function hsla(h: number, s: number, l: number, a: number) {
  const hh = Math.round(clamp(h, 0, 360));
  const ss = Math.round(clamp(s, 0, 100));
  const ll = Math.round(clamp(l, 0, 100));
  const aa = clamp(a, 0, 1);
  return `hsla(${hh}, ${ss}%, ${ll}%, ${aa})`;
}

// 0..100 (higher = higher contrast)
type CustomThemeContrastValue = number;

function readCustomThemeFromStorage(): {
  background: string;
  accent: string;
  contrast: CustomThemeContrastValue;
  swapSurfaces: boolean;
} {
  const fallback = {
    background: "#0d1117",
    accent: "#587df9",
    contrast: 60,
    swapSurfaces: false,
  };

  const raw = localStorage.getItem(CUSTOM_THEME_STORAGE_KEY);
  if (!raw) return fallback;
  try {
    const parsed = JSON.parse(raw) as {
      background?: unknown;
      accent?: unknown;
      contrast?: unknown;
      swapSurfaces?: unknown;
    };

    let contrast = fallback.contrast;
    if (typeof parsed.contrast === "number" && Number.isFinite(parsed.contrast)) {
      contrast = parsed.contrast;
    } else if (parsed.contrast === "dark" || parsed.contrast === "light") {
      // Backward compat
      contrast = fallback.contrast;
    }

    contrast = clamp(contrast, 0, 100);
    return {
      background: typeof parsed.background === "string" ? parsed.background : fallback.background,
      accent: typeof parsed.accent === "string" ? parsed.accent : fallback.accent,
      contrast,
      swapSurfaces: typeof parsed.swapSurfaces === "boolean" ? parsed.swapSurfaces : fallback.swapSurfaces,
    };
  } catch {
    return fallback;
  }
}

function applyCustomThemeToDocument(custom: {
  background: string;
  accent: string;
  contrast: CustomThemeContrastValue;
  swapSurfaces: boolean;
}) {
  const root = document.documentElement;
  root.style.setProperty("--custom-bg", custom.background);
  root.style.setProperty("--custom-accent", custom.accent);

  const bgRgb = hexToRgb(custom.background);
  if (!bgRgb) return;
  const bgHsl = rgbToHsl(bgRgb);
  const accentRgb = hexToRgb(custom.accent);
  const accentHsl = accentRgb ? rgbToHsl(accentRgb) : { h: 220, s: 90, l: 60 };
  const t = clamp(custom.contrast, 0, 100) / 100;

  const isDarkBase = bgHsl.l < 55;
  root.setAttribute("data-custom-contrast", isDarkBase ? "dark" : "light");
  root.style.setProperty("color-scheme", isDarkBase ? "dark" : "light");

  const bgL = bgHsl.l;
  const surfaceDelta1 = lerp(3, 9, t);
  const surfaceDelta2 = lerp(7, 16, t);
  const surfaceDelta3 = lerp(10, 22, t);

  const surface1L = isDarkBase ? bgL + surfaceDelta1 : bgL - surfaceDelta1;
  const surface2L = isDarkBase ? bgL + surfaceDelta2 : bgL - surfaceDelta2;
  const surface3L = isDarkBase ? bgL + surfaceDelta3 : bgL - surfaceDelta3;

  const textPrimaryL = isDarkBase ? lerp(78, 96, t) : lerp(32, 10, t);
  const textSecondaryL = isDarkBase ? textPrimaryL : lerp(46, 26, t);
  const textTertiaryL = isDarkBase ? textPrimaryL : lerp(62, 40, t);

  root.style.setProperty("--text-primary", hsla(0, 0, textPrimaryL, isDarkBase ? 0.92 : 1));
  root.style.setProperty("--text-secondary", hsla(0, 0, textSecondaryL, isDarkBase ? 0.78 : 0.78));
  root.style.setProperty("--text-tertiary", hsla(0, 0, textTertiaryL, isDarkBase ? 0.42 : 0.58));

  const surface1Css = hsla(bgHsl.h, bgHsl.s, surface1L, 0.98);
  const surface2Css = hsla(bgHsl.h, bgHsl.s, surface2L, 0.98);
  root.style.setProperty("--surface-1", custom.swapSurfaces ? surface2Css : surface1Css);
  root.style.setProperty("--surface-2", custom.swapSurfaces ? surface1Css : surface2Css);
  root.style.setProperty("--surface-3", hsla(bgHsl.h, bgHsl.s, surface3L, lerp(0.22, 0.5, t)));

  const borderAlpha1 = lerp(isDarkBase ? 0.10 : 0.14, isDarkBase ? 0.22 : 0.28, t);
  const borderAlpha2 = lerp(isDarkBase ? 0.16 : 0.18, isDarkBase ? 0.32 : 0.36, t);
  root.style.setProperty("--border-1", hsla(0, 0, textPrimaryL, borderAlpha1));
  root.style.setProperty("--border-2", hsla(0, 0, textPrimaryL, borderAlpha2));

  root.style.setProperty("--hover-bg", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.06, 0.14, t)));
  root.style.setProperty("--menu-shadow", isDarkBase ? "rgba(0, 0, 0, 0.4)" : "rgba(0, 0, 0, 0.08)");

  root.style.setProperty("--selection-bg", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.22, 0.38, t)));
  root.style.setProperty("--selection-text", isDarkBase ? "#ffffff" : "#1a1a1a");
}

export function NotificationWindow() {
  const urlParams = new URLSearchParams(window.location.search);
  const title = urlParams.get("title") || "Meeting";
  const time = urlParams.get("time") || "";
  const meetLink = urlParams.get("meetLink") || "";
  const windowLabel = urlParams.get("label") || "";
  const theme = urlParams.get("theme") || DEFAULT_THEME;
  const minutesUntilRaw = urlParams.get("minutesUntil");
  const minutesUntilParsed = minutesUntilRaw ? parseInt(minutesUntilRaw, 10) : NaN;
  const minutesUntil = Number.isFinite(minutesUntilParsed) && minutesUntilParsed > 0 ? minutesUntilParsed : 1;
  const soonLabel = `Meeting in ${minutesUntil} ${minutesUntil === 1 ? "minute" : "minutes"}`;

  useEffect(() => {
    // Apply theme
    document.documentElement.setAttribute("data-theme", theme);

    if (theme === "custom") {
      applyCustomThemeToDocument(readCustomThemeFromStorage());
    }
  }, [theme]);

  useEffect(() => {
    // Auto-close after 10 seconds
    const timer = setTimeout(() => {
      closeWindow();
    }, 10000);

    return () => clearTimeout(timer);
  }, []);

  const closeWindow = async () => {
    try {
      await invoke("close_notification_window", { label: windowLabel });
    } catch (error) {
      console.error("[Notification] Error closing window:", error);
    }
  };

  const handleJoin = async () => {
    console.log("[Notification] Join clicked");
    if (meetLink) {
      try {
        await openUrl(meetLink);
      } catch (error) {
        console.error("[Notification] Error opening URL:", error);
      }
    }
    closeWindow();
  };

  const handleDismiss = () => {
    console.log("[Notification] Dismiss clicked");
    closeWindow();
  };

  return (
    <div className="notification-window">
      <div className="notification-body">
        <div className="notification-title">{title}</div>
        <div className="notification-meta">
          <span className="notification-soon">{soonLabel}</span>
          <span className="notification-divider">·</span>
          <span className="notification-time">{time}</span>
        </div>
      </div>
      <div className="notification-actions">
        {meetLink && (
          <button onClick={handleJoin} className="notification-btn join">
            Join
          </button>
        )}
        <button onClick={handleDismiss} className="notification-btn dismiss">
          Dismiss
        </button>
      </div>
      <div className="notification-timeout-bar">
        <div className="notification-timeout-progress" />
      </div>
    </div>
  );
}
