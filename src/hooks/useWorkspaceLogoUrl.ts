import { useEffect, useState } from "react";
import { invoke } from "../lib/platform";
import {
  getCachedPrivateNoteImageUrl,
  getPrivateNoteImageWorkspaceId,
  resolveCachedPrivateNoteImageUrl,
} from "../lib/noteImageUrls";
import { withCacheBust } from "../utils/imageUrl";

export function resolveWorkspaceLogoUrl(source: string): Promise<string> {
  const vaultId = getPrivateNoteImageWorkspaceId(source);
  if (!vaultId) return Promise.resolve(source);
  return resolveCachedPrivateNoteImageUrl(source, () =>
    invoke<string>("resolve_note_image", { vaultId, url: source }),
  );
}

/** Uploaded logos use the same private storage and expiring URLs as note images. */
export function useWorkspaceLogoUrl(
  source: string | null | undefined,
  version?: string | number | null,
): string | null {
  const normalized = source?.trim() || null;
  const isPrivate = normalized !== null && getPrivateNoteImageWorkspaceId(normalized) !== null;
  const [resolved, setResolved] = useState<{ source: string; url: string } | null>(null);

  useEffect(() => {
    if (!normalized || !isPrivate) return;
    let cancelled = false;
    void resolveWorkspaceLogoUrl(normalized).then((url) => {
      if (!cancelled) setResolved({ source: normalized, url });
    }).catch(() => {
      if (!cancelled) setResolved(null);
    });
    return () => { cancelled = true; };
  }, [normalized, isPrivate, version]);

  if (!normalized) return null;
  if (!isPrivate) return withCacheBust(normalized, version);
  // Never display the previous workspace's logo while resolving a new source,
  // and never append cache-busting parameters to the signed result.
  return resolved?.source === normalized
    ? resolved.url
    : getCachedPrivateNoteImageUrl(normalized);
}
