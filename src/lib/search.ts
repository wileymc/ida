import type { GlobalSearchResults, SearchResult } from "../types";

function normalizeSearchValue(value: string): string {
  return value.trim().toLocaleLowerCase();
}

function accountMatchRank(result: SearchResult, query: string): number {
  const normalizedQuery = normalizeSearchValue(query);
  if (!normalizedQuery) return 0;

  const title = normalizeSearchValue(result.title);
  const subtitle = normalizeSearchValue(result.subtitle ?? "");

  if (title === normalizedQuery) return 0;
  if (title.startsWith(normalizedQuery)) return 1;
  if (title.split(/[^\p{L}\p{N}]+/u).some((word) => word.startsWith(normalizedQuery))) {
    return 2;
  }
  if (title.includes(normalizedQuery)) return 3;
  if (subtitle === normalizedQuery) return 4;
  if (subtitle.startsWith(normalizedQuery)) return 5;
  if (subtitle.includes(normalizedQuery)) return 6;
  return 7;
}

/**
 * Put the strongest account-name match first while preserving the backend's
 * existing recency order for equally relevant matches.
 */
export function rankAccountSearchResults(
  results: SearchResult[],
  query: string,
): SearchResult[] {
  return results
    .map((result, index) => ({ result, index, rank: accountMatchRank(result, query) }))
    .sort((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ result }) => result);
}

export function emptyGlobalSearchResults(): GlobalSearchResults {
  return {
    sessions: [],
    accounts: [],
    account_people: [],
    transcripts: [],
    notes: [],
    account_notes: [],
    tasks: [],
    pinned_resources: [],
    talk_tracks: [],
    research_threads: [],
    total_count: 0,
  };
}

export function matchesSearchText(
  value: string | null | undefined,
  queryLower: string,
): boolean {
  return typeof value === "string" && value.toLowerCase().includes(queryLower);
}

export function extractPlainTextFromLexical(content: string | null | undefined): string {
  if (!content) return "";

  try {
    const parsed = JSON.parse(content) as unknown;
    const extractText = (node: unknown): string => {
      if (!node || typeof node !== "object") return "";
      const candidate = node as Record<string, unknown>;

      if (candidate.type === "text" && typeof candidate.text === "string") {
        return candidate.text;
      }

      if (Array.isArray(candidate.children)) {
        return candidate.children.map(extractText).join("");
      }

      if (candidate.root && typeof candidate.root === "object") {
        return extractText(candidate.root);
      }

      return "";
    };

    return extractText(parsed).replace(/\s+/g, " ").trim();
  } catch {
    return content.replace(/\s+/g, " ").trim();
  }
}

export function truncateSearchPreview(text: string, maxLength = 150): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength).trimEnd()}...`;
}

export function buildSearchSnippet(content: string, query: string): string {
  const normalized = content.replace(/\s+/g, " ").trim();
  const normalizedQuery = query.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  if (!normalizedQuery) return truncateSearchPreview(normalized);

  // Use offsets in the original text: lowercasing Unicode can change its length.
  const escapedQuery = normalizedQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(escapedQuery, "iu").exec(normalized);
  if (!match) return truncateSearchPreview(normalized);

  const chars = Array.from(normalized);
  const matchStart = Array.from(normalized.slice(0, match.index)).length;
  const matchEnd = matchStart + Array.from(match[0]).length;
  let start = Math.max(0, matchStart - 50);
  let end = Math.min(chars.length, matchEnd + 100);
  if (start > 0) {
    const boundary = chars.slice(start, matchStart).indexOf(" ");
    if (boundary >= 0) start += boundary + 1;
  }
  if (end < chars.length) {
    const boundary = chars.slice(matchEnd, end).lastIndexOf(" ");
    if (boundary >= 0) end = matchEnd + boundary;
  }
  const prefix = start > 0 ? "..." : "";
  const suffix = end < chars.length ? "..." : "";
  return `${prefix}${chars.slice(start, end).join("").trim()}${suffix}`;
}

export function limitSearchResults<T>(results: T[], limit: number): T[] {
  return results.slice(0, limit);
}

export function totalSearchResultCount(results: GlobalSearchResults): number {
  return (
    results.sessions.length
    + results.accounts.length
    + results.account_people.length
    + results.transcripts.length
    + results.notes.length
    + results.account_notes.length
    + results.tasks.length
    + results.pinned_resources.length
    + results.talk_tracks.length
    + results.research_threads.length
  );
}
