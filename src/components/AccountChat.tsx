import { useState, useRef, useEffect, useCallback } from "react";
import { invoke, listen } from "../lib/platform";
import { ConversationMessage } from "./ConversationMessage";
import { SendIcon, IdaFullIcon } from "./icons";
import type { ConversationItem, PinnedResource, Account, Session, SessionNoteWithSession } from "../types";
import { resolveSessionTitle, resolveSessionTitleFromFields } from "../utils/sessionTitles";
import "./AccountChat.css";

interface AccountChatProps {
  account: Account;
  sessions: Session[];
  sessionNotes: SessionNoteWithSession[];
}

export function AccountChat({ account, sessions, sessionNotes }: AccountChatProps) {
  const [conversation, setConversation] = useState<ConversationItem[]>([]);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [streamingMessageId, setStreamingMessageId] = useState<number | null>(null);
  const chatInputRef = useRef<HTMLInputElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const isUserScrollingRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);

  // Scroll to bottom when new messages arrive
  useEffect(() => {
    if (!isUserScrollingRef.current) {
      messagesEndRef.current?.scrollIntoView({ behavior: "instant" });
    }
  }, [conversation.length]);

  // Handle scroll to detect user scrolling
  useEffect(() => {
    const element = containerRef.current;
    if (!element) return;

    let scrollTimeout: ReturnType<typeof setTimeout>;
    let lastScrollTop = 0;

    const handleScroll = () => {
      const scrollTop = element.scrollTop;
      const scrollHeight = element.scrollHeight;
      const clientHeight = element.clientHeight;

      const isAtBottom = scrollHeight - scrollTop - clientHeight < 50;
      const scrollingUp = scrollTop < lastScrollTop - 5;

      lastScrollTop = scrollTop;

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

  // Build account context for the chat
  const buildAccountContext = useCallback(() => {
    const parts: string[] = [];

    // Account info
    parts.push(`Account: ${account.name}`);
    if (account.domain) parts.push(`Domain: ${account.domain}`);
    if (account.industry) parts.push(`Industry: ${account.industry}`);
    if (account.stage) parts.push(`Stage: ${account.stage}`);

    // Session summary
    if (sessions.length > 0) {
      const totalDuration = sessions.reduce((sum, s) => sum + (s.total_duration || 0), 0);
      const hours = Math.floor(totalDuration / 3600);
      const mins = Math.floor((totalDuration % 3600) / 60);
      parts.push(`\nMeetings: ${sessions.length} sessions (${hours}h ${mins}m total)`);

      // Recent sessions
      const recentSessions = sessions.slice(0, 5);
      if (recentSessions.length > 0) {
        parts.push("\nRecent meetings:");
        recentSessions.forEach(session => {
          const date = new Date(session.created_at * 1000).toLocaleDateString();
          const title = resolveSessionTitle(session);
          parts.push(`- ${date}: ${title}`);
        });
      }
    }

    // Session notes summary
    if (sessionNotes.length > 0) {
      parts.push("\nSession notes available:");
      sessionNotes.slice(0, 5).forEach(note => {
        const title = resolveSessionTitleFromFields(note.session_title, note.calendar_event_summary);
        // Extract first 100 chars of note content
        let preview = "";
        try {
          const parsed = JSON.parse(note.note_content);
          if (parsed.root?.children) {
            // Extract text from Lexical JSON
            const extractText = (node: any): string => {
              if (node.text) return node.text;
              if (node.children) return node.children.map(extractText).join(" ");
              return "";
            };
            preview = extractText(parsed.root).slice(0, 100);
          }
        } catch {
          preview = note.note_content?.slice(0, 100) || "";
        }
        if (preview) {
          parts.push(`- ${title}: ${preview}...`);
        }
      });
    }

    return parts.join("\n");
  }, [account, sessions, sessionNotes]);

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || isLoading) return;

    isUserScrollingRef.current = false;
    setIsLoading(true);

    const userMessage: ConversationItem = {
      type: "user",
      id: Date.now(),
      content: input,
      timestamp: new Date().toLocaleTimeString("en-US", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      }),
    };
    setConversation((prev) => [...prev, userMessage]);
    const currentInput = input;
    setInput("");

    // Prepare conversation history
    const chatHistory = conversation
      .filter((item) => item.type === "user" || item.type === "assistant")
      .map((item) => ({
        role: item.type === "user" ? "user" : "assistant",
        content: item.content,
      }));

    // Create placeholder for streaming response
    const assistantMessageId = Date.now() + 1;
    const assistantMessage: ConversationItem = {
      type: "assistant",
      id: assistantMessageId,
      content: "",
      timestamp: new Date().toLocaleTimeString("en-US", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      }),
    };
    setConversation((prev) => [...prev, assistantMessage]);
    setStreamingMessageId(assistantMessageId);

    // Set up streaming listeners
    let streamContent = "";
    const unlistenChunk = await listen<string>("account-chat-stream-chunk", (event) => {
      streamContent += event.payload;
      setConversation((prev) =>
        prev.map((item) =>
          item.id === assistantMessageId
            ? { ...item, content: streamContent }
            : item
        )
      );
    });

    const unlistenDone = await listen("account-chat-stream-done", () => {
      setIsLoading(false);
      setStreamingMessageId(null);
      unlistenChunk();
      unlistenDone();
      unlistenError();
    });

    const unlistenError = await listen<string>("account-chat-stream-error", (event) => {
      console.error("Account chat stream error:", event.payload);
      setIsLoading(false);
      setStreamingMessageId(null);
      unlistenChunk();
      unlistenDone();
      unlistenError();
    });

    try {
      await invoke<string>("send_account_chat_message", {
        message: currentInput,
        accountContext: buildAccountContext(),
        conversationHistory: chatHistory,
        accountId: account.id,
      });
    } catch (error) {
      console.error("Failed to send account chat message:", error);
      setConversation((prev) =>
        prev.map((item) =>
          item.id === assistantMessageId
            ? { ...item, content: `Sorry, I encountered an error: ${error}` }
            : item
        )
      );
      setIsLoading(false);
      setStreamingMessageId(null);
      unlistenChunk();
      unlistenDone();
      unlistenError();
    }
  };

  // Dummy pin functions for ConversationMessage compatibility
  const isPinned = () => false;
  const pinResource = () => {};
  const unpinResource = () => {};
  const pinnedResources: PinnedResource[] = [];

  return (
    <div className="account-chat">
      <div className="account-chat__messages" ref={containerRef}>
        {conversation.length === 0 ? (
          <div className="account-chat__empty">
            <IdaFullIcon width={32} height={32} />
            <p>Ask questions about {account.name}</p>
            <span>I have access to all meeting transcriptions, notes, and account details.</span>
          </div>
        ) : (
          <div className="account-chat__messages-inner">
            {conversation.map((item) => (
              <ConversationMessage
                key={item.id}
                item={item}
                isPinned={isPinned}
                pinnedResources={pinnedResources}
                pinResource={pinResource}
                unpinResource={unpinResource}
                isStreaming={item.id === streamingMessageId}
              />
            ))}
            <div ref={messagesEndRef} />
          </div>
        )}
      </div>
      <form className="account-chat__input" onSubmit={handleSendMessage}>
        <div className="account-chat__input-wrapper">
          <input
            ref={chatInputRef}
            type="text"
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={`Ask about ${account.name}...`}
            autoComplete="off"
            disabled={isLoading}
          />
          <button
            type="submit"
            disabled={!input.trim() || isLoading}
            className="account-chat__send-btn"
          >
            <SendIcon />
          </button>
        </div>
      </form>
    </div>
  );
}
