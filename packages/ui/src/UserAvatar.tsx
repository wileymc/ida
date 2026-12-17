import React from "react";
import { BoringAvatar } from "./BoringAvatar";
import { RadialMandalaAvatar } from "./RadialMandalaAvatar";

export type AvatarStyle = "google" | "pixel" | "sumi-e" | "radial-mandala";

const getInitials = (value: string): string => {
  const trimmed = value.trim();
  if (!trimmed) return "?";

  if (trimmed.includes("@")) {
    const localPart = trimmed.split("@")[0]?.trim() ?? "";
    if (!localPart) return "?";

    const periodParts = localPart
      .split(".")
      .map((part) => part.trim())
      .filter(Boolean);

    if (periodParts.length >= 2) {
      return `${periodParts[0][0] ?? ""}${periodParts[1][0] ?? ""}`.toUpperCase() || "?";
    }

    return localPart.slice(0, 2).toUpperCase();
  }

  const parts = trimmed
    .split(/\s+/)
    .map((part) => part.trim())
    .filter(Boolean);

  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0] ?? ""}${parts[1][0] ?? ""}`.toUpperCase() || "?";
};

export interface UserAvatarProps {
  resolvePhotoUrl?: (url: string | null | undefined) => string | null | undefined;
  renderGenerativeAvatar?: (props: {seed: string; size: number; className?: string}) => React.ReactNode;
  /** The avatar style preference */
  style: AvatarStyle;
  /** Seed for generative avatars (typically email) */
  seed: string;
  /** Pixel size */
  size?: number;
  /** Avatar shape (mainly for UI contexts like comments) */
  shape?: "circle" | "rounded";
  /** Optional Google profile photo URL */
  googlePhotoUrl?: string | null;
  /** Alt text for Google photos */
  googlePhotoAlt?: string | null;
  /** CSS class for the wrapper/img */
  className?: string;
  /** CSS class specifically for the Google photo <img> */
  googleClassName?: string;
  /** Optional font size override when rendering initials fallback. */
  initialsFontSize?: number;
}

/**
 * Unified avatar component that picks the right renderer
 * based on the user's avatar style preference.
 *
 * - "google": shows Google profile photo if available, falls back to initials avatar
 * - "pixel": always shows BoringAvatar (generative SVG)
 * - "sumi-e": shows AI-generated Sumi-e image if cached, falls back to BoringAvatar
 */
export const UserAvatar: React.FC<UserAvatarProps> = ({
  style,
  seed,
  size = 16,
  shape = "circle",
  googlePhotoUrl,
  googlePhotoAlt,
  className,
  googleClassName = "avatar-image--google",
  initialsFontSize,
  resolvePhotoUrl = (url) => url,
  renderGenerativeAvatar,
}) => {
  const borderRadius = shape === "rounded" ? 12 : "50%";
  const proxiedGooglePhotoUrl = resolvePhotoUrl(googlePhotoUrl);

  if (style === "google" && proxiedGooglePhotoUrl) {
    return (
      <img
        src={proxiedGooglePhotoUrl}
        alt={googlePhotoAlt ?? seed}
        className={[className, googleClassName].filter(Boolean).join(" ")}
        style={{
          width: size,
          height: size,
          borderRadius,
          display: "block",
          objectFit: "cover",
          boxSizing: "border-box",
          flexShrink: 0,
        }}
      />
    );
  }

  if (style === "google") {
    const initials = getInitials(googlePhotoAlt || seed);
    return (
      <span
        className={className}
        title={googlePhotoAlt ?? seed}
        aria-label={googlePhotoAlt ?? seed}
        style={{
          width: size,
          height: size,
          borderRadius,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          background: "var(--surface-3)",
          border: "1px solid var(--border-1)",
          boxSizing: "border-box",
          flexShrink: 0,
          color: "var(--text-secondary)",
          fontWeight: 600,
          fontSize: initialsFontSize ?? (size <= 18 ? 9 : 11),
          lineHeight: 1,
          overflow: "hidden",
          whiteSpace: "nowrap",
        }}
      >
        {initials}
      </span>
    );
  }

  if (style === "sumi-e" && renderGenerativeAvatar) {
    return <>{renderGenerativeAvatar({seed, size, className})}</>;
  }

  if (style === "radial-mandala") {
    return (
      <RadialMandalaAvatar
        seed={seed}
        size={size}
        className={className}
        shape={shape}
      />
    );
  }

  // "pixel" or fallback when Google photo not available
  return (
    <BoringAvatar
      seed={seed}
      size={size}
      className={className}
    />
  );
};
