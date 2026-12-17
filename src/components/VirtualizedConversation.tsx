import { useRef, useEffect } from "react";
import { ConversationItem, PinnedResource } from "../types";
import { ConversationMessage } from "./ConversationMessage";

interface VirtualizedConversationProps {
  conversation: ConversationItem[];
  isPinned?: (
    conversationId: number,
    type: "recommendation" | "source",
    sourceUrl?: string
  ) => boolean;
  pinnedResources?: PinnedResource[];
  pinResource?: (resource: Omit<PinnedResource, "id">) => void;
  unpinResource?: (id: string) => void;
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  streamingMessageId?: number | null;
}

export function VirtualizedConversation({
  conversation,
  isPinned,
  pinnedResources,
  pinResource,
  unpinResource,
  scrollRef,
  streamingMessageId,
}: VirtualizedConversationProps) {
  const parentRef = useRef<HTMLDivElement>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const isUserScrollingRef = useRef(false);
  const lastScrollTopRef = useRef(0);

  // Handle scroll to detect user scrolling vs programmatic scroll
  useEffect(() => {
    const element = parentRef.current;
    if (!element) return;

    let scrollTimeout: ReturnType<typeof setTimeout>;

    const handleScroll = () => {
      const scrollTop = element.scrollTop;
      const scrollHeight = element.scrollHeight;
      const clientHeight = element.clientHeight;

      const isAtBottom = scrollHeight - scrollTop - clientHeight < 50;
      const scrollingUp = scrollTop < lastScrollTopRef.current - 5;

      lastScrollTopRef.current = scrollTop;

      if (scrollingUp && !isAtBottom) {
        isUserScrollingRef.current = true;
      } else if (isAtBottom) {
        isUserScrollingRef.current = false;
      }

      clearTimeout(scrollTimeout);
      scrollTimeout = setTimeout(() => {
        if (isAtBottom) {
          isUserScrollingRef.current = false;
        }
      }, 150);
    };

    element.addEventListener("scroll", handleScroll, { passive: true });
    return () => {
      element.removeEventListener("scroll", handleScroll);
      clearTimeout(scrollTimeout);
    };
  }, []);

  // Auto-scroll to bottom when new messages arrive (unless user is scrolling)
  useEffect(() => {
    if (conversation.length > 0 && !isUserScrollingRef.current) {
      endRef.current?.scrollIntoView({ behavior: "instant" });
    }
  }, [conversation.length]);

  // Expose scroll ref for external use
  useEffect(() => {
    if (scrollRef && parentRef.current) {
      (scrollRef as React.MutableRefObject<HTMLDivElement | null>).current =
        parentRef.current;
    }
  }, [scrollRef]);

  if (conversation.length === 0) {
    return (
      <div className="conversation-messages">
        <div className="conversation-messages-inner">
          <div className="placeholder">
            AI recommendations and chat messages will appear here...
          </div>
        </div>
      </div>
    );
  }

  // Find the user query for each assistant message (for feedback)
  const getUserQueryForAssistant = (index: number): string | undefined => {
    // Look backwards from the assistant message to find the preceding user message
    for (let i = index - 1; i >= 0; i--) {
      if (conversation[i].type === "user") {
        return conversation[i].content;
      }
    }
    return undefined;
  };

  return (
    <div ref={parentRef} className="conversation-messages">
      <div className="conversation-messages-inner">
        {conversation.map((item, index) => (
          <ConversationMessage
            key={item.id}
            item={item}
            isPinned={isPinned}
            pinnedResources={pinnedResources}
            pinResource={pinResource}
            unpinResource={unpinResource}
            showPinButton={!!(isPinned && pinnedResources && pinResource && unpinResource)}
            userQuery={item.type === "assistant" ? getUserQueryForAssistant(index) : undefined}
            isStreaming={item.id === streamingMessageId}
          />
        ))}
        <div ref={endRef} />
      </div>
    </div>
  );
}
