import { useEffect, useState, useRef } from "react";
import { invoke, listen, emit, isDesktop } from "./lib/platform";
import { DEFAULT_THEME } from "./hooks/useTheme";
import "./App.css";
import "./MeetingIndicatorWindow.css";

const CUSTOM_THEME_STORAGE_KEY = "ida-custom-theme";

type MeetingPlatform = "meet" | "zoom" | "teams" | "other";

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(hex.trim());
  if (!match) return null;
  const v = match[1];
  const full = v.length === 3 ? `${v[0]}${v[0]}${v[1]}${v[1]}${v[2]}${v[2]}` : v;
  return { r: parseInt(full.slice(0, 2), 16), g: parseInt(full.slice(2, 4), 16), b: parseInt(full.slice(4, 6), 16) };
}

function rgbToHsl(rgb: { r: number; g: number; b: number }) {
  const r = rgb.r / 255, g = rgb.g / 255, b = rgb.b / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), delta = max - min;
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
  return `hsla(${Math.round(clamp(h, 0, 360))}, ${Math.round(clamp(s, 0, 100))}%, ${Math.round(clamp(l, 0, 100))}%, ${clamp(a, 0, 1)})`;
}

function applyCustomTheme() {
  const fallback = { background: "#0d1117", accent: "#587df9", contrast: 60, swapSurfaces: false };
  let custom = fallback;
  try {
    const raw = localStorage.getItem(CUSTOM_THEME_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      custom = {
        background: typeof parsed.background === "string" ? parsed.background : fallback.background,
        accent: typeof parsed.accent === "string" ? parsed.accent : fallback.accent,
        contrast: typeof parsed.contrast === "number" ? clamp(parsed.contrast, 0, 100) : fallback.contrast,
        swapSurfaces: typeof parsed.swapSurfaces === "boolean" ? parsed.swapSurfaces : false,
      };
    }
  } catch { /* use fallback */ }

  const root = document.documentElement;
  const bgRgb = hexToRgb(custom.background);
  if (!bgRgb) return;
  const bgHsl = rgbToHsl(bgRgb);
  const accentRgb = hexToRgb(custom.accent);
  const accentHsl = accentRgb ? rgbToHsl(accentRgb) : { h: 220, s: 90, l: 60 };
  const t = custom.contrast / 100;
  const isDark = bgHsl.l < 55;

  root.setAttribute("data-custom-contrast", isDark ? "dark" : "light");
  root.style.setProperty("color-scheme", isDark ? "dark" : "light");

  const surfD1 = lerp(3, 9, t), surfD2 = lerp(7, 16, t);
  const s1L = isDark ? bgHsl.l + surfD1 : bgHsl.l - surfD1;
  const s2L = isDark ? bgHsl.l + surfD2 : bgHsl.l - surfD2;

  const textPL = isDark ? lerp(78, 96, t) : lerp(32, 10, t);
  const textSL = isDark ? textPL : lerp(46, 26, t);

  root.style.setProperty("--text-primary", hsla(0, 0, textPL, isDark ? 0.92 : 1));
  root.style.setProperty("--text-secondary", hsla(0, 0, textSL, isDark ? 0.78 : 0.78));

  const s1 = hsla(bgHsl.h, bgHsl.s, s1L, 0.98);
  const s2 = hsla(bgHsl.h, bgHsl.s, s2L, 0.98);
  root.style.setProperty("--surface-1", custom.swapSurfaces ? s2 : s1);
  root.style.setProperty("--surface-2", custom.swapSurfaces ? s1 : s2);

  const bA = lerp(isDark ? 0.10 : 0.14, isDark ? 0.22 : 0.28, t);
  root.style.setProperty("--border-1", hsla(0, 0, textPL, bA));
  root.style.setProperty("--hover-bg", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.06, 0.14, t)));
  root.style.setProperty("--menu-shadow", isDark ? "rgba(0, 0, 0, 0.4)" : "rgba(0, 0, 0, 0.08)");
}

function formatDuration(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function PlatformIcon({ platform }: { platform: MeetingPlatform }) {
  switch (platform) {
    case "meet":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M15.5 10.5V7.5C15.5 6.67 14.83 6 14 6H4C3.17 6 2.5 6.67 2.5 7.5V16.5C2.5 17.33 3.17 18 4 18H14C14.83 18 15.5 17.33 15.5 16.5V13.5L21.5 17V7L15.5 10.5Z" fill="#00AC47"/>
        </svg>
      );
    case "zoom":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M4 6C2.9 6 2 6.9 2 8V16C2 17.1 2.9 18 4 18H14C15.1 18 16 17.1 16 16V13L22 17V7L16 11V8C16 6.9 15.1 6 14 6H4Z" fill="#2D8CFF"/>
        </svg>
      );
    case "teams":
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <path d="M19.5 9.5C20.88 9.5 22 8.38 22 7C22 5.62 20.88 4.5 19.5 4.5C18.12 4.5 17 5.62 17 7C17 8.38 18.12 9.5 19.5 9.5ZM14 7C14 4.79 12.21 3 10 3C7.79 3 6 4.79 6 7C6 9.21 7.79 11 10 11C12.21 11 14 9.21 14 7ZM19.5 11C17.57 11 16 12.57 16 14.5V18H23V14.5C23 12.57 21.43 11 19.5 11ZM10 13C6.69 13 1 14.69 1 18V21H19V18C19 14.69 13.31 13 10 13Z" fill="#5059C9"/>
        </svg>
      );
    default:
      return (
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none">
          <circle cx="12" cy="12" r="8" stroke="currentColor" strokeWidth="2" fill="none" opacity="0.5"/>
          <circle cx="12" cy="12" r="3" fill="currentColor" opacity="0.5"/>
        </svg>
      );
  }
}

export function MeetingIndicatorWindow() {
  const params = new URLSearchParams(window.location.search);
  const platform = (params.get("platform") || "other") as MeetingPlatform;
  const eventEnd = params.get("end") || "";
  const windowLabel = params.get("label") || "";
  const theme = params.get("theme") || DEFAULT_THEME;
  const eventId = params.get("eventId") || "";

  const [isRecording, setIsRecording] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const recordingStartedAtRef = useRef<number | null>(null);
  const accumulatedSecondsRef = useRef(0);

  // Apply theme
  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    if (theme === "custom") applyCustomTheme();
  }, [theme]);

  // Recording timer: starts when recording starts, remains at 0:00 before first recording.
  useEffect(() => {
    if (isRecording) {
      if (recordingStartedAtRef.current === null) {
        recordingStartedAtRef.current = Date.now();
      }

      const timer = window.setInterval(() => {
        const startedAt = recordingStartedAtRef.current ?? Date.now();
        const sessionSeconds = Math.floor((Date.now() - startedAt) / 1000);
        setElapsed(accumulatedSecondsRef.current + Math.max(0, sessionSeconds));
      }, 1000);

      return () => clearInterval(timer);
    }

    if (recordingStartedAtRef.current !== null) {
      const sessionSeconds = Math.floor((Date.now() - recordingStartedAtRef.current) / 1000);
      accumulatedSecondsRef.current += Math.max(0, sessionSeconds);
      recordingStartedAtRef.current = null;
      setElapsed(accumulatedSecondsRef.current);
    }

    // Keep 0:00 before recording ever starts; keep frozen elapsed when paused.
    return;
  }, [isRecording]);

  // Auto-close when meeting ends
  useEffect(() => {
    if (!eventEnd) return;
    const endMs = new Date(eventEnd).getTime();

    const check = setInterval(() => {
      if (Date.now() > endMs + 5 * 60 * 1000) { // 5 min grace period after meeting end
        closeWindow();
      }
    }, 30000);

    return () => clearInterval(check);
  }, [eventEnd]);

  // Listen for recording state changes from main app
  useEffect(() => {
    const unlisten = listen<{ is_recording: boolean }>("meeting-indicator-state", (event) => {
      setIsRecording(event.payload.is_recording);
    });
    return () => { unlisten.then(fn => fn()).catch(() => {}); };
  }, []);

  // Listen for close command
  useEffect(() => {
    const unlisten = listen("meeting-indicator-close", () => {
      closeWindow();
    });
    return () => { unlisten.then(fn => fn()).catch(() => {}); };
  }, []);

  const closeWindow = async () => {
    try {
      await invoke("close_notification_window", { label: windowLabel });
    } catch (error) {
      console.error("[MeetingIndicator] Error closing:", error);
    }
  };

  const handleRecordToggle = async () => {
    try {
      // Emit event to main window to toggle recording
      await emit("meeting-indicator-toggle-record", { event_id: eventId });
    } catch (error) {
      console.error("[MeetingIndicator] Error toggling record:", error);
    }
  };

  const handleClose = async () => {
    await closeWindow();
  };

  const statusText = isRecording
    ? formatDuration(elapsed)
    : elapsed > 0
      ? "Resume"
      : "Record";

  const statusTitle = isRecording
    ? "Recording in progress"
    : elapsed > 0
      ? `Resume recording with Ida (paused at ${formatDuration(elapsed)})`
      : "Record with Ida";

  return (
    <div
      className="meeting-indicator"
      data-tauri-drag-region
    >
      <div className="indicator-content" data-tauri-drag-region>
        <PlatformIcon platform={platform} />
        <span
          className={`indicator-status ${isRecording ? "recording" : elapsed > 0 ? "paused" : "ready"}`}
          title={statusTitle}
          data-tauri-drag-region
        >
          {statusText}
        </span>
      </div>

      <div className="indicator-actions">
        {isDesktop() && (
          <button
            className={`indicator-btn ${isRecording ? "stop" : "record"}`}
            onClick={handleRecordToggle}
            title={isRecording ? "Stop recording with Ida" : "Record with Ida"}
          >
            {isRecording ? (
              <svg width="12" height="12" viewBox="0 0 12 12">
                <rect x="2" y="2" width="8" height="8" rx="1" fill="currentColor"/>
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 12 12">
                <circle cx="6" cy="6" r="5" fill="#ef4444"/>
              </svg>
            )}
          </button>
        )}
        <button
          className="indicator-btn close"
          onClick={handleClose}
          title="Dismiss"
        >
          <svg width="10" height="10" viewBox="0 0 10 10">
            <path d="M2 2L8 8M8 2L2 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round"/>
          </svg>
        </button>
      </div>
    </div>
  );
}
