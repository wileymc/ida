import React from "react";

interface PlaceholderAvatarProps {
  size?: number;
  className?: string;
}

/**
 * A muted, stock-style placeholder avatar shown before a sumi-e
 * avatar has been generated. Renders a simple silhouette icon in
 * neutral tones that feels unobtrusive and temporary.
 */
export const PlaceholderAvatar: React.FC<PlaceholderAvatarProps> = ({
  size = 16,
  className,
}) => {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 36 36"
      className={className}
      role="img"
      aria-label="avatar placeholder"
    >
      <rect width="36" height="36" rx="8" fill="var(--surface-3)" />
      {/* Head */}
      <circle cx="18" cy="13.5" r="5.5" fill="var(--text-tertiary, rgba(128,128,128,0.35))" />
      {/* Shoulders */}
      <ellipse cx="18" cy="30" rx="10" ry="7.5" fill="var(--text-tertiary, rgba(128,128,128,0.35))" />
    </svg>
  );
};
