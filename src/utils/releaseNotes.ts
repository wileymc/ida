const DEFAULT_RELEASE_NOTES =
  "This update includes reliability improvements and refinements across Ida.";

export function formatReleaseNotesForDisplay(notes: string | null | undefined): string {
  const formatted = (notes ?? "")
    .replace(/\\?<!--[^]*?-->/g, "")
    .split(/\r?\n/)
    .filter((line) => !/\bfull changelog\b/i.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, "")
        .replace(/^\s*[-*+]\s+/, "• ")
        .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/__([^_]+)__/g, "$1")
        .trimEnd(),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return formatted || DEFAULT_RELEASE_NOTES;
}
