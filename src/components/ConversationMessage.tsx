import { memo, useMemo, useState } from "react";
import { ConversationItem, PinnedResource } from "../types";
import { CopyButton } from "./CopyButton";
import {
  AlertIcon,
  CheckIcon,
  IdaFullIcon,
  NavArrowRightIcon,
  PinIcon,
  SourcesIcon,
  ThumbDownIcon,
  ThumbUpIcon,
} from "./icons";
import { renderMessageWithLinks } from "../utils/messageRenderers";
import { FeedbackModal } from "./modals";

interface ParsedSource {
  url: string;
  title: string;
}

const URL_TOKEN_PATTERN = /((?:https?:\/\/|file:\/\/|local:\/\/)\S+)/i;

function isSourcesHeaderLine(line: string): boolean {
  const normalized = line
    .toLowerCase()
    .replace(/[>*_`]/g, "")
    .replace(/^\s*[-•*]\s+/, "")
    .replace(/^\s*#{1,6}\s*/, "")
    .trim();

  return /^(?:source|sources|references|citations?)\b/.test(normalized);
}

function isSourceEntryLine(line: string): boolean {
  const trimmed = stripSourceListMarker(line);
  return (
    /^\[.+\]\(.+\)$/.test(trimmed) ||
    /<a\s+[^>]*href=["'][^"']+["'][^>]*>.*<\/a>/i.test(trimmed) ||
    /^(?:https?:\/\/|file:\/\/|local:\/\/)/i.test(trimmed) ||
    URL_TOKEN_PATTERN.test(trimmed)
  );
}

function stripSourceListMarker(line: string): string {
  return line
    .replace(/^[-*•]\s+/, "")
    .replace(/^\d+[.)]\s+/, "")
    .trim();
}

function normalizeTrailingPunctuation(text: string): string {
  return text.replace(/[\s.,;:!…]+$/g, "").trim();
}

function normalizeSourceTitle(rawTitle: string, fallbackUrl: string): string {
  const trimmed = rawTitle.trim();
  if (!trimmed) {
    return fallbackUrl;
  }

  const metadataMatch = trimmed.match(/\s+(?:name|title)\s*:/i);
  const withoutMetadata = metadataMatch
    ? trimmed.slice(0, metadataMatch.index).trim()
    : trimmed;

  const normalized = withoutMetadata
    .replace(/^\[+/, "")
    .replace(/\]+$/, "")
    .replace(/\s*[›»]+\s*$/, "")
    .trim();

  return normalized || fallbackUrl;
}

function parseSourceFromLine(lineContent: string): ParsedSource {
  const trimmedLine = lineContent.trim();

  const htmlAnchorInLine = trimmedLine.match(/<a\s+[^>]*href=["']([^"']+)["'][^>]*>(.*?)<\/a>/i);
  if (htmlAnchorInLine) {
    const url = normalizeTrailingPunctuation(htmlAnchorInLine[1]);
    const title = normalizeSourceTitle(htmlAnchorInLine[2], url);
    return { url, title };
  }

  // Match markdown links even when followed by trailing punctuation (e.g. ")....")
  const mdLinkInLine = trimmedLine.match(/\[([^\]]+)\]\(([^)]+)\)/);
  if (mdLinkInLine) {
    const linkTarget = mdLinkInLine[2].trim();
    const urlFromTarget = linkTarget.match(URL_TOKEN_PATTERN)?.[1] || linkTarget.split(/\s+/)[0];
    const url = normalizeTrailingPunctuation(urlFromTarget);
    const title = normalizeSourceTitle(mdLinkInLine[1], url);
    return { url, title };
  }

  // Fallback: extract a URL token from mixed text
  const extractedUrl = trimmedLine.match(URL_TOKEN_PATTERN)?.[1];
  if (extractedUrl) {
    const normalizedUrl = normalizeTrailingPunctuation(extractedUrl);
    const possibleTitle = trimmedLine
      .replace(extractedUrl, "")
      .replace(/^[-–—:\s]+|[-–—:\s]+$/g, "")
      .trim();

    if (possibleTitle) {
      return {
        url: normalizedUrl,
        title: normalizeSourceTitle(possibleTitle, normalizedUrl),
      };
    }

    return { url: normalizedUrl, title: normalizedUrl };
  }

  // Fall back to plain URL format (or keep raw line if malformed)
  const normalizedLine = normalizeTrailingPunctuation(trimmedLine);
  try {
    const urlObj = new URL(normalizedLine);
    const pathParts = urlObj.pathname.split("/").filter((p) => p);
    const pageName = pathParts[pathParts.length - 1] || urlObj.hostname;

    // Build title from page name and hash fragment
    let title = formatSegment(pageName);

    // If there's a hash fragment, append it as a subsection (if readable)
    if (urlObj.hash) {
      const hashSection = formatSegment(urlObj.hash.substring(1));
      if (hashSection) {
        title = `${title} › ${hashSection}`;
      }
    }

    return { url: normalizedLine, title };
  } catch {
    return { url: normalizedLine, title: normalizedLine };
  }
}

function isClickableSourceUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "file:";
  } catch {
    return false;
  }
}

// Format a URL segment to title case (e.g., "getting-started" → "Getting Started")
function formatSegment(segment: string): string {
  let text = segment
    .replace(/\.(html|htm|md)$/, "")
    .replace(/[-_]/g, " ");

  // If no spaces and looks like camelCase/PascalCase, insert spaces before capitals
  // e.g., "HowDoILinkMyAccount" → "How Do I Link My Account"
  if (!text.includes(" ") && /[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(text)) {
    text = text
      // Insert space before capital letters that follow lowercase
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      // Insert space before the last capital in a sequence of capitals followed by lowercase
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2");
  }

  // If still no spaces and very long, it's likely an unreadable slug - return null to skip
  if (!text.includes(" ") && text.length > 30) {
    return "";
  }

  return text
    .split(" ")
    .map(word => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

// Parse sources from assistant message content
// Supports two formats:
// 1. Markdown links: - [Title › Heading](url)
// 2. Plain URLs: - url
function parseSourcesFromContent(content: string): { cleanContent: string; sources: ParsedSource[] } {
  const lines = content.split("\n");

  let sourcesHeaderIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (isSourcesHeaderLine(lines[i])) {
      const hasCandidateSources = lines
        .slice(i + 1)
        .some((line) => isSourceEntryLine(line));
      if (hasCandidateSources) {
        sourcesHeaderIndex = i;
        break;
      }
    }
  }

  if (sourcesHeaderIndex === -1) {
    return { cleanContent: content, sources: [] };
  }

  const cleanContent = lines.slice(0, sourcesHeaderIndex).join("\n").trimEnd();
  const sectionLines = lines
    .slice(sourcesHeaderIndex + 1)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const sources: ParsedSource[] = [];
  for (let i = 0; i < sectionLines.length; i++) {
    const currentLine = stripSourceListMarker(sectionLines[i]);
    if (!currentLine) continue;

    // Direct source line: markdown link, URL-only, or mixed title+URL
    if (isSourceEntryLine(currentLine)) {
      sources.push(parseSourceFromLine(currentLine));
      continue;
    }

    // Two-line source format:
    // - Some title
    //   https://example.com/path
    const nextLine = sectionLines[i + 1] ? stripSourceListMarker(sectionLines[i + 1]) : "";
    const nextUrl = nextLine.match(URL_TOKEN_PATTERN)?.[1];
    if (nextUrl) {
      const normalizedUrl = normalizeTrailingPunctuation(nextUrl);
      sources.push({
        title: normalizeSourceTitle(currentLine, normalizedUrl),
        url: normalizedUrl,
      });
      i += 1;
    }
  }

  return { cleanContent, sources };
}

interface ConversationMessageProps {
  item: ConversationItem;
  isPinned?: (
    conversationId: number,
    type: "recommendation" | "source",
    sourceUrl?: string
  ) => boolean;
  pinnedResources?: PinnedResource[];
  pinResource?: (resource: Omit<PinnedResource, "id">) => void;
  unpinResource?: (id: string) => void;
  /** Whether source actions (copy/pin) should be shown for sources */
  showPinButton?: boolean;
  /** The user query that generated this response (for feedback) */
  userQuery?: string;
  /** Optional custom loading text for assistant placeholder state */
  loadingLabel?: string;
  /** Whether this assistant message is currently receiving streamed content */
  isStreaming?: boolean;
  /** Optional loading kind badge for assistant placeholder state */
  loadingKind?: "internal" | "mcp";
  /** Optional MCP tool timeline to render inline with an assistant response */
  toolTimeline?: Array<{
    id: number;
    phase: "start" | "done" | "error";
    rawToolName?: string;
    toolName: string;
    toolKind: "internal" | "mcp";
    message: string;
  }>;
}

function ToolPhaseIcon({ phase }: { phase: "start" | "done" | "error" }) {
  switch (phase) {
    case "done":
      return <CheckIcon width={12} height={12} />;
    case "error":
      return <AlertIcon width={12} height={12} />;
    default:
      return <NavArrowRightIcon width={12} height={12} />;
  }
}

export const ConversationMessage = memo(
  function ConversationMessage({
    item,
    isPinned,
    pinnedResources,
    pinResource,
    unpinResource,
    showPinButton = true,
    userQuery,
    loadingLabel,
    isStreaming = false,
    loadingKind,
    toolTimeline,
  }: ConversationMessageProps) {
    // Feedback state
    const [feedbackGiven, setFeedbackGiven] = useState<"up" | "down" | null>(null);
    const [feedbackModalOpen, setFeedbackModalOpen] = useState(false);

    // Parse sources from assistant/recommendation message content
    const { cleanContent, sources: parsedSources } = useMemo(() => {
      if (item.type === "assistant" || item.type === "recommendation") {
        return parseSourcesFromContent(item.content);
      }
      return { cleanContent: item.content, sources: [] };
    }, [item.type, item.content]);

    const recommendationSources = useMemo(() => {
      if (item.type !== "recommendation" || !item.sources) return [];
      return item.sources
        .map((source) => {
          const sourceUrl = source.url || "";
          return {
            url: sourceUrl,
            title: source.heading?.trim() ? `${source.title} › ${source.heading}` : source.title,
          };
        })
        .filter((source) => source.url || source.title);
    }, [item]);

    // Use parsed sources for assistant, recommendation sources from structured payload with parsed fallback
    const displaySources = item.type === "assistant"
      ? parsedSources
      : item.type === "recommendation"
        ? (recommendationSources.length > 0 ? recommendationSources : parsedSources)
        : [];

    const hasRenderableSources = displaySources.length > 0;
    // Content to render (strip sources section only when we can render source cards)
    const contentToRender = item.type === "assistant" || item.type === "recommendation"
      ? (hasRenderableSources ? cleanContent : item.content)
      : item.content;

    const pinActionsEnabled =
      showPinButton &&
      !!(isPinned && pinnedResources && pinResource && unpinResource);

    // Parse context from user message if present (just extract the actual message)
    const userMessageContent = useMemo(() => {
      if (item.type === "user") {
        const contextMatch = item.content.match(/^\[CONTEXT:(\d+)\](.*)$/s);
        if (contextMatch) {
          return contextMatch[2]; // Just return the message without any indicator
        }
      }
      return item.content;
    }, [item.type, item.content]);

    // Handle thumbs up feedback
    const handleThumbsUp = () => {
      setFeedbackGiven("up");
      // For positive feedback, we just mark it - no modal needed
    };

    // Handle thumbs down feedback - opens correction modal
    const handleThumbsDown = () => {
      setFeedbackGiven("down");
      setFeedbackModalOpen(true);
    };

    const inlineToolTimeline = item.type === "assistant" ? toolTimeline ?? [] : [];

    return (
      <div className={`conversation-item ${item.type}`}>
        <div className="item-header">
          <span className="item-label">
            {item.type === "recommendation" && (
              <div className="inline-flex gap-1 items-center">
                <IdaFullIcon className="ida-chat-logo" width={14} height={14} /> Ida
                <span style={{ opacity: 0.6, marginLeft: "0.25rem" }}>
                  • Recommendation
                </span>
              </div>
            )}
            {item.type === "assistant" && (
              <div className="inline-flex gap-1 items-center">
                <IdaFullIcon className="ida-chat-logo" width={14} height={14} /> Ida
              </div>
            )}
          </span>
          <div className="item-actions">
            {/* Feedback buttons for assistant messages */}
            {item.type === "assistant" && userQuery && (
              <div className="feedback-buttons">
                <button
                  className={`feedback-btn ${feedbackGiven === "up" ? "active positive" : ""}`}
                  onClick={handleThumbsUp}
                  title="Good response"
                  disabled={feedbackGiven !== null}
                >
                  <ThumbUpIcon width={14} height={14} />
                </button>
                <button
                  className={`feedback-btn ${feedbackGiven === "down" ? "active negative" : ""}`}
                  onClick={handleThumbsDown}
                  title="Report incorrect response"
                  disabled={feedbackGiven === "up"}
                >
                  <ThumbDownIcon width={14} height={14} />
                </button>
              </div>
            )}
          </div>
        </div>
        <div className="item-content">
          {inlineToolTimeline.length > 0 && (
            <div className="agent-chat-panel__tool-timeline" aria-live="polite">
              {inlineToolTimeline.map((toolItem) => (
                <div
                  key={toolItem.id}
                  className={`agent-chat-panel__tool-timeline-row phase-${toolItem.phase}`}
                >
                  <span className="agent-chat-panel__tool-timeline-icon" aria-hidden="true">
                    <ToolPhaseIcon phase={toolItem.phase} />
                  </span>
                  <span className="agent-chat-panel__tool-timeline-text">
                    {toolItem.message}
                  </span>
                </div>
              ))}
            </div>
          )}
          {item.type === "assistant" && !contentToRender.trim() ? (
            <div className="loading-orb-container">
              <div className="loading-orb">
                <div className="orb-core"></div>
                <div className="orb-ring"></div>
              </div>
              <span className="loading-text">
                {loadingLabel || "Thinking..."}
              </span>
              {loadingKind && (
                <span className={`loading-tool-kind ${loadingKind === "mcp" ? "is-mcp" : "is-internal"}`}>
                  {loadingKind === "mcp" ? "External" : "Internal"}
                </span>
              )}
            </div>
          ) : item.type === "assistant" || item.type === "recommendation" ? (
            renderMessageWithLinks(contentToRender, undefined, isStreaming)
          ) : (
            userMessageContent
          )}
        </div>
        {displaySources.length > 0 && (
            <div className="message-sources">
              <div className="sources-label">
                <SourcesIcon width={14} height={14} /> Sources:
              </div>
              {displaySources.map((source, idx) => (
                <div key={idx} className="item-source">
                  {source.url ? (
                    <>
                      <div className="source-info">
                        {isClickableSourceUrl(source.url) ? (
                          <a
                            href={source.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="source-title"
                          >
                            {normalizeSourceTitle(source.title, source.url)}
                          </a>
                        ) : (
                          <span className="source-title">{normalizeSourceTitle(source.title, source.url)}</span>
                        )}
                        <span className="source-url-muted">{source.url}</span>
                      </div>
                      {source.url && (
                        <div className="source-actions">
                          <CopyButton
                            text={source.url}
                            className="menu-btn icon-only source-action-btn"
                            title="Copy URL"
                            successMessage="URL copied to clipboard"
                          />
                          {pinActionsEnabled && (
                            <button
                              className={`menu-btn icon-only source-action-btn source-pin-btn ${
                                isPinned(item.id, "source", source.url)
                                  ? "source-action-btn--active"
                                  : ""
                              }`}
                              onClick={() => {
                                if (isPinned(item.id, "source", source.url)) {
                                  const pinned = pinnedResources.find(
                                    (r) =>
                                      r.conversationId === item.id &&
                                      r.type === "source" &&
                                      r.url === source.url
                                  );
                                  if (pinned) unpinResource(pinned.id);
                                } else {
                                  pinResource({
                                    type: "source",
                                    title: source.title,
                                    content: source.url,
                                    url: source.url,
                                    timestamp: item.timestamp,
                                    conversationId: item.id,
                                  });
                                }
                              }}
                              title={
                                isPinned(item.id, "source", source.url)
                                  ? "Unpin"
                                  : "Pin source"
                              }
                            >
                              <PinIcon width={14} height={14} />
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  ) : (
                    <span className="source-text">
                      {source.title}
                    </span>
                  )}
                </div>
              ))}
            </div>
          )}

        {/* Feedback Modal for corrections */}
        {item.type === "assistant" && userQuery && (
          <FeedbackModal
            isOpen={feedbackModalOpen}
            onClose={() => setFeedbackModalOpen(false)}
            query={userQuery}
            originalResponse={cleanContent}
          />
        )}
      </div>
    );
  },
  (prevProps, nextProps) => {
    const timelinesEqual = (() => {
      const prevTimeline = prevProps.toolTimeline ?? [];
      const nextTimeline = nextProps.toolTimeline ?? [];
      if (prevTimeline.length !== nextTimeline.length) return false;

      for (let i = 0; i < prevTimeline.length; i += 1) {
        const prevItem = prevTimeline[i];
        const nextItem = nextTimeline[i];
        if (
          prevItem.id !== nextItem.id ||
          prevItem.phase !== nextItem.phase ||
          prevItem.rawToolName !== nextItem.rawToolName ||
          prevItem.toolName !== nextItem.toolName ||
          prevItem.toolKind !== nextItem.toolKind ||
          prevItem.message !== nextItem.message
        ) {
          return false;
        }
      }

      return true;
    })();

    // Custom comparison - only re-render if item data changes or pin status changes
    if (prevProps.item.id !== nextProps.item.id) return false;
    if (prevProps.item.content !== nextProps.item.content) return false;
    if (prevProps.item.timestamp !== nextProps.item.timestamp) return false;
    if (prevProps.loadingLabel !== nextProps.loadingLabel) return false;
    if (prevProps.loadingKind !== nextProps.loadingKind) return false;
    if (!timelinesEqual) return false;

    // For recommendations, check sources
    if (
      prevProps.item.type === "recommendation" &&
      nextProps.item.type === "recommendation"
    ) {
      if (prevProps.item.sources?.length !== nextProps.item.sources?.length)
        return false;
    }

    // Check if pin status changed for recommendation sources
    if (prevProps.item.type === "recommendation" && prevProps.item.sources) {
      for (const source of prevProps.item.sources) {
        if (source.url) {
          const wasPinned = prevProps.isPinned?.(
            prevProps.item.id,
            "source",
            source.url
          );
          const nowPinned = nextProps.isPinned?.(
            nextProps.item.id,
            "source",
            source.url
          );
          if (wasPinned !== nowPinned) return false;
        }
      }
    }

    // Check if pin status changed for assistant/recommendation parsed sources
    if (prevProps.item.type === "assistant" || prevProps.item.type === "recommendation") {
      const prevParsed = parseSourcesFromContent(prevProps.item.content);
      for (const source of prevParsed.sources) {
        if (source.url) {
          const wasPinned = prevProps.isPinned?.(
            prevProps.item.id,
            "source",
            source.url
          );
          const nowPinned = nextProps.isPinned?.(
            nextProps.item.id,
            "source",
            source.url
          );
          if (wasPinned !== nowPinned) return false;
        }
      }
    }

    return true;
  }
);
