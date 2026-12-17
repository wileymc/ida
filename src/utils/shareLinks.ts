function sanitizeNameForSlug(name: string): string | null {
  const trimmed = name.trim();
  if (!trimmed) return null;

  let slug = "";
  let lastWasDash = false;

  for (const ch of trimmed) {
    if (
      (ch >= "a" && ch <= "z") ||
      (ch >= "A" && ch <= "Z") ||
      (ch >= "0" && ch <= "9")
    ) {
      slug += ch.toLowerCase();
      lastWasDash = false;
      continue;
    }

    if (!lastWasDash) {
      slug += "-";
      lastWasDash = true;
    }
  }

  const normalized = slug.replace(/^-+|-+$/g, "");
  return normalized.length > 0 ? normalized : null;
}

export function getDefaultWebappBaseUrl(): string {
  const explicit = String(import.meta.env.VITE_WEBAPP_URL ?? "").trim();
  if (explicit) {
    return explicit.replace(/\/+$/, "");
  }

  if (typeof window !== "undefined" && /^https?:$/.test(window.location.protocol)
      && !("__TAURI_INTERNALS__" in window)) return window.location.origin;
  return "http://localhost:5173";
}

export function getWorkspaceUrlPrefix(): string {
  try {
    return `${new URL(getDefaultWebappBaseUrl()).host}/`;
  } catch {
    return "localhost:5173/";
  }
}

export function getCurrentVaultSlugFromPathname(pathname: string): string {
  const parts = pathname.split("/").filter(Boolean);
  const candidate = parts[0] ?? "";
  if (!candidate) return "workspace";

  const decoded = decodeURIComponent(candidate);
  return sanitizeNameForSlug(decoded) ?? "workspace";
}

export function buildTaskShareLink(
  taskId: number | string,
  pathname?: string,
): string {
  const base = getDefaultWebappBaseUrl();
  const effectivePathname =
    pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const vaultSlug = getCurrentVaultSlugFromPathname(effectivePathname);

  return `${base}/${encodeURIComponent(vaultSlug)}/tasks/${encodeURIComponent(String(taskId))}`;
}

export function buildAccountShareLink(
  accountRouteParam: number | string,
  pathname?: string,
): string {
  const base = getDefaultWebappBaseUrl();
  const effectivePathname =
    pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const vaultSlug = getCurrentVaultSlugFromPathname(effectivePathname);

  return `${base}/${encodeURIComponent(vaultSlug)}/accounts/${encodeURIComponent(String(accountRouteParam))}`;
}

export function buildAccountViewShareLink(
  viewSlug: string,
  hash: string,
  pathname?: string,
): string {
  const base = getDefaultWebappBaseUrl();
  const effectivePathname =
    pathname ?? (typeof window !== "undefined" ? window.location.pathname : "");
  const vaultSlug = getCurrentVaultSlugFromPathname(effectivePathname);
  const normalizedHash = hash.startsWith("#") ? hash : `#${hash}`;

  return `${base}/${encodeURIComponent(vaultSlug)}/accounts/views/${encodeURIComponent(String(viewSlug))}${normalizedHash}`;
}
