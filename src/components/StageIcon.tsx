import { NoStageIcon } from "./icons";
import { PICKER_ICONS } from "./IconPicker";
import type { StageConfig } from "../types";
import { findStageConfig, resolveStageColor, DEFAULT_STAGE_CONFIGS } from "../utils/accountStages";

/** Render the icon for a given icon key (resolved from PICKER_ICONS) */
export function renderStageIcon(iconKey: string, size = 12): React.ReactNode {
  const Icon = PICKER_ICONS[iconKey];
  if (!Icon) return <NoStageIcon width={size} height={size} />;
  return <Icon size={size} />;
}

interface StageIconProps {
  /** Stage name (matched against configs) */
  stage: string | null | undefined;
  /** Stage configs from workspace config */
  configs?: StageConfig[];
  size?: number;
}

/**
 * Shared stage icon component — renders the configured icon with configured color.
 * Replaces the duplicated StageIcon switch-case in AccountCardsView / AccountOverview.
 */
export function StageIcon({ stage, configs, size = 12 }: StageIconProps) {
  if (!stage || stage === "No Stage") {
    return <NoStageIcon width={size} height={size} />;
  }

  const stageConfigs = configs ?? DEFAULT_STAGE_CONFIGS;
  const config = findStageConfig(stageConfigs, stage);

  if (!config) {
    return <NoStageIcon width={size} height={size} />;
  }

  return <>{renderStageIcon(config.icon, size)}</>;
}

/**
 * Get inline style for a stage badge/pill — background + text color from config.
 * Replaces the hardcoded CSS class approach.
 */
export function stageBadgeStyle(
  stage: string | null | undefined,
  configs?: StageConfig[]
): React.CSSProperties {
  if (!stage || stage === "No Stage") {
    return {};
  }

  const stageConfigs = configs ?? DEFAULT_STAGE_CONFIGS;
  const config = findStageConfig(stageConfigs, stage);

  if (!config) return {};

  const hex = resolveStageColor(config.color);
  return {
    background: `${hex}26`, // ~15% opacity
    color: hex,
  };
}

/**
 * Get inline style for icon-only stage accents.
 * Used in places where we want neutral containers and only colored icons.
 */
export function stageIconColorStyle(
  stage: string | null | undefined,
  configs?: StageConfig[]
): React.CSSProperties {
  if (!stage || stage === "No Stage") {
    return {};
  }

  const stageConfigs = configs ?? DEFAULT_STAGE_CONFIGS;
  const config = findStageConfig(stageConfigs, stage);

  if (!config) return {};

  return {
    color: resolveStageColor(config.color),
  };
}
