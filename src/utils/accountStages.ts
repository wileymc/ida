import type { StageConfig } from "../types";

/** Available preset colors for stages */
export const STAGE_COLORS: Record<string, string> = {
  blue: "#60a5fa",
  purple: "#a78bfa",
  yellow: "#fbbf24",
  orange: "#f97316",
  green: "#22c55e",
  red: "#ef4444",
  "deep-orange": "#ff5722",
  pink: "#ec4899",
  teal: "#14b8a6",
  cyan: "#22d3ee",
  indigo: "#818cf8",
  gray: "#9ca3af",
};

/** Default stage configurations with colors and icons (icon keys match PICKER_ICONS) */
export const DEFAULT_STAGE_CONFIGS: StageConfig[] = [
  { name: "Discovery", color: "blue", icon: "search" },
  { name: "Demo", color: "purple", icon: "play" },
  { name: "POC", color: "yellow", icon: "beaker" },
  { name: "Negotiation", color: "orange", icon: "handshake" },
  { name: "Stalled", color: "gray", icon: "pause" },
  { name: "Closed Won", color: "green", icon: "checkCircle" },
  { name: "Closed Lost", color: "red", icon: "xCircle" },
  { name: "Disqualified", color: "deep-orange", icon: "disqualified" },
];

/** Convenience list of default stage names */
export const DEFAULT_ACCOUNT_STAGES = DEFAULT_STAGE_CONFIGS.map((s) => s.name);

const MAX_STAGE_LENGTH = 64;

/** Look up the default config for a known stage name */
const defaultConfigForName = (name: string): StageConfig => {
  const match = DEFAULT_STAGE_CONFIGS.find(
    (d) => d.name.toLowerCase() === name.toLowerCase()
  );
  return match
    ? { ...match, name }
    : { name, color: "gray", icon: "circle" };
};

/** Resolve a color key to its hex value */
export const resolveStageColor = (colorKey: string): string =>
  STAGE_COLORS[colorKey] ?? colorKey;

/** Resolve a StageConfig's color to hex */
export const getStageHex = (config: StageConfig): string =>
  resolveStageColor(config.color);

/**
 * Normalize stage configs from workspace data.
 * Handles both legacy `string[]` format and rich `StageConfig[]` format.
 */
export const normalizeStageConfigs = (input: unknown): StageConfig[] => {
  if (!Array.isArray(input)) {
    return DEFAULT_STAGE_CONFIGS.map((s) => ({ ...s }));
  }

  const normalized: StageConfig[] = [];
  const seen = new Set<string>();

  for (const raw of input) {
    let config: StageConfig;

    if (typeof raw === "string") {
      // Legacy format: plain string → look up default color/icon
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const bounded = trimmed.slice(0, MAX_STAGE_LENGTH);
      config = defaultConfigForName(bounded);
    } else if (raw && typeof raw === "object" && typeof (raw as StageConfig).name === "string") {
      // Rich format
      const r = raw as StageConfig;
      const trimmed = r.name.trim();
      if (!trimmed) continue;
      const bounded = trimmed.slice(0, MAX_STAGE_LENGTH);
      const fallback = defaultConfigForName(bounded);
      config = {
        name: bounded,
        color: (typeof r.color === "string" && r.color.trim()) ? r.color.trim() : fallback.color,
        icon: (typeof r.icon === "string" && r.icon.trim()) ? r.icon.trim() : fallback.icon,
      };
    } else {
      continue;
    }

    const dedupeKey = config.name.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    normalized.push(config);
  }

  return normalized.length > 0
    ? normalized
    : DEFAULT_STAGE_CONFIGS.map((s) => ({ ...s }));
};

/** Extract just the stage names from configs */
export const stageNames = (configs: StageConfig[]): string[] =>
  configs.map((s) => s.name);

/** Find config for a stage name (case-insensitive) */
export const findStageConfig = (
  configs: StageConfig[],
  stageName: string | null | undefined
): StageConfig | undefined => {
  if (!stageName) return undefined;
  const lower = stageName.toLowerCase();
  return configs.find((s) => s.name.toLowerCase() === lower);
};

/**
 * @deprecated Use normalizeStageConfigs instead. Kept for backward-compat in call sites
 * that only need name strings.
 */
export const normalizeAccountStages = (input: unknown): string[] =>
  stageNames(normalizeStageConfigs(input));
