import { emailAttachmentMetadata } from "./emailAttachmentResource";

export interface PinnedResourcePreviewItem {
  id: string;
  title: string;
  content: string;
  url?: string | null;
  resourceType: string;
}

export type PinnedPreviewKind = "image" | "pdf" | "html" | "text" | "audio" | "video" | "unsupported";

export function canPreviewPinnedResource(resourceType: string, url?: string | null): boolean {
  return resourceType === "file" || !url;
}

export function pinnedResourceMimeType(resource: PinnedResourcePreviewItem): string {
  const descriptionType = resource.content.split("·")[0].split(";")[0].trim();
  return (emailAttachmentMetadata(resource.content)?.content_type ||
    resource.url?.match(/^data:([^;,]+)/i)?.[1] ||
    (/^[\w.+-]+\/[\w.+-]+$/.test(descriptionType) ? descriptionType : ""))
    .split(";")[0].trim().toLowerCase();
}

export function pinnedResourcePreviewKind(resource: PinnedResourcePreviewItem): PinnedPreviewKind {
  if (resource.resourceType !== "file") return "text";
  if (!resource.url) return "unsupported";
  const mime = pinnedResourceMimeType(resource);
  if (mime.startsWith("image/")) return "image";
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime === "text/html" || mime === "application/xhtml+xml") return "html";
  if (mime.startsWith("text/") || /^(application\/(json|ld\+json|xml|yaml|x-yaml|javascript|sql))$/.test(mime)) return "text";
  // A known MIME type takes precedence over a misleading filename.
  if (mime && mime !== "application/octet-stream") return "unsupported";
  let path = "";
  try { path = decodeURIComponent(new URL(resource.url).pathname); } catch { /* Use the saved filename. */ }
  const extension = (resource.title.match(/\.([\w]+)$/)?.[1] || path.match(/\.([\w]+)$/)?.[1] || "").toLowerCase();
  if (/^(png|jpe?g|gif|webp|avif|bmp|ico|svg|tiff?|heic|heif)$/.test(extension)) return "image";
  if (extension === "pdf") return "pdf";
  if (/^(mp3|m4a|aac|wav|ogg|flac|opus|aiff)$/.test(extension)) return "audio";
  if (/^(mp4|webm|mov|m4v|ogv)$/.test(extension)) return "video";
  if (/^(html?|xhtml|xht)$/.test(extension)) return "html";
  if (/^(txt|md|markdown|csv|tsv|json|xml|ya?ml|log|js|jsx|ts|tsx|css|py|rs|sh|sql|toml|ini|conf)$/.test(extension)) return "text";
  return "unsupported";
}

export function isPinnedImageResource(resource: PinnedResourcePreviewItem): boolean {
  return pinnedResourcePreviewKind(resource) === "image";
}

/** Bound memory use even when the server omits Content-Length. */
export async function readPinnedPreviewText(url: string, signal: AbortSignal, kind: "text" | "html" = "text"): Promise<string> {
  signal.throwIfAborted();
  // HTML exports can embed images and fonts; allow up to the pinned file upload limit.
  const limit = (kind === "html" ? 20 : 2) * 1024 * 1024;
  const tooLarge = `This ${kind === "html" ? "HTML" : "text"} file is too large to preview. Download it or use Quick Look.`;
  const response = await fetch(url, { signal, referrerPolicy: "no-referrer" });
  if (!response.ok) throw new Error("Couldn’t fetch this file.");
  if (Number(response.headers.get("content-length")) > limit) {
    await response.body?.cancel();
    throw new Error(tooLarge);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Couldn’t read this file.");
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new Error(tooLarge);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}
