/** Empty Lexical paragraphs/formatting are not notes; text and embeds are. */
export function hasSessionNoteContent(content: string): boolean {
  if (!content.trim()) return false;
  try {
    const parsed: unknown = JSON.parse(content);
    if (!parsed || typeof parsed !== "object" || !("root" in parsed)) {
      return true; // Legacy plain text or markdown, including JSON snippets.
    }
    const hasContent = (node: unknown): boolean => {
      if (!node || typeof node !== "object") return false;
      if (Array.isArray(node)) return node.some(hasContent);
      const record = node as Record<string, unknown>;
      if (typeof record.text === "string" && record.text.trim()) return true;
      if (["image", "mermaid", "attachment", "file", "horizontalrule"].includes(String(record.type))) return true;
      return hasContent(record.children);
    };
    return hasContent(parsed.root);
  } catch {
    return true;
  }
}
