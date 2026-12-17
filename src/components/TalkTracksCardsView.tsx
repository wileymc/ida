import { useState, useEffect, useDeferredValue, useMemo, useRef } from "react";
import { invoke } from "../lib/platform";
import { ActionIconButton } from "./ActionIconButton";
import { toastError, getErrorMessage } from "../utils/toastUtils";
import {
  PlusIcon,
  TrashIcon,
  CheckIcon,
  TimerIcon,
} from "./icons";
import { PresenceAvatars } from "./PresenceAvatars";
import { HeaderActionButton } from "./HeaderActionButton";
import { HeaderActionGroup } from "./HeaderActionGroup";
import { HeaderActionRow } from "./HeaderActionRow";
import { HeaderSearch } from "./HeaderSearch";
import {
  LuArrowUpDown,
  LuLayoutGrid,
  LuList,
  LuPlus,
} from "react-icons/lu";
import { IconPicker } from "./IconPicker";
import type { TalkTrack } from "../types";
import "./TalkTracksCardsView.css";

type SortOption = "date-desc" | "date-asc" | "title-asc" | "title-desc" | "order";
type ViewMode = "row" | "card";

const TALKTRACKS_SEARCH_QUERY_STORAGE_KEY = "talktracks-search-query";
const TALKTRACKS_SORT_OPTION_STORAGE_KEY = "talktracks-sort-option";
const TALKTRACKS_VIEW_MODE_STORAGE_KEY = "talktracks-view-mode";

function isTalkTracksSortOption(value: string | null): value is SortOption {
  return (
    value === "date-desc" ||
    value === "date-asc" ||
    value === "title-asc" ||
    value === "title-desc" ||
    value === "order"
  );
}

function isTalkTracksViewMode(value: string | null): value is ViewMode {
  return value === "row" || value === "card";
}

// Format date for display
function formatDate(timestamp: number): string {
  const date = new Date(timestamp * 1000);
  return date.toLocaleDateString("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
  });
}

// Format relative time
function formatRelativeTime(timestamp: number): string {
  const now = Date.now() / 1000;
  const diff = now - timestamp;

  if (diff < 60) return "just now";
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 604800) return `${Math.floor(diff / 86400)}d ago`;
  return formatDate(timestamp);
}

// Extract preview text from Lexical JSON content
function extractPreviewText(content: string, maxLength: number = 120): string {
  if (!content) return "";

  try {
    const parsed = JSON.parse(content);
    const extractText = (node: unknown): string => {
      if (!node || typeof node !== "object") return "";
      const n = node as Record<string, unknown>;
      if (n.type === "text" && typeof n.text === "string") return n.text;
      if (Array.isArray(n.children)) {
        return n.children.map(extractText).join(" ");
      }
      return "";
    };

    const text = extractText(parsed.root || parsed);
    return text.slice(0, maxLength) + (text.length > maxLength ? "..." : "");
  } catch {
    return "";
  }
}

interface TalkTracksCardsViewProps {
  talkTracks: TalkTrack[];
  onViewTalkTrack: (trackId: number | string) => void;
  onNewTalkTrack: () => void | Promise<void>;
  onDeleteTalkTrack: (trackId: number | string) => Promise<void>;
  onRefreshTalkTracks?: () => void;
}

export function TalkTracksCardsView({
  talkTracks,
  onViewTalkTrack,
  onNewTalkTrack,
  onDeleteTalkTrack,
  onRefreshTalkTracks,
}: TalkTracksCardsViewProps) {
  const [searchQuery, setSearchQuery] = useState(() => {
    return localStorage.getItem(TALKTRACKS_SEARCH_QUERY_STORAGE_KEY) ?? "";
  });
  const [sortOption, setSortOption] = useState<SortOption>(() => {
    const saved = localStorage.getItem(TALKTRACKS_SORT_OPTION_STORAGE_KEY);
    return isTalkTracksSortOption(saved) ? saved : "date-desc";
  });
  const [viewMode, setViewMode] = useState<ViewMode>(() => {
    const saved = localStorage.getItem(TALKTRACKS_VIEW_MODE_STORAGE_KEY);
    return isTalkTracksViewMode(saved) ? saved : "row";
  });
  const [showSortDropdown, setShowSortDropdown] = useState(false);
  const sortDropdownRef = useRef<HTMLDivElement>(null);

  // Persist UI state across navigation (unmount/mount)
  useEffect(() => {
    localStorage.setItem(TALKTRACKS_SEARCH_QUERY_STORAGE_KEY, searchQuery);
  }, [searchQuery]);

  useEffect(() => {
    localStorage.setItem(TALKTRACKS_SORT_OPTION_STORAGE_KEY, sortOption);
  }, [sortOption]);

  useEffect(() => {
    localStorage.setItem(TALKTRACKS_VIEW_MODE_STORAGE_KEY, viewMode);
  }, [viewMode]);

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (sortDropdownRef.current && !sortDropdownRef.current.contains(e.target as Node)) {
        setShowSortDropdown(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const handleUpdateIcon = async (trackId: number | string, icon: string | null) => {
    try {
      await invoke("update_talk_track_icon", { id: trackId, icon });
      onRefreshTalkTracks?.();
    } catch (err) {
      console.error("Failed to update talk track icon:", err);
      toastError(`Failed to update talk track icon: ${getErrorMessage(err)}`);
    }
  };

  const handleDelete = async (trackId: number | string, e: React.MouseEvent) => {
    e.stopPropagation();
    await onDeleteTalkTrack(trackId);
  };

  // Filter talk tracks by search query
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const filteredTalkTracks = useMemo(() => {
    if (!deferredSearchQuery.trim()) return talkTracks;

    const query = deferredSearchQuery.toLowerCase();
    return talkTracks.filter((track) => {
      const titleMatch = track.title.toLowerCase().includes(query);
      const contentMatch = extractPreviewText(track.content, 500).toLowerCase().includes(query);
      return titleMatch || contentMatch;
    });
  }, [talkTracks, deferredSearchQuery]);

  // Sort talk tracks
  const sortedTalkTracks = useMemo(() => {
    return [...filteredTalkTracks].sort((a, b) => {
      switch (sortOption) {
        case "date-desc":
          return b.updated_at - a.updated_at;
        case "date-asc":
          return a.updated_at - b.updated_at;
        case "title-asc":
          return a.title.toLowerCase().localeCompare(b.title.toLowerCase());
        case "title-desc":
          return b.title.toLowerCase().localeCompare(a.title.toLowerCase());
        case "order":
          return a.sort_order - b.sort_order;
        default:
          return b.updated_at - a.updated_at;
      }
    });
  }, [filteredTalkTracks, sortOption]);

  // Group talk tracks by date (only when sorting by date)
  const groupedTalkTracks = useMemo(() => {
    // Only group when sorting by date
    if (!sortOption.startsWith("date-")) {
      return [{ label: "All Talk Tracks", tracks: sortedTalkTracks }];
    }

    const groups: { label: string; tracks: TalkTrack[] }[] = [];
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
    const weekAgo = new Date(today.getTime() - 7 * 24 * 60 * 60 * 1000);
    const monthAgo = new Date(today.getTime() - 30 * 24 * 60 * 60 * 1000);

    const todayTracks: TalkTrack[] = [];
    const yesterdayTracks: TalkTrack[] = [];
    const thisWeekTracks: TalkTrack[] = [];
    const thisMonthTracks: TalkTrack[] = [];
    const olderTracks: TalkTrack[] = [];

    sortedTalkTracks.forEach((track) => {
      const trackDate = new Date(track.updated_at * 1000);
      if (trackDate >= today) {
        todayTracks.push(track);
      } else if (trackDate >= yesterday) {
        yesterdayTracks.push(track);
      } else if (trackDate >= weekAgo) {
        thisWeekTracks.push(track);
      } else if (trackDate >= monthAgo) {
        thisMonthTracks.push(track);
      } else {
        olderTracks.push(track);
      }
    });

    // For ascending order, reverse the group order
    const groupOrder = sortOption === "date-asc"
      ? [
          { label: "Older", tracks: olderTracks },
          { label: "This Month", tracks: thisMonthTracks },
          { label: "This Week", tracks: thisWeekTracks },
          { label: "Yesterday", tracks: yesterdayTracks },
          { label: "Today", tracks: todayTracks },
        ]
      : [
          { label: "Today", tracks: todayTracks },
          { label: "Yesterday", tracks: yesterdayTracks },
          { label: "This Week", tracks: thisWeekTracks },
          { label: "This Month", tracks: thisMonthTracks },
          { label: "Older", tracks: olderTracks },
        ];

    groupOrder.forEach(({ label, tracks }) => {
      if (tracks.length > 0) {
        groups.push({ label, tracks });
      }
    });

    return groups;
  }, [sortedTalkTracks, sortOption]);

  // Get sort option label
  const getSortLabel = (option: SortOption): string => {
    switch (option) {
      case "date-desc": return "Updated (Newest)";
      case "date-asc": return "Updated (Oldest)";
      case "title-asc": return "Title (A-Z)";
      case "title-desc": return "Title (Z-A)";
      case "order": return "Custom Order";
    }
  };

  return (
    <div className="talk-tracks-cards-view">
      <div className="talk-tracks-breadcrumb-bar">
        <div className="talk-tracks-breadcrumb">
          <span className="talk-tracks-breadcrumb__label">Talk Tracks</span>
          <span className="talk-tracks-breadcrumb__sep"><svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg></span>
          <span className="breadcrumb-pill talk-tracks-breadcrumb__pill">
            {filteredTalkTracks.length} {filteredTalkTracks.length === 1 ? "track" : "tracks"}
          </span>
        </div>
        <HeaderActionRow className="talk-tracks-breadcrumb__actions">
          <PresenceAvatars />
          {talkTracks.length > 0 && (
            <>
              <HeaderSearch
                value={searchQuery}
                onValueChange={setSearchQuery}
                label="Search talk tracks"
              />

              {/* Sort Dropdown */}
              <div className="talk-tracks-dropdown-sort" ref={sortDropdownRef}>
                <HeaderActionButton
                  label={`Sort talk tracks: ${getSortLabel(sortOption)}`}
                  icon={<LuArrowUpDown />}
                  selected={showSortDropdown}
                  onClick={() => setShowSortDropdown(!showSortDropdown)}
                />
                {showSortDropdown && (
                  <div className="talk-tracks-dropdown-sort__menu">
                    {(["date-desc", "date-asc", "title-asc", "title-desc", "order"] as SortOption[]).map((option) => (
                      <button
                        key={option}
                        className={`talk-tracks-dropdown-sort__item ${sortOption === option ? "talk-tracks-dropdown-sort__item--active" : ""}`}
                        onClick={() => {
                          setSortOption(option);
                          setShowSortDropdown(false);
                        }}
                      >
                        {sortOption === option && <CheckIcon width={12} height={12} />}
                        <span>{getSortLabel(option)}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              {/* View Toggle */}
              <HeaderActionGroup label="Talk tracks view">
                <HeaderActionButton
                  label="Card view"
                  icon={<LuLayoutGrid />}
                  selected={viewMode === "card"}
                  onClick={() => setViewMode("card")}
                  aria-pressed={viewMode === "card"}
                />
                <HeaderActionButton
                  label="Row view"
                  icon={<LuList />}
                  selected={viewMode === "row"}
                  onClick={() => setViewMode("row")}
                  aria-pressed={viewMode === "row"}
                />
              </HeaderActionGroup>
            </>
          )}
          <HeaderActionButton
            label="New talk track"
            icon={<LuPlus />}
            iconOnly={false}
            tone="primary"
            onClick={onNewTalkTrack}
          />
        </HeaderActionRow>
      </div>

      <div className={`talk-tracks-cards-view__content ${filteredTalkTracks.length === 0 || viewMode === "card" ? 'talk-tracks-cards-view__content--padded' : ''}`}>
        {filteredTalkTracks.length === 0 ? (
          <div className="talk-tracks-cards-view__empty">
            {searchQuery ? (
              <p>No talk tracks match "{searchQuery}"</p>
            ) : (
              <>
                <div className="talk-tracks-cards-view__empty-art" aria-hidden="true">
                  <svg viewBox="20 0 220 170" fill="none" xmlns="http://www.w3.org/2000/svg">
                    <defs>
                      <linearGradient id="talkDocGrad" x1="110" y1="30" x2="110" y2="120" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="var(--surface-1)" />
                        <stop offset="1" stopColor="var(--surface-2)" />
                      </linearGradient>
                      <linearGradient id="talkAccentGrad" x1="110" y1="20" x2="110" y2="130" gradientUnits="userSpaceOnUse">
                        <stop offset="0" stopColor="var(--accent-color)" stopOpacity="0.15" />
                        <stop offset="1" stopColor="var(--accent-color)" stopOpacity="0.02" />
                      </linearGradient>
                    </defs>

                    {/* Floor Shadow */}
                    <ellipse cx="128" cy="136" rx="72" ry="8" fill="color-mix(in srgb, var(--accent-color) 10%, transparent)" />

                    {/* Background card (tilted right) */}
                    <rect x="95" y="32" width="76" height="96" rx="12" transform="rotate(6 133 80)" fill="url(#talkAccentGrad)" stroke="color-mix(in srgb, var(--accent-color) 20%, transparent)" strokeWidth="1.5" />

                    {/* Foreground card */}
                    <rect x="85" y="24" width="86" height="104" rx="12" fill="url(#talkDocGrad)" stroke="color-mix(in srgb, var(--border-1) 80%, transparent)" strokeWidth="1.5" />

                    {/* Clip top tab */}
                    <rect x="110" y="20" width="36" height="12" rx="4" fill="color-mix(in srgb, var(--accent-color) 25%, transparent)" stroke="var(--accent-color)" strokeWidth="1.5" />

                    {/* Bullet point lines */}
                    <g>
                      {/* Line 1 */}
                      <circle cx="102" cy="50" r="3" fill="var(--accent-color)" opacity="0.7" />
                      <rect x="111" y="47" width="44" height="4" rx="2" fill="var(--text-tertiary)" opacity="0.35" />

                      {/* Line 2 */}
                      <circle cx="102" cy="66" r="3" fill="var(--accent-color)" opacity="0.5" />
                      <rect x="111" y="63" width="36" height="4" rx="2" fill="var(--text-tertiary)" opacity="0.25" />

                      {/* Line 3 */}
                      <circle cx="102" cy="82" r="3" fill="var(--accent-color)" opacity="0.35" />
                      <rect x="111" y="79" width="40" height="4" rx="2" fill="var(--text-tertiary)" opacity="0.2" />

                      {/* Line 4 */}
                      <circle cx="102" cy="98" r="3" fill="var(--text-tertiary)" opacity="0.2" />
                      <rect x="111" y="95" width="30" height="4" rx="2" fill="var(--text-tertiary)" opacity="0.15" />
                    </g>
                  </svg>
                </div>
                <h3>No talk tracks yet</h3>
                <p>Build scripted messaging and talking points for your calls.</p>
                <button
                  className="talk-tracks-cards-view__empty-btn"
                  onClick={onNewTalkTrack}
                >
                  <PlusIcon width={16} height={16} />
                  Create Talk Track
                </button>
              </>
            )}
          </div>
        ) : viewMode === "card" ? (
          /* Card View */
          <div className="talk-tracks-grid">
            {sortedTalkTracks.map((track) => (
              <div
                key={track.id}
                className="talk-track-card"
                onClick={() => onViewTalkTrack(track.id)}
              >
                <div className="talk-track-card__header">
                  <IconPicker
                    selectedIcon={track.icon}
                    onSelectIcon={(icon) => handleUpdateIcon(track.id, icon)}
                    size={16}
                  />
                  <span className="talk-track-card__title">{track.title}</span>
                  <div className="talk-track-card__actions">
                    <button
                      className="talk-track-card__action talk-track-card__action--danger"
                      onClick={(e) => handleDelete(track.id, e)}
                      title="Delete"
                    >
                      <TrashIcon width={12} height={12} />
                    </button>
                  </div>
                </div>
                <div className="talk-track-card__preview">
                  {extractPreviewText(track.content) || "No content yet..."}
                </div>
                <div className="talk-track-card__footer">
                  <span className="talk-track-card__date">
                    <TimerIcon width={12} height={12} />
                    {formatRelativeTime(track.updated_at)}
                  </span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          /* Row View */
          <div className="talk-tracks-list">
            {groupedTalkTracks.map((group) => (
              <div key={group.label} className="talk-tracks-list__group">
                <div className="session-list__group-header">
                  <span className="session-list__group-label">{group.label}</span>
                  <span className="session-list__group-count">{group.tracks.length}</span>
                </div>
                {group.tracks.map((track) => (
                  <div
                    key={track.id}
                    className="talk-track-row"
                    onClick={() => onViewTalkTrack(track.id)}
                  >
                    <div className="talk-track-row__left">
                      <IconPicker
                        selectedIcon={track.icon}
                        onSelectIcon={(icon) => handleUpdateIcon(track.id, icon)}
                        size={14}
                      />
                      <span className="talk-track-row__title">{track.title}</span>
                      <span className="talk-track-row__preview">
                        {extractPreviewText(track.content, 60)}
                      </span>
                    </div>
                    <div className="talk-track-row__right">
                      <span className="talk-track-row__date">
                        {formatDate(track.updated_at)}
                      </span>
                      <div className="talk-track-row__actions">
                        <ActionIconButton
                          label="Delete talk track"
                          size="compact"
                          tone="danger"
                          className="talk-track-row__action"
                          onClick={(e) => handleDelete(track.id, e)}
                        >
                          <TrashIcon width={12} height={12} />
                        </ActionIconButton>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
