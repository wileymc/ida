import { useEffect, useState } from "react";
import { Theme } from "./useTheme";
import "./ThemeSwitcher.css";

// 0..100 (higher = higher contrast)
type CustomThemeContrast = number;

const CUSTOM_THEME_STORAGE_KEY = "ida-custom-theme";
const CUSTOM_THEME_DEFAULTS = {
  background: "#0d1117",
  accent: "#587df9",
  contrast: 60,
  swapSurfaces: false,
};

function normalizeHexColor(value: string): string | null {
  const trimmed = value.trim();
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(trimmed);
  if (!match) return null;

  const hex = match[1].toLowerCase();
  if (hex.length === 3) {
    const expanded = `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
    return `#${expanded}`;
  }
  return `#${hex}`;
}

function readCustomThemeFromStorage(): {
  background: string;
  accent: string;
  contrast: CustomThemeContrast;
  swapSurfaces: boolean;
} {
  const fallback = CUSTOM_THEME_DEFAULTS;

  const raw = localStorage.getItem(CUSTOM_THEME_STORAGE_KEY);
  if (!raw) return fallback;

  try {
    const parsed = JSON.parse(raw) as {
      background?: unknown;
      accent?: unknown;
      contrast?: unknown;
      swapSurfaces?: unknown;
    };
    const background = typeof parsed.background === "string" ? parsed.background : fallback.background;
    const accent = typeof parsed.accent === "string" ? parsed.accent : fallback.accent;

    let contrast = fallback.contrast;
    if (typeof parsed.contrast === "number" && Number.isFinite(parsed.contrast)) {
      contrast = parsed.contrast;
    } else if (parsed.contrast === "dark" || parsed.contrast === "light") {
      // Backward compat for older stored values
      contrast = fallback.contrast;
    }

    contrast = Math.max(0, Math.min(100, contrast));
    const swapSurfaces = typeof parsed.swapSurfaces === "boolean" ? parsed.swapSurfaces : fallback.swapSurfaces;
    return { background, accent, contrast, swapSurfaces };
  } catch {
    return fallback;
  }
}

function writeCustomThemeToStorage(next: {
  background: string;
  accent: string;
  contrast: CustomThemeContrast;
  swapSurfaces: boolean;
}) {
  localStorage.setItem(CUSTOM_THEME_STORAGE_KEY, JSON.stringify(next));
  window.dispatchEvent(new Event("ida-custom-theme-changed"));
}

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

interface ThemeConfig {
  id: Theme;
  name: string;
  background: string;
  surface: string;
  chrome?: string;
  text: string;
  textSecondary: string;
  accent: string;
  isDark: boolean;
}

// Dark themes
const darkThemes: ThemeConfig[] = [
  {
    id: "liquid-glass",
    name: "Liquid Glass Dark",
    background: "linear-gradient(145deg, #394660, #22252e 60%, #534461)",
    surface: "#1c1d21",
    chrome: "rgb(19 21 27 / 0.56)",
    text: "#f5f6f8",
    textSecondary: "#c7cad3",
    accent: "#82aaff",
    isDark: true,
  },
  {
    id: "codex",
    name: "Codex",
    background: "#111111",
    surface: "#1a1a1a",
    text: "#fcfcfc",
    textSecondary: "rgba(252, 252, 252, 0.72)",
    accent: "#0169cc",
    isDark: true,
  },
  {
    id: "lobster",
    name: "Lobster",
    background: "#111827",
    surface: "#181e2b",
    text: "#e4e4e7",
    textSecondary: "rgba(228, 228, 231, 0.72)",
    accent: "#ff5c5c",
    isDark: true,
  },
  {
    id: "ida",
    name: "Ida",
    background: "linear-gradient(135deg, #1a1a2e 0%, #16213e 100%)",
    surface: "rgba(30, 30, 46, 0.98)",
    text: "rgba(255, 255, 255, 0.9)",
    textSecondary: "rgba(255, 255, 255, 0.7)",
    accent: "#587df9",
    isDark: true,
  },
  {
    id: "dark",
    name: "Dark",
    background: "linear-gradient(135deg, #0a0c10 0%, #0d1117 100%)",
    surface: "rgb(9, 9, 9)",
    text: "#f0f6fc",
    textSecondary: "#c9d1d9",
    accent: "#6b8afc",
    isDark: true,
  },
  {
    id: "abyss",
    name: "Abyss",
    background: "linear-gradient(135deg, #05161a 0%, #0a2530 100%)",
    surface: "rgba(10, 37, 48, 0.98)",
    text: "#d4f1f4",
    textSecondary: "#89c9d1",
    accent: "#06b2cd",
    isDark: true,
  },
  {
    id: "violet",
    name: "T3",
    background: "linear-gradient(135deg, #0d0610 0%, #1a0c1c 100%)",
    surface: "#15111a",
    text: "#f2e1f4",
    textSecondary: "#c9a8c9",
    accent: "#e33f86",
    isDark: true,
  },
  {
    id: "dracula",
    name: "Dracula",
    background: "linear-gradient(135deg, #282a36 0%, #1e1f29 100%)",
    surface: "#21222c",
    text: "#f8f8f2",
    textSecondary: "#6272a4",
    accent: "#bd93f9",
    isDark: true,
  },
  {
    id: "atom-one-dark",
    name: "Atom One Dark",
    background: "linear-gradient(135deg, #282c34 0%, #21252b 100%)",
    surface: "#21252b",
    text: "#abb2bf",
    textSecondary: "#9da5b4",
    accent: "#528bff",
    isDark: true,
  },
  {
    id: "ayu",
    name: "Ayu",
    background: "#10141c",
    surface: "#161b24",
    text: "#bfbdb6",
    textSecondary: "#9da3ad",
    accent: "#e6b450",
    isDark: true,
  },
  {
    id: "linear",
    name: "Linear",
    background: "#0f0f11",
    surface: "#1b1c20",
    text: "#e3e4e6",
    textSecondary: "#a6a8b2",
    accent: "#606acc",
    isDark: true,
  },
  {
    id: "tokyo-night",
    name: "Tokyo Night",
    background: "#1a1b26",
    surface: "#242536",
    text: "#e0e6ff",
    textSecondary: "#bec8e8",
    accent: "#3d59a1",
    isDark: true,
  },
];

// Light themes
const lightThemes: ThemeConfig[] = [
  {
    id: "liquid-glass-light",
    name: "Liquid Glass Light",
    background: "linear-gradient(145deg, #b6c8e6, #edf1f7 58%, #d3c5e6)",
    surface: "#ffffff",
    chrome: "rgb(255 255 255 / 0.28)",
    text: "#191b20",
    textSecondary: "#3e4552",
    accent: "#2458b9",
    isDark: false,
  },
  {
    id: "codex-light",
    name: "Codex Light",
    background: "#f4f5f7",
    surface: "#ffffff",
    text: "#1a1c1f",
    textSecondary: "rgba(26, 28, 31, 0.72)",
    accent: "#339cff",
    isDark: false,
  },
  {
    id: "raycast-light",
    name: "Raycast Light",
    background: "#f5f5f5",
    surface: "#ffffff",
    text: "#030303",
    textSecondary: "rgba(3, 3, 3, 0.72)",
    accent: "#ff6363",
    isDark: false,
  },
  {
    id: "linear-light",
    name: "Linear Light",
    background: "#fcfcfd",
    surface: "#f4f4f7",
    text: "#1b1b1b",
    textSecondary: "#545663",
    accent: "#5e6ad2",
    isDark: false,
  },
  {
    id: "vercel-light",
    name: "Vercel Light",
    background: "#ffffff",
    surface: "#f7f7f7",
    text: "#171717",
    textSecondary: "#525252",
    accent: "#006aff",
    isDark: false,
  },
  {
    id: "light",
    name: "Light",
    background: "linear-gradient(135deg, #fefefe 0%, #faf9f7 100%)",
    surface: "rgba(255, 255, 255, 0.974)",
    text: "#1a1a1a",
    textSecondary: "#555555",
    accent: "#2563eb",
    isDark: false,
  },
  {
    id: "atom-one-light",
    name: "Atom One Light",
    background: "linear-gradient(135deg, #fafafa 0%, #ededed 100%)",
    surface: "#fafafa",
    text: "#383a42",
    textSecondary: "#696c77",
    accent: "#526fff",
    isDark: false,
  },
  {
    id: "sunrise",
    name: "Sunrise",
    background: "linear-gradient(135deg, #f0f9ff 0%, #fff7ed 100%)",
    surface: "rgba(255, 255, 255, 0.98)",
    text: "#1e293b",
    textSecondary: "#475569",
    accent: "#0ea5e9",
    isDark: false,
  },
  {
    id: "flatui",
    name: "Flat UI",
    background: "linear-gradient(135deg, #ecf0f1 0%, #ffffff 100%)",
    surface: "#ffffff",
    text: "#2c3e50",
    textSecondary: "#7f8c8d",
    accent: "#1abc9c",
    isDark: false,
  },
  {
    id: "feather",
    name: "Feather",
    background: "linear-gradient(135deg, #ffffff 0%, #fcfcfc 100%)",
    surface: "#ffffff",
    text: "#395063",
    textSecondary: "#6b7a85",
    accent: "#2F6F9F",
    isDark: false,
  },
  {
    id: "pink-light",
    name: "Rose Blush",
    background: "linear-gradient(135deg, #fff5f8 0%, #fdf2f8 100%)",
    surface: "rgba(255, 255, 255, 0.98)",
    text: "#4a1942",
    textSecondary: "#831843",
    accent: "#db2777",
    isDark: false,
  },
];

// Combined themes for backward compatibility
const themes: ThemeConfig[] = [...darkThemes, ...lightThemes];

// Export for use in UI
export { darkThemes, lightThemes, themes };
export type { ThemeConfig };

interface ThemeSwitcherProps {
  currentTheme: Theme;
  onThemeChange: (theme: Theme) => void;
}

export function ThemeSwitcher({
  currentTheme,
  onThemeChange,
}: ThemeSwitcherProps) {
  const initialCustom = readCustomThemeFromStorage();
  const [customBackground, setCustomBackground] = useState(initialCustom.background);
  const [customAccent, setCustomAccent] = useState(initialCustom.accent);
  const [customContrast, setCustomContrast] = useState<CustomThemeContrast>(initialCustom.contrast);
  const [customSwapSurfaces, setCustomSwapSurfaces] = useState<boolean>(initialCustom.swapSurfaces);

  const normalizedBackground = normalizeHexColor(customBackground) ?? CUSTOM_THEME_DEFAULTS.background;
  const normalizedAccent = normalizeHexColor(customAccent) ?? CUSTOM_THEME_DEFAULTS.accent;

  // Keep local state in sync if something else updates localStorage (rare, but cheap).
  useEffect(() => {
    const handler = () => {
      const latest = readCustomThemeFromStorage();
      setCustomBackground(latest.background);
      setCustomAccent(latest.accent);
      setCustomContrast(latest.contrast);
      setCustomSwapSurfaces(latest.swapSurfaces);
    };
    window.addEventListener("storage", handler);
    window.addEventListener("ida-custom-theme-changed", handler);
    return () => {
      window.removeEventListener("storage", handler);
      window.removeEventListener("ida-custom-theme-changed", handler);
    };
  }, []);

  // Preview helpers for the Custom theme card.
  const customPreviewBgHsl = (() => {
    const rgb = hexToRgb(normalizedBackground);
    return rgb ? rgbToHsl(rgb) : { h: 220, s: 20, l: 10 };
  })();
  const customPreviewIsDarkBase = customPreviewBgHsl.l < 55;
  const customPreviewT = clamp(customContrast, 0, 100) / 100;

  const customThemeConfig: ThemeConfig = {
    id: "custom",
    name: "Custom",
    background: normalizedBackground,
    surface:
      hsla(
        customPreviewBgHsl.h,
        customPreviewBgHsl.s,
        customPreviewIsDarkBase
          ? customPreviewBgHsl.l + lerp(4, 10, customPreviewT)
          : customPreviewBgHsl.l - lerp(4, 10, customPreviewT),
        0.98
      ),
    text: customPreviewIsDarkBase ? "rgba(255, 255, 255, 0.9)" : "#1a1a1a",
    textSecondary:
      customPreviewIsDarkBase ? "rgba(255, 255, 255, 0.7)" : "rgba(0, 0, 0, 0.62)",
    accent: normalizedAccent,
    isDark: customPreviewIsDarkBase,
  };

  const renderThemeCard = (theme: ThemeConfig) => (
    <button
      key={theme.id}
      className={`theme-preview-card ${currentTheme === theme.id ? "active" : ""}`}
      onClick={() => onThemeChange(theme.id)}
      aria-label={`${theme.name} Theme`}
      aria-pressed={currentTheme === theme.id}
    >
      <div
        className="theme-preview"
        style={{ background: theme.background }}
      >
        {/* Mini app preview */}
        <div className="preview-sidebar" style={{ background: theme.chrome ?? theme.surface }}>
          <div className="preview-nav-item" style={{ background: theme.accent }} />
          <div className="preview-nav-item" style={{ background: `${theme.textSecondary}40` }} />
          <div className="preview-nav-item" style={{ background: `${theme.textSecondary}40` }} />
        </div>
        <div className="preview-content">
          <div className="preview-header" style={{ background: theme.chrome ?? theme.surface }}>
            <div className="preview-title" style={{ background: theme.text }} />
          </div>
          <div className="preview-body" style={theme.chrome ? { background: theme.surface, borderRadius: 4 } : undefined}>
            <div className="preview-text-line" style={{ background: `${theme.text}60` }} />
            <div className="preview-text-line short" style={{ background: `${theme.text}40` }} />
            <div className="preview-button" style={{ background: theme.accent }} />
          </div>
        </div>
      </div>
      <div className="theme-info">
        <span className="theme-name">{theme.name}</span>
        {currentTheme === theme.id && (
          <svg
            className="theme-check"
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="3"
          >
            <polyline points="20 6 9 17 4 12" />
          </svg>
        )}
      </div>
    </button>
  );

  return (
    <div className="theme-switcher">
      <div className="theme-section">
        <div className="theme-section-header">
          <span className="theme-section-title">Dark</span>
        </div>
        <div className="theme-section-grid">
          {darkThemes.map(renderThemeCard)}
        </div>
      </div>
      <div className="theme-section">
        <div className="theme-section-header">
          <span className="theme-section-title">Light</span>
        </div>
        <div className="theme-section-grid">
          {lightThemes.map(renderThemeCard)}
        </div>
      </div>

      <div className="theme-section">
        <div className="theme-section-header">
          <span className="theme-section-title">Custom</span>
        </div>
        <div className="theme-section-grid">
          {renderThemeCard(customThemeConfig)}
        </div>

        <div className="custom-theme-controls" aria-label="Custom theme settings">
          <div className="custom-theme-row">
            <div className="custom-theme-row-label">Accent</div>
            <div className="custom-theme-row-control">
              <input
                id="custom-theme-accent"
                type="color"
                value={normalizedAccent}
                onChange={(e) => {
                  const normalized = normalizeHexColor(e.target.value);
                  if (!normalized) return;
                  setCustomAccent(normalized);
                  writeCustomThemeToStorage({
                    background: normalizedBackground,
                    accent: normalized,
                    contrast: clamp(customContrast, 0, 100),
                    swapSurfaces: customSwapSurfaces,
                  });
                }}
                aria-label="Custom accent color"
              />
              <input
                type="text"
                value={customAccent}
                onChange={(e) => setCustomAccent(e.target.value)}
                onBlur={() => {
                  const normalized = normalizeHexColor(customAccent);
                  if (!normalized) {
                    setCustomAccent(readCustomThemeFromStorage().accent);
                    return;
                  }
                  setCustomAccent(normalized);
                  writeCustomThemeToStorage({
                    background: normalizedBackground,
                    accent: normalized,
                    contrast: clamp(customContrast, 0, 100),
                    swapSurfaces: customSwapSurfaces,
                  });
                }}
                placeholder="#587df9"
                className="custom-theme-text-input"
                aria-label="Custom accent hex"
              />
            </div>
          </div>

          <div className="custom-theme-row">
            <div className="custom-theme-row-label">Background</div>
            <div className="custom-theme-row-control">
              <input
                id="custom-theme-background"
                type="color"
                value={normalizedBackground}
                onChange={(e) => {
                  const normalized = normalizeHexColor(e.target.value);
                  if (!normalized) return;
                  setCustomBackground(normalized);
                  writeCustomThemeToStorage({
                    background: normalized,
                    accent: normalizedAccent,
                    contrast: clamp(customContrast, 0, 100),
                    swapSurfaces: customSwapSurfaces,
                  });
                }}
                aria-label="Custom background color"
              />
              <input
                type="text"
                value={customBackground}
                onChange={(e) => setCustomBackground(e.target.value)}
                onBlur={() => {
                  const normalized = normalizeHexColor(customBackground);
                  if (!normalized) {
                    setCustomBackground(readCustomThemeFromStorage().background);
                    return;
                  }
                  setCustomBackground(normalized);
                  writeCustomThemeToStorage({
                    background: normalized,
                    accent: normalizedAccent,
                    contrast: clamp(customContrast, 0, 100),
                    swapSurfaces: customSwapSurfaces,
                  });
                }}
                placeholder="#0d1117"
                className="custom-theme-text-input"
                aria-label="Custom background hex"
              />
            </div>
          </div>

          <div className="custom-theme-row">
            <div className="custom-theme-row-label">Contrast</div>
            <div className="custom-theme-row-control">
              <div className="custom-theme-contrast">
                <div className="custom-theme-contrast-labels" aria-hidden="true">
                  <span>Low</span>
                  <span>High</span>
                </div>
                <input
                  id="custom-theme-contrast"
                  className="custom-theme-contrast-slider"
                  type="range"
                  min={0}
                  max={100}
                  step={1}
                  value={customContrast}
                  onChange={(e) => {
                    const next = Number(e.target.value);
                    setCustomContrast(next);
                    writeCustomThemeToStorage({
                      background: normalizedBackground,
                      accent: normalizedAccent,
                      contrast: Number.isFinite(next) ? clamp(next, 0, 100) : CUSTOM_THEME_DEFAULTS.contrast,
                      swapSurfaces: customSwapSurfaces,
                    });
                  }}
                  aria-label="Custom contrast"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={customContrast}
                  aria-valuetext={`${customContrast}`}
                />
              </div>
            </div>
          </div>

          <div className="custom-theme-row">
            <div className="custom-theme-row-label">Swap surfaces</div>
            <div className="custom-theme-row-control">
              <label className="custom-theme-checkbox">
                <input
                  type="checkbox"
                  checked={customSwapSurfaces}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setCustomSwapSurfaces(next);
                    writeCustomThemeToStorage({
                      background: normalizedBackground,
                      accent: normalizedAccent,
                      contrast: clamp(customContrast, 0, 100),
                      swapSurfaces: next,
                    });
                  }}
                  aria-label="Swap derived surfaces"
                />
              </label>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
