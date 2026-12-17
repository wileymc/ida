import { useState, useEffect, useRef } from "react";


export type Theme =
  | "codex"
  | "lobster"
  | "dark"
  | "liquid-glass"
  | "liquid-glass-light"
  | "codex-light"
  | "raycast-light"
  | "linear-light"
  | "vercel-light"
  | "light"
  | "ida"
  | "abyss"
  | "violet"
  | "sunrise"
  | "flatui"
  | "feather"
  | "dracula"
  | "atom-one-dark"
  | "ayu"
  | "linear"
  | "tokyo-night"
  | "atom-one-light"
  | "pink-light"
  | "custom";

export const DEFAULT_THEME = "dark" satisfies Theme;

// 0..100, where higher = higher contrast (stronger separation between background/surfaces/text)
type CustomThemeContrast = number;

const CUSTOM_THEME_STORAGE_KEY = "ida-custom-theme";

const BROWSER_THEME_COLORS: Record<Exclude<Theme, "custom">, string> = {
  ida: "#1a1a2e",
  codex: "#060606",
  lobster: "#111827",
  dark: "#0a0c10",
  "liquid-glass": "#22252e",
  "liquid-glass-light": "#e7eaf1",
  abyss: "#05161a",
  violet: "#0d0610",
  dracula: "#282a36",
  "atom-one-dark": "#282c34",
  ayu: "#10141c",
  linear: "#0f0f11",
  "tokyo-night": "#1a1b26",
  light: "#fefefe",
  "codex-light": "#f4f5f7",
  "raycast-light": "#f5f5f5",
  "linear-light": "#fcfcfd",
  "vercel-light": "#ffffff",
  "atom-one-light": "#fafafa",
  sunrise: "#f0f9ff",
  flatui: "#ecf0f1",
  feather: "#ffffff",
  "pink-light": "#fff5f8",
};

function setBrowserThemeColor(theme: Theme, customBackground?: string) {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) return;

  const color = theme === "custom"
    ? (hexToRgb(customBackground ?? "") ? customBackground : BROWSER_THEME_COLORS[DEFAULT_THEME])
    : BROWSER_THEME_COLORS[theme];
  meta.content = color ?? BROWSER_THEME_COLORS[DEFAULT_THEME];
}

function toOpaqueRgbCssColor(input: string): string | null {
  const value = input.trim();
  if (!value) return null;
  if (!document.body) return null;

  // Use the browser's color parser to normalize to rgb/rgba.
  const probe = document.createElement("div");
  probe.style.backgroundColor = "transparent";
  probe.style.backgroundColor = value;

  // If the browser rejects the color, it will keep the previous value.
  if (probe.style.backgroundColor === "transparent" && value !== "transparent") {
    return null;
  }

  probe.style.position = "fixed";
  probe.style.left = "-9999px";
  probe.style.top = "-9999px";
  probe.style.width = "1px";
  probe.style.height = "1px";
  probe.style.pointerEvents = "none";
  probe.style.opacity = "0";
  document.body.appendChild(probe);

  const computed = getComputedStyle(probe).backgroundColor;
  probe.remove();

  // Expected: "rgb(r, g, b)" or "rgba(r, g, b, a)"
  const rgbaMatch = /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/.exec(computed);
  if (rgbaMatch) {
    const r = Number(rgbaMatch[1]);
    const g = Number(rgbaMatch[2]);
    const b = Number(rgbaMatch[3]);
    if ([r, g, b].some((n) => !Number.isFinite(n))) return null;
    return `rgb(${r}, ${g}, ${b})`;
  }

  const rgbMatch = /^rgb\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\)$/.exec(computed);
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if ([r, g, b].some((n) => !Number.isFinite(n))) return null;
    return `rgb(${r}, ${g}, ${b})`;
  }

  return null;
}

function applyOpaqueSurfaceVars() {
  const root = document.documentElement;
  const surface2 = getComputedStyle(root).getPropertyValue("--surface-2");
  const opaqueSurface2 = toOpaqueRgbCssColor(surface2);
  if (opaqueSurface2) {
    root.style.setProperty("--surface-2-opaque", opaqueSurface2);
  } else {
    root.style.removeProperty("--surface-2-opaque");
  }
}

function readCustomThemeFromStorage(): {
  background: string;
  accent: string;
  contrast: CustomThemeContrast;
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

function clamp(n: number, min: number, max: number) {
  return Math.max(min, Math.min(max, n));
}

function lerp(a: number, b: number, t: number) {
  return a + (b - a) * t;
}

function hexToRgb(hex: string): { r: number; g: number; b: number } | null {
  const normalized = hex.trim();
  const match = /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.exec(normalized);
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

function applyCustomThemeToDocument(custom: {
  background: string;
  accent: string;
  contrast: CustomThemeContrast;
  swapSurfaces: boolean;
}) {
  const root = document.documentElement;

  // If color is invalid, keep CSS fallbacks.
  const bgRgb = hexToRgb(custom.background);
  const accentRgb = hexToRgb(custom.accent);

  root.style.setProperty("--custom-bg", custom.background);
  root.style.setProperty("--custom-accent", custom.accent);

  if (!bgRgb) {
    root.removeAttribute("data-custom-contrast");
    root.style.removeProperty("color-scheme");
    return;
  }

  const bgHsl = rgbToHsl(bgRgb);
  const accentHsl = accentRgb ? rgbToHsl(accentRgb) : { h: 220, s: 90, l: 60 };
  const contrastT = clamp(custom.contrast, 0, 100) / 100;

  // Determine light vs dark mode from the background lightness; contrast slider controls intensity.
  const isDarkBase = bgHsl.l < 55;
  root.setAttribute("data-custom-contrast", isDarkBase ? "dark" : "light");
  root.style.setProperty("color-scheme", isDarkBase ? "dark" : "light");

  const bgL = bgHsl.l;
  // Two core surfaces derived from the single user-provided background.
  // `surface-1` (nav / subtle areas) should be closer to background.
  // `surface-2` (panels / primary containers) should be more separated.
  const surfaceDelta1 = lerp(3, 9, contrastT);
  const surfaceDelta2 = lerp(7, 16, contrastT);
  const surfaceDelta3 = lerp(10, 22, contrastT);

  const surface1L = isDarkBase ? bgL + surfaceDelta1 : bgL - surfaceDelta1;
  const surface2L = isDarkBase ? bgL + surfaceDelta2 : bgL - surfaceDelta2;
  const surface3L = isDarkBase ? bgL + surfaceDelta3 : bgL - surfaceDelta3;


  const textPrimaryL = isDarkBase ? lerp(78, 96, contrastT) : lerp(32, 10, contrastT);
  const textSecondaryL = isDarkBase ? textPrimaryL : lerp(46, 26, contrastT);
  const textTertiaryL = isDarkBase ? textPrimaryL : lerp(62, 40, contrastT);

  root.style.setProperty("--text-primary", hsla(0, 0, textPrimaryL, isDarkBase ? 0.92 : 1));
  root.style.setProperty("--text-secondary", hsla(0, 0, textSecondaryL, isDarkBase ? 0.78 : 0.78));
  root.style.setProperty("--text-tertiary", hsla(0, 0, textTertiaryL, isDarkBase ? 0.42 : 0.58));

  const surface1Css = hsla(bgHsl.h, bgHsl.s, surface1L, 0.98);
  const surface2Css = hsla(bgHsl.h, bgHsl.s, surface2L, 0.98);

  root.style.setProperty("--surface-1", custom.swapSurfaces ? surface2Css : surface1Css);
  root.style.setProperty("--surface-2", custom.swapSurfaces ? surface1Css : surface2Css);
  root.style.setProperty("--surface-3", hsla(bgHsl.h, bgHsl.s, surface3L, lerp(0.22, 0.5, contrastT)));

  const borderAlpha1 = lerp(isDarkBase ? 0.10 : 0.14, isDarkBase ? 0.22 : 0.28, contrastT);
  const borderAlpha2 = lerp(isDarkBase ? 0.16 : 0.18, isDarkBase ? 0.32 : 0.36, contrastT);
  root.style.setProperty("--border-1", hsla(0, 0, textPrimaryL, borderAlpha1));
  root.style.setProperty("--border-2", hsla(0, 0, textPrimaryL, borderAlpha2));

  root.style.setProperty(
    "--hover-bg",
    hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.06, 0.14, contrastT))
  );
  root.style.setProperty("--menu-shadow", isDarkBase ? "rgba(0, 0, 0, 0.4)" : "rgba(0, 0, 0, 0.08)");

  root.style.setProperty("--highlight-bg", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.10, 0.22, contrastT)));
  root.style.setProperty("--highlight-text", hsla(accentHsl.h, accentHsl.s, lerp(70, 62, contrastT), 1));

  root.style.setProperty("--selection-bg", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.22, 0.38, contrastT)));
  root.style.setProperty("--selection-text", isDarkBase ? "#ffffff" : "#1a1a1a");

  const codeBgL = isDarkBase ? clamp(bgL - lerp(2, 10, contrastT), 0, 100) : clamp(bgL - lerp(0, 6, contrastT), 0, 100);
  const codeHeaderL = isDarkBase ? clamp(bgL - lerp(0, 6, contrastT), 0, 100) : clamp(bgL - lerp(2, 10, contrastT), 0, 100);
  root.style.setProperty("--code-bg", hsla(bgHsl.h, bgHsl.s, codeBgL, isDarkBase ? 0.82 : 1));
  root.style.setProperty("--code-header-bg", hsla(bgHsl.h, bgHsl.s, codeHeaderL, isDarkBase ? 0.7 : 1));
  root.style.setProperty("--code-text", isDarkBase ? "rgba(229, 231, 235, 0.95)" : "#1f2328");
  root.style.setProperty("--code-inline-bg", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.08, 0.16, contrastT)));
  root.style.setProperty("--code-inline-border", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.14, 0.26, contrastT)));
  root.style.setProperty("--code-inline-text", hsla(accentHsl.h, clamp(accentHsl.s * 0.65, 0, 100), isDarkBase ? 72 : 38, 1));

  root.style.setProperty("--bubble-you-bg", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.10, 0.18, contrastT)));
  root.style.setProperty("--bubble-you-border", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.18, 0.32, contrastT)));
  root.style.setProperty("--bubble-you-glow", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.14, 0.24, contrastT)));
  root.style.setProperty("--bubble-them-bg", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.06, 0.12, contrastT)));
  root.style.setProperty("--bubble-them-border", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.12, 0.22, contrastT)));
  root.style.setProperty("--bubble-them-glow", hsla(accentHsl.h, accentHsl.s, accentHsl.l, lerp(0.10, 0.18, contrastT)));

  const bbBgL = isDarkBase ? clamp(bgL - lerp(0, 6, contrastT), 0, 100) : clamp(bgL + lerp(0, 4, contrastT), 0, 100);
  root.style.setProperty("--bb-bg", hsla(bgHsl.h, bgHsl.s, bbBgL, isDarkBase ? 0.65 : 0.88));
  root.style.setProperty("--bb-border", hsla(0, 0, textPrimaryL, borderAlpha1));
  root.style.setProperty("--bb-text", isDarkBase ? "rgba(235, 235, 240, 0.82)" : "#333333");
  root.style.setProperty("--bb-muted", isDarkBase ? "rgba(200, 200, 210, 0.52)" : hsla(0, 0, 35, 0.5));
  root.style.setProperty("--bb-accent", custom.accent);
  root.style.setProperty("--bb-surface", hsla(bgHsl.h, bgHsl.s, surface2L, 0.98));
}

function clearCustomThemeFromDocument() {
  const root = document.documentElement;
  root.removeAttribute("data-custom-contrast");
  root.style.removeProperty("color-scheme");
  root.style.removeProperty("background");
  root.style.removeProperty("color");
  root.style.removeProperty("--custom-bg");
  root.style.removeProperty("--custom-accent");

  // Clear computed vars so non-custom themes don't inherit them.
  const computedVars = [
    "--text-primary",
    "--text-secondary",
    "--text-tertiary",
    "--placeholder-color",
    "--surface-1",
    "--surface-2",
    "--surface-3",
    "--leftnav-surface",
    "--dropdown-menu-surface",
    "--border-1",
    "--border-2",
    "--hover-bg",
    "--menu-shadow",
    "--accent-color",
    "--accent-secondary",
    "--error-color",
    "--highlight-bg",
    "--highlight-text",
    "--selection-bg",
    "--selection-text",
    "--code-bg",
    "--code-header-bg",
    "--code-text",
    "--code-inline-bg",
    "--code-inline-border",
    "--code-inline-text",
    "--bubble-you-bg",
    "--bubble-you-border",
    "--bubble-you-glow",
    "--bubble-them-bg",
    "--bubble-them-border",
    "--bubble-them-glow",
    "--bb-bg",
    "--bb-border",
    "--bb-text",
    "--bb-muted",
    "--bb-accent",
    "--bb-surface",
  ];

  for (const v of computedVars) root.style.removeProperty(v);
}

// Light themes that should use macOS light appearance
const LIGHT_THEMES: Theme[] = [
  "light",
  "liquid-glass-light",
  "codex-light",
  "raycast-light",
  "linear-light",
  "vercel-light",
  "atom-one-light",
  "sunrise",
  "flatui",
  "feather",
  "pink-light",
];

export function useTheme(
  setWindowTheme: (theme: "light" | "dark", glass: boolean) => Promise<boolean> = async () => false,
) {
  const [theme, setTheme] = useState<Theme>(() => {
    const savedTheme = localStorage.getItem("ida-theme");
    return savedTheme && savedTheme !== "vercel" ? (savedTheme as Theme) : DEFAULT_THEME;
  });

  // Bump this when custom theme settings change so we re-apply CSS vars without changing theme.
  const [customThemeRevision, setCustomThemeRevision] = useState(0);
  const nativeThemeUpdate = useRef(Promise.resolve());

  useEffect(() => {
    const handler = () => setCustomThemeRevision((v) => v + 1);
    window.addEventListener("ida-custom-theme-changed", handler);
    return () => window.removeEventListener("ida-custom-theme-changed", handler);
  }, []);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
    localStorage.setItem("ida-theme", theme);

    const custom = theme === "custom" ? readCustomThemeFromStorage() : null;
    if (custom) {
      clearCustomThemeFromDocument();
      applyCustomThemeToDocument(custom);
    } else {
      clearCustomThemeFromDocument();
    }
    setBrowserThemeColor(theme, custom?.background);

    // Some themes intentionally use slightly-transparent surfaces. For sticky headers and similar UI,
    // we also expose an always-opaque variant to prevent scroll bleed-through.
    requestAnimationFrame(() => applyOpaqueSurfaceVars());

    // Sync native window appearance with theme
    // For custom theme, decide light/dark native appearance from background brightness.
    const customBgRgb = theme === "custom" && custom ? hexToRgb(custom.background) : null;
    const customIsLight = customBgRgb ? rgbToHsl(customBgRgb).l >= 55 : false;
    const isLight = LIGHT_THEMES.includes(theme) || (theme === "custom" && customIsLight);
    const glass = theme === "liquid-glass" || theme === "liquid-glass-light";
    const root = document.documentElement;
    const reducedTransparency = window.matchMedia("(prefers-reduced-transparency: reduce)");
    if (!glass) root.removeAttribute("data-native-glass");

    // Keep native changes in selection order even when themes are switched quickly.
    let current = true;
    const syncNativeTheme = () => {
      nativeThemeUpdate.current = nativeThemeUpdate.current.then(async () => {
        if (!current) return;
        const wantsGlass = glass && !reducedTransparency.matches;
        const nativeGlass = await setWindowTheme(isLight ? "light" : "dark", wantsGlass).catch(() => false);
        if (current) root.toggleAttribute("data-native-glass", wantsGlass && nativeGlass);
      });
    };
    syncNativeTheme();
    if (glass) reducedTransparency.addEventListener("change", syncNativeTheme);
    return () => {
      current = false;
      if (glass) reducedTransparency.removeEventListener("change", syncNativeTheme);
    };
  }, [theme, customThemeRevision]);

  return { theme, setTheme };
}
