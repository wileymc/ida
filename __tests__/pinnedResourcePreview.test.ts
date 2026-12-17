import { describe, expect, it } from "bun:test";
import { pinnedResourcePreviewKind, readPinnedPreviewText, type PinnedResourcePreviewItem } from "../src/utils/pinnedResourcePreview";

const resource = (title: string, content = ""): PinnedResourcePreviewItem => ({
  id: "preview", title, content, resourceType: "file", url: "https://files.example/workspace/vault/files/opaque?signature=private",
});

describe("pinned resource previews", () => {
  it("identifies uploaded files from MIME metadata and filenames", () => {
    for (const [name, kind] of [["photo.PNG", "image"], ["report.pdf", "pdf"], ["notes.md", "text"], ["export.csv", "text"], ["data.json", "text"], ["clip.mov", "video"], ["recording.m4a", "audio"], ["contract.docx", "unsupported"], ["sheet.xlsx", "unsupported"]]) {
      expect(pinnedResourcePreviewKind(resource(name))).toBe(kind);
    }
    expect(pinnedResourcePreviewKind(resource("renamed", "application/pdf · 32 KB"))).toBe("pdf");
    expect(pinnedResourcePreviewKind(resource("renamed", JSON.stringify({ source: "email", content_type: "video/mp4", size_bytes: 12, subject: "Meeting", email_url: "https://mail.example" })))).toBe("video");
  });

  it("renders HTML files by MIME or extension while keeping plain text literal", () => {
    expect(pinnedResourcePreviewKind(resource("renamed", "text/html; charset=utf-8 · 32 KB"))).toBe("html");
    expect(pinnedResourcePreviewKind(resource("renamed", "application/xhtml+xml"))).toBe("html");
    expect(pinnedResourcePreviewKind(resource("report.HTM", "application/octet-stream"))).toBe("html");
    expect(pinnedResourcePreviewKind(resource("report.xhtml"))).toBe("html");
    expect(pinnedResourcePreviewKind({ ...resource("renamed"), url: "https://files.example/report%2Ehtml?token=123" })).toBe("html");
    expect(pinnedResourcePreviewKind(resource("report.html", "text/plain"))).toBe("text");
  });

  it("respects authoritative MIME types and safely handles missing or misleading names", () => {
    expect(pinnedResourcePreviewKind(resource("invoice.pdf", "application/zip · 12 KB"))).toBe("unsupported");
    expect(pinnedResourcePreviewKind(resource("photo.png", "application/octet-stream · 12 KB"))).toBe("image");
    expect(pinnedResourcePreviewKind({ ...resource("Photo"), url: "data:image/png;base64,eA==" })).toBe("image");
    expect(pinnedResourcePreviewKind({ ...resource("Document"), url: "https://files.example/report%2Epdf?token=123" })).toBe("pdf");
    expect(pinnedResourcePreviewKind({ ...resource("photo.png"), url: null })).toBe("unsupported");
    expect(pinnedResourcePreviewKind({ ...resource("note"), resourceType: "note", url: null })).toBe("text");
  });

  it("reads UTF-8 text literally, without executing markup", async () => {
    const text = "<script>alert('hello')</script>\nRésumé 世界";
    const url = `data:text/plain;charset=utf-8,${encodeURIComponent(text)}`;
    expect(await readPinnedPreviewText(url, new AbortController().signal)).toBe(text);
  });

  it("rejects oversized text and cancels obsolete requests", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(readPinnedPreviewText("data:text/plain,hello", controller.signal)).rejects.toThrow();
    await expect(readPinnedPreviewText(`data:text/plain,${"x".repeat(2 * 1024 * 1024 + 1)}`, new AbortController().signal)).rejects.toThrow("too large");
  });

  it("reads self-contained HTML exports beyond the plain text preview limit", async () => {
    const html = `<p>${"x".repeat(2 * 1024 * 1024)}</p>`;
    const url = `data:application/octet-stream,${encodeURIComponent(html)}`;
    expect(await readPinnedPreviewText(url, new AbortController().signal, "html")).toBe(html);
  });
});
