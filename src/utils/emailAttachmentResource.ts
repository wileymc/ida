export interface EmailAttachmentMetadata {
  source: "email";
  content_type: string;
  size_bytes: number;
  subject: string;
  email_url: string;
}

export function emailAttachmentMetadata(content: string): EmailAttachmentMetadata | null {
  try {
    const value = JSON.parse(content);
    return value?.source === "email" && typeof value.content_type === "string" &&
      typeof value.size_bytes === "number" && Number.isFinite(value.size_bytes) && value.size_bytes >= 0 &&
      typeof value.subject === "string" && typeof value.email_url === "string"
      ? value : null;
  } catch {
    return null;
  }
}

export function pinnedFileDescription(content: string): string {
  const metadata = emailAttachmentMetadata(content);
  if (!metadata) return content;
  const bytes = metadata.size_bytes;
  const size = bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${metadata.content_type} · ${size} · ${metadata.subject}`;
}
