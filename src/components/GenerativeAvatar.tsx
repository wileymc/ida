import React, { useEffect, useState, useRef, useCallback } from "react";
import { invoke } from "../lib/platform";
import { PlaceholderAvatar } from "./PlaceholderAvatar";

interface GenerativeAvatarProps {
  seed: string;
  size?: number;
  className?: string;
}

/**
 * AI-generated Sumi-e avatar component.
 *
 * Displays a cached DALL-E generated Sumi-e ink wash painting avatar
 * that is unique per seed (typically a user email). On first render it
 * checks the local cache; if no avatar exists yet it falls back to the
 * muted placeholder avatar. Generation must be triggered explicitly via the
 * `generate_avatar` Tauri command (e.g. from Settings).
 */
export const GenerativeAvatar: React.FC<GenerativeAvatarProps> = ({
  seed,
  size = 16,
  className,
}) => {
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // Load cached avatar on mount / seed change
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const cached = await invoke<string | null>("get_avatar", { seed });
        if (!cancelled && mountedRef.current) {
          setDataUrl(cached);
        }
      } catch {
        // Silently fall back to placeholder
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [seed]);

  // If we have a generated image, show it
  if (dataUrl) {
    return (
      <img
        src={dataUrl}
        alt="avatar"
        width={size}
        height={size}
        className={className}
        style={{
          borderRadius: "50%",
          objectFit: "cover",
          display: "block",
        }}
      />
    );
  }

  // Fallback: show a muted placeholder while no generated image exists
  return <PlaceholderAvatar size={size} className={className} />;
};

/**
 * Hook to trigger avatar generation for a seed.
 * Returns { generate, isGenerating, error }.
 */
export function useGenerateAvatar() {
  const [isGenerating, setIsGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generate = useCallback(async (seed: string, { force = false }: { force?: boolean } = {}): Promise<string | null> => {
    setIsGenerating(true);
    setError(null);
    try {
      if (force) {
        await invoke("delete_avatar", { seed });
      }
      const dataUrl = await invoke<string>("generate_avatar", { seed });
      return dataUrl;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      setError(msg);
      return null;
    } finally {
      setIsGenerating(false);
    }
  }, []);

  return { generate, isGenerating, error };
}
