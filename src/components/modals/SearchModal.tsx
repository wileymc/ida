import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { invoke } from "../../lib/platform";
import {
  extractPlainTextFromLexical,
  rankAccountSearchResults,
} from "../../lib/search";
import {
  SearchIcon,
  CloseIcon,
  SessionIcon,
  AccountIcon,
  UsersIcon,
  TranscriptIcon,
  NotesIcon,
  PinIcon,
  TalkTracksIcon,
  AIAssistantIcon,
  CheckIcon,
} from "../icons";
import { EntityId, GlobalSearchResults, NullableEntityId, SearchResult } from "../../types";
import "./SearchModal.css";

interface SearchModalProps {
  isOpen: boolean;
  onClose: () => void;
  onSelectSession: (sessionId: EntityId) => void;
  onSelectAccount: (accountId: EntityId) => void;
  onSelectTask?: (taskId: EntityId, accountId: NullableEntityId) => void;
  onSelectTalkTrack?: (talkTrackId: number | string) => void;
  onSelectResearchThread?: (threadId: number) => void;
  /** When provided, modal operates in context selection mode - results are returned as context instead of navigation */
  onSelectContext?: (context: { text: string; source: string; type: string; accountId?: string }) => void;
}

type ResultCategory = "sessions" | "accounts" | "account_people" | "transcripts" | "notes" | "account_notes" | "tasks" | "pinned_resources" | "talk_tracks" | "research_threads";

interface FlatResult {
  result: SearchResult;
  category: ResultCategory;
}

const CATEGORY_CONFIG: Record<ResultCategory, { label: string; icon: React.ReactNode }> = {
  sessions: { label: "Meetings", icon: <SessionIcon width={14} height={14} /> },
  accounts: { label: "Accounts", icon: <AccountIcon width={14} height={14} /> },
  account_people: { label: "People", icon: <UsersIcon width={14} height={14} /> },
  transcripts: { label: "Transcripts", icon: <TranscriptIcon width={14} height={14} /> },
  notes: { label: "Notes", icon: <NotesIcon width={14} height={14} /> },
  account_notes: { label: "Account Notes", icon: <NotesIcon width={14} height={14} /> },
  tasks: { label: "Tasks", icon: <CheckIcon width={14} height={14} /> },
  pinned_resources: { label: "Pinned", icon: <PinIcon width={14} height={14} /> },
  talk_tracks: { label: "Talk Tracks", icon: <TalkTracksIcon width={14} height={14} /> },
  research_threads: { label: "Research", icon: <AIAssistantIcon width={14} height={14} /> },
};

const CATEGORY_ORDER: ResultCategory[] = [
  "accounts",
  "account_people",
  "sessions",
  "transcripts",
  "notes",
  "account_notes",
  "tasks",
  "pinned_resources",
  "talk_tracks",
  "research_threads",
];

function getDefaultSelectedIndex(results: GlobalSearchResults): number {
  let index = 0;

  for (const category of CATEGORY_ORDER) {
    const categoryResults = results[category] ?? [];
    if (category === "accounts" && categoryResults.length > 0) {
      return index;
    }
    index += categoryResults.length;
  }

  return 0;
}

export function SearchModal({
  isOpen,
  onClose,
  onSelectSession,
  onSelectAccount,
  onSelectTask,
  onSelectTalkTrack,
  onSelectResearchThread,
  onSelectContext,
}: SearchModalProps) {
  const [query, setQuery] = useState("");
  const [displayedQuery, setDisplayedQuery] = useState(""); // Query that matches current results
  const [results, setResults] = useState<GlobalSearchResults | null>(null);
  const [isSearching, setIsSearching] = useState(false);
  const [showLoadingIndicator, setShowLoadingIndicator] = useState(false);
  const [selectedIndex, setSelectedIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<number | null>(null);
  const loadingTimerRef = useRef<number | null>(null);
  const searchIdRef = useRef(0); // Track which search is current

  // Reset state when modal opens
  useEffect(() => {
    if (isOpen) {
      setQuery("");
      setDisplayedQuery("");
      setResults(null);
      setSelectedIndex(0);
      setIsSearching(false);
      setShowLoadingIndicator(false);
      // Focus input after a brief delay to ensure modal is rendered
      setTimeout(() => inputRef.current?.focus(), 50);
    }
  }, [isOpen]);

  // Debounced search with smart loading indicator
  const performSearch = useCallback(async (searchQuery: string, searchId: number) => {
    if (!searchQuery.trim()) {
      setResults(null);
      setDisplayedQuery("");
      setSelectedIndex(0);
      setIsSearching(false);
      setShowLoadingIndicator(false);
      return;
    }

    setIsSearching(true);

    // Only show loading indicator if search takes more than 200ms
    // This prevents flashing for fast searches
    loadingTimerRef.current = window.setTimeout(() => {
      if (searchIdRef.current === searchId) {
        setShowLoadingIndicator(true);
      }
    }, 200);

    try {
      const searchResults = await invoke<GlobalSearchResults>("global_search", {
        query: searchQuery,
        limit: 15,
      });

      // Only update if this is still the current search
      if (searchIdRef.current === searchId) {
        const rankedResults = {
          ...searchResults,
          accounts: rankAccountSearchResults(searchResults.accounts, searchQuery),
        };
        setResults(rankedResults);
        setDisplayedQuery(searchQuery);
        setSelectedIndex(getDefaultSelectedIndex(rankedResults));
      }
    } catch (error) {
      console.error("Search failed:", error);
      if (searchIdRef.current === searchId) {
        setResults(null);
        setDisplayedQuery("");
      }
    } finally {
      if (searchIdRef.current === searchId) {
        setIsSearching(false);
        setShowLoadingIndicator(false);
        if (loadingTimerRef.current) {
          clearTimeout(loadingTimerRef.current);
          loadingTimerRef.current = null;
        }
      }
    }
  }, []);

  // Handle query change with intelligent debounce
  useEffect(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
    }
    if (loadingTimerRef.current) {
      clearTimeout(loadingTimerRef.current);
      loadingTimerRef.current = null;
    }

    if (query.trim()) {
      // Increment search ID to track current search
      searchIdRef.current++;
      const currentSearchId = searchIdRef.current;

      // Use shorter debounce for longer queries (user knows what they want)
      // Use longer debounce for short queries (user likely still typing)
      const debounceTime = query.length <= 2 ? 300 : 150;

      debounceRef.current = window.setTimeout(() => {
        performSearch(query, currentSearchId);
      }, debounceTime);
    } else {
      setResults(null);
      setDisplayedQuery("");
      setSelectedIndex(0);
      setIsSearching(false);
      setShowLoadingIndicator(false);
    }

    return () => {
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
      }
      if (loadingTimerRef.current) {
        clearTimeout(loadingTimerRef.current);
      }
    };
  }, [query, performSearch]);

  // Flatten results for keyboard navigation
  const flatResults = useMemo((): FlatResult[] => {
    if (!results) return [];

    const flat: FlatResult[] = [];
    for (const category of CATEGORY_ORDER) {
      const categoryResults = results[category];
      if (categoryResults && categoryResults.length > 0) {
        for (const result of categoryResults) {
          flat.push({ result, category });
        }
      }
    }
    return flat;
  }, [results]);

  // Handle result selection
  const handleSelect = useCallback(
    (result: SearchResult) => {
      // Context selection mode - return content as context instead of navigating
      if (onSelectContext) {
        // Build context from result
        const contentText = result.content_preview
          ? ((result.result_type === "note" || result.result_type === "account_note")
              ? extractPlainTextFromLexical(result.content_preview)
              : result.content_preview)
          : result.title;

        // Build source label based on result type
        let source = result.title;
        if (result.result_type === "transcript") {
          source = result.subtitle || "Transcript";
        } else if (result.result_type === "note" || result.result_type === "account_note") {
          source = result.subtitle ? `${result.subtitle} - Note` : "Note";
        } else if (result.result_type === "talk_track") {
          source = `Talk Track: ${result.title}`;
        } else if (result.result_type === "pinned_resource") {
          source = `Pinned: ${result.title}`;
        } else if (result.result_type === "task") {
          source = `Task: ${result.title}`;
        }

        const accountId = result.account_id ?? (result.result_type === "account" ? result.id : null);
        onSelectContext({ text: contentText, source, type: result.result_type, accountId: accountId == null ? undefined : String(accountId) });
        onClose();
        return;
      }

      // Normal navigation mode
      if (result.result_type === "talk_track") {
        onSelectTalkTrack?.(result.id);
      } else if (result.result_type === "research_thread") {
        onSelectResearchThread?.(Number(result.id));
      } else if (result.result_type === "task") {
        onSelectTask?.(result.id, result.account_id ?? null);
      } else if (result.result_type === "account") {
        onSelectAccount(result.id);
      } else if (result.session_id) {
        onSelectSession(result.session_id);
      } else if (result.account_id) {
        onSelectAccount(result.account_id);
      }
      onClose();
    },
    [onClose, onSelectSession, onSelectAccount, onSelectTask, onSelectTalkTrack, onSelectResearchThread, onSelectContext]
  );

  // Keyboard navigation
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      } else if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) =>
          prev < flatResults.length - 1 ? prev + 1 : prev
        );
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) => (prev > 0 ? prev - 1 : prev));
      } else if (e.key === "Enter" && flatResults[selectedIndex]) {
        e.preventDefault();
        handleSelect(flatResults[selectedIndex].result);
      }
    },
    [flatResults, selectedIndex, handleSelect, onClose]
  );

  // Scroll selected item into view
  useEffect(() => {
    if (resultsRef.current && flatResults.length > 0) {
      const selectedElement = resultsRef.current.querySelector(
        `[data-index="${selectedIndex}"]`
      );
      selectedElement?.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIndex, flatResults.length]);

  // Format timestamp for display
  const formatTime = (timestamp: number) => {
    const date = new Date(timestamp * 1000);
    const now = new Date();
    const diffDays = Math.floor(
      (now.getTime() - date.getTime()) / (1000 * 60 * 60 * 24)
    );

    if (diffDays === 0) {
      return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
    } else if (diffDays === 1) {
      return "Yesterday";
    } else if (diffDays < 7) {
      return date.toLocaleDateString([], { weekday: "short" });
    } else {
      return date.toLocaleDateString([], { month: "short", day: "numeric" });
    }
  };

  // Highlight matching text - matches full query and individual words
  const highlightMatch = (text: string, searchQuery: string) => {
    if (!searchQuery.trim() || !text) return text;

    // Build pattern that matches full query OR individual words (2+ chars)
    const escaped = searchQuery.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const words = searchQuery.split(/\s+/).filter(w => w.length >= 2);
    const escapedWords = words.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));

    // Combine: full query first, then individual words (deduplicated)
    const patterns = [escaped, ...escapedWords].filter((v, i, a) => a.indexOf(v) === i);
    const pattern = patterns.join("|");

    // Use capturing group to split but keep matched text
    const splitRegex = new RegExp(`(${pattern})`, "gi");
    const parts = text.split(splitRegex);

    // Create a test regex without global flag to avoid stateful issues
    const testRegex = new RegExp(`^(${pattern})$`, "i");

    return parts.map((part, i) => {
      if (part && testRegex.test(part)) {
        return (
          <mark key={i} className="search-highlight">
            {part}
          </mark>
        );
      }
      return part;
    });
  };

  // Group results by category for rendering
  const groupedResults = useMemo(() => {
    if (!results) return [];

    const groups: { category: ResultCategory; results: SearchResult[] }[] = [];
    for (const category of CATEGORY_ORDER) {
      const categoryResults = results[category];
      if (categoryResults && categoryResults.length > 0) {
        groups.push({ category, results: categoryResults });
      }
    }
    return groups;
  }, [results]);

  // Calculate flat index for each result
  const getFlatIndex = (category: ResultCategory, resultIndex: number): number => {
    let index = 0;
    for (const cat of CATEGORY_ORDER) {
      if (cat === category) {
        return index + resultIndex;
      }
      const catResults = results?.[cat];
      if (catResults) {
        index += catResults.length;
      }
    }
    return index;
  };

  if (!isOpen) return null;

  return (
    <div className="modal-overlay search-modal-overlay" onClick={onClose}>
      <div
        className="modal-content search-modal"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={handleKeyDown}
      >
        {/* Search Input */}
        <div className="search-modal-input-wrapper">
          <SearchIcon width={18} height={18} className="search-modal-input-icon" />
          <input
            ref={inputRef}
            type="text"
            className="search-modal-input"
            placeholder={onSelectContext
              ? "Search for context to add to your message..."
              : "Search meetings, accounts, people, tasks, transcripts, notes..."
            }
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            autoFocus
          />
          {query && (
            <button
              className="search-modal-clear"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
            >
              <CloseIcon width={14} height={14} />
            </button>
          )}
        </div>

        {/* Results */}
        <div className="search-modal-results" ref={resultsRef}>
          {/* Only show loading when no results yet and taking a while */}
          {showLoadingIndicator && !results && query && (
            <div className="search-modal-loading">Searching...</div>
          )}

          {/* Show empty state only when search completed with no results */}
          {!isSearching && query && displayedQuery && results && results.total_count === 0 && (
            <div className="search-modal-empty">
              No results found for "{displayedQuery}"
            </div>
          )}

          {/* Show hint when no query */}
          {!query && (
            <div className="search-modal-hint">
              <span className="search-hint-text">Type to search across all your data</span>
              <div className="search-hint-shortcuts">
                <span className="search-hint-shortcut">
                  <kbd>↑</kbd><kbd>↓</kbd> Navigate
                </span>
                <span className="search-hint-shortcut">
                  <kbd>Enter</kbd> Select
                </span>
                <span className="search-hint-shortcut">
                  <kbd>Esc</kbd> Close
                </span>
              </div>
            </div>
          )}

          {/* Show results - keep visible even while searching for new results */}
          {groupedResults.length > 0 && groupedResults.map(({ category, results: categoryResults }) => (
            <div key={category} className="search-results-group">
              <div className="search-results-group-header">
                {CATEGORY_CONFIG[category].icon}
                <span>{CATEGORY_CONFIG[category].label}</span>
                <span className="search-results-count">{categoryResults.length}</span>
              </div>
              {categoryResults.map((result, idx) => {
                const flatIndex = getFlatIndex(category, idx);
                const isSelected = flatIndex === selectedIndex;

                return (
                  <div
                    key={`${category}-${result.id}-${idx}`}
                    data-index={flatIndex}
                    className={`search-result-item ${isSelected ? "selected" : ""}`}
                    onClick={() => handleSelect(result)}
                    onMouseMove={(event) => {
                      // Rendering new results under a stationary pointer should
                      // not override the default keyboard selection.
                      if (event.movementX !== 0 || event.movementY !== 0) {
                        setSelectedIndex(flatIndex);
                      }
                    }}
                  >
                    <div className="search-result-content">
                      {/* For transcripts, show session name as title and speaker as inline badge */}
                      {result.result_type === "transcript" ? (
                        <>
                          {result.subtitle && (
                            <div className="search-result-title">
                              {highlightMatch(result.subtitle, displayedQuery)}
                            </div>
                          )}
                          {result.content_preview && (
                            <div className="search-result-preview">
                              <span className="search-speaker-badge">
                                {result.title.replace(/[\[\]]/g, "")}
                              </span>
                              {highlightMatch(result.content_preview, displayedQuery)}
                            </div>
                          )}
                        </>
                      ) : (
                        <>
                          <div className="search-result-title">
                            {highlightMatch(result.title, displayedQuery)}
                          </div>
                          {result.subtitle && (
                            <div className="search-result-subtitle">
                              {highlightMatch(result.subtitle, displayedQuery)}
                            </div>
                          )}
                          {result.content_preview && result.result_type !== "session" && result.result_type !== "account" && (
                            <div className="search-result-preview">
                              {highlightMatch(
                                (result.result_type === "note" || result.result_type === "account_note")
                                  ? extractPlainTextFromLexical(result.content_preview)
                                  : result.content_preview,
                                displayedQuery
                              )}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                    <div className="search-result-meta">
                      <span className="search-result-time">
                        {formatTime(result.timestamp)}
                      </span>
                    </div>
                  </div>
                );
              })}
            </div>
          ))}
        </div>

        {/* Footer */}
        {results && results.total_count > 0 && (
          <div className="search-modal-footer">
            <span className="search-results-total">
              {results.total_count} result{results.total_count !== 1 ? "s" : ""}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
