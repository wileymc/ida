import { useRef, useEffect } from "react";
import { ConversationMessage } from "./ConversationMessage";
import { PinnedResource, DocumentSource } from "../types";
import "./RecommendationsPanel.css";
import { RecommendationsIcon } from "./icons";

interface RecommendationItem {
  type: "recommendation";
  id: number;
  content: string;
  sources: DocumentSource[];
  timestamp: string;
}

interface RecommendationsPanelProps {
  recommendations: RecommendationItem[];
  isPinned: (conversationId: number, type: "recommendation" | "source", sourceUrl?: string) => boolean;
  pinnedResources: PinnedResource[];
  pinResource: (resource: Omit<PinnedResource, "id">) => void;
  unpinResource: (id: string) => void;
}

export function RecommendationsPanel({
  recommendations,
  isPinned,
  pinnedResources,
  pinResource,
  unpinResource,
}: RecommendationsPanelProps) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const isUserScrollingRef = useRef(false);

  // Auto-scroll to bottom when new recommendations arrive (unless user is scrolling)
  useEffect(() => {
    if (scrollRef.current && !isUserScrollingRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [recommendations]);

  // Detect when user is manually scrolling
  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;

    let scrollTimeout: NodeJS.Timeout;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = container;
      const isAtBottom = scrollHeight - scrollTop - clientHeight < 50;

      if (!isAtBottom) {
        isUserScrollingRef.current = true;
      } else {
        isUserScrollingRef.current = false;
      }

      clearTimeout(scrollTimeout);
      scrollTimeout = setTimeout(() => {
        isUserScrollingRef.current = false;
      }, 1000);
    };

    container.addEventListener("scroll", handleScroll);
    return () => {
      container.removeEventListener("scroll", handleScroll);
      clearTimeout(scrollTimeout);
    };
  }, []);

  return (
    <div className="recommendations-panel-container" ref={scrollRef}>
      {recommendations.length === 0 ? (
        <div className="recommendations-empty">
          <div className="recommendations-empty-icon"><RecommendationsIcon width={36} /></div>
          <p className="recommendations-empty-title">
            No recommendations yet
          </p>
          <p className="recommendations-empty-subtitle">
            Start recording to receive AI-powered recommendations based on your
            conversation and documentation
          </p>
        </div>
      ) : (
        <div className="recommendations-list">
          {recommendations.map((rec) => (
            <ConversationMessage
              key={rec.id}
              item={rec}
              isPinned={isPinned}
              pinnedResources={pinnedResources}
              pinResource={pinResource}
              unpinResource={unpinResource}
            />
          ))}
        </div>
      )}
    </div>
  );
}
