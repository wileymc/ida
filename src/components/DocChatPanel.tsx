import { useState, useRef, useEffect, useCallback } from "react";
import { invoke, askDialog } from "../lib/platform";
import { runChatStream } from "../lib/chatStream";
import { toast } from "sonner";
import { toastError } from "../utils/toastUtils";
import { VirtualizedConversation } from "./VirtualizedConversation";
import { AIAssistantIcon, SendIcon, PlusIcon, TranscriptIcon, NotesIcon, TalkTracksIcon, PinIcon, SessionIcon, AccountIcon, CheckIcon } from "./icons";
import { SearchModal } from "./modals/SearchModal";
import type { ConversationItem, DocChatMessage } from "../types";
import "./DocChatPanel.css";

const DEFAULT_SUGGESTIONS = [
  "What docs do I have indexed?",
  "Summarize main topics",
  "What are the key concepts?",
];

// Module-level cache for suggestions (persists across component mounts within app session)
let cachedSuggestions: string[] | null = null;
// Deduplicate concurrent fetches (e.g., React StrictMode mount/unmount/remount in dev)
let suggestionsRequest: Promise<string[]> | null = null;

interface DocChatPanelProps {
  threadId: number | null;
  threadTitle?: string;
  initialContext?: { text: string; source: string } | null;
  onContextCleared?: () => void;
  onThreadCreated?: (threadId: number) => void;
  onThreadDeleted?: () => void;
  onBackToIndex?: () => void;
  onRenameThread?: (threadId: number, newTitle: string) => void;
}

export function DocChatPanel({ threadId, threadTitle, initialContext, onContextCleared, onThreadCreated, onThreadDeleted, onBackToIndex, onRenameThread }: DocChatPanelProps) {
  const [conversation, setConversation] = useState<ConversationItem[]>([]);
  const [input, setInput] = useState("");
  const [contexts, setContexts] = useState<{ text: string; source: string; type?: string }[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>(cachedSuggestions ?? DEFAULT_SUGGESTIONS);
  const [suggestionsLoading, setSuggestionsLoading] = useState(cachedSuggestions === null);
  const [isLoading, setIsLoading] = useState(false);
  const [isSending, setIsSending] = useState(false);
  const [streamingMessageId, setStreamingMessageId] = useState<number | null>(null);
  // Track if suggestions were freshly loaded (for animation) vs from cache
  const [shouldAnimate, setShouldAnimate] = useState(false);
  const [isSearchModalOpen, setIsSearchModalOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const currentThreadIdRef = useRef<number | null>(null);

  // Load messages when threadId changes
  useEffect(() => {
    const loadMessages = async () => {
      if (threadId === null) {
        setConversation([]);
        setStreamingMessageId(null);
        currentThreadIdRef.current = null;
        return;
      }

      if (threadId === currentThreadIdRef.current) {
        return; // Already loaded
      }

      setIsLoading(true);
      try {
        const messages = await invoke<DocChatMessage[]>("get_doc_chat_messages", { threadId });
        const conversationItems: ConversationItem[] = messages.map((msg) => {
          let displayContent = msg.content;

          // For user messages, parse out context and obfuscate it
          if (msg.role === "user") {
            // Check for context format: "Context from X:\n"""\nTEXT\n"""\n\nQuestion: QUERY"
            const contextMatch = msg.content.match(/^Context from ([^:]+):\n"""\n([\s\S]*?)\n"""\n\nQuestion: ([\s\S]*)$/);
            if (contextMatch) {
              const contextLength = contextMatch[2].length;
              const query = contextMatch[3];
              // Display in obfuscated format
              displayContent = `[CONTEXT:${contextLength}]${query}`;
            }
          }

          return {
            type: msg.role as "user" | "assistant",
            id: msg.id,
            content: displayContent,
            timestamp: new Date(msg.timestamp * 1000).toLocaleTimeString("en-US", {
              hour12: false,
              hour: "2-digit",
              minute: "2-digit",
            }),
          };
        });
        setConversation(conversationItems);
        currentThreadIdRef.current = threadId;
      } catch (error) {
        console.error("Failed to load messages:", error);
        toastError("Failed to load conversation");
      } finally {
        setIsLoading(false);
      }
    };

    loadMessages();
  }, [threadId]);

  // Fetch dynamic suggestions based on indexed docs
  const fetchSuggestions = useCallback(async () => {
    // Skip if already cached
    if (cachedSuggestions !== null) {
      return;
    }

    try {
      setSuggestionsLoading(true);
      if (!suggestionsRequest) {
        suggestionsRequest = invoke<string[]>("generate_chat_suggestions")
          .finally(() => {
            suggestionsRequest = null;
          });
      }

      const dynamicSuggestions = await suggestionsRequest;
      if (dynamicSuggestions && dynamicSuggestions.length > 0) {
        cachedSuggestions = dynamicSuggestions;
        setSuggestions(dynamicSuggestions);
      } else {
        cachedSuggestions = DEFAULT_SUGGESTIONS;
        setSuggestions(DEFAULT_SUGGESTIONS);
      }
      setShouldAnimate(true); // Animate freshly loaded suggestions
    } catch (error) {
      console.error("Failed to fetch suggestions:", error);
      cachedSuggestions = DEFAULT_SUGGESTIONS;
      setSuggestions(DEFAULT_SUGGESTIONS);
    } finally {
      setSuggestionsLoading(false);
    }
  }, []);

  // Handle initial context from notes selection
  useEffect(() => {
    if (initialContext) {
      setContexts(prev => [...prev, initialContext]);
      inputRef.current?.focus();
    }
  }, [initialContext]);

  // Clear context when switching threads
  useEffect(() => {
    if (threadId !== null) {
      setContexts([]);
      onContextCleared?.();
    }
  }, [threadId, onContextCleared]);

  const handleClearContext = (index: number) => {
    setContexts(prev => prev.filter((_, i) => i !== index));
  };

  // Focus input and fetch suggestions on mount
  useEffect(() => {
    inputRef.current?.focus();
    fetchSuggestions();
  }, [fetchSuggestions]);

  const handleSendMessage = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || isLoading || isSending) return;
    setIsSending(true);

    let activeThreadId = threadId;
    let isNewThread = false;

    // If no thread exists, create one with a placeholder title
    if (activeThreadId === null) {
      try {
        const title = "New conversation";
        activeThreadId = await invoke<number>("create_doc_chat_thread", { title });
        currentThreadIdRef.current = activeThreadId;
        isNewThread = true;
        onThreadCreated?.(activeThreadId);
      } catch (error) {
        console.error("Failed to create thread:", error);
        toastError("Failed to create conversation thread");
        setIsSending(false);
        return;
      }
    }

    // Build the full message with context if present
    let fullMessage = input;
    if (contexts.length > 0) {
      const contextBlocks = contexts.map(ctx =>
        `Context from ${ctx.source}:\n"""\n${ctx.text}\n"""`
      ).join('\n\n');
      fullMessage = `${contextBlocks}\n\nQuestion: ${input}`;
    }

    // Display message - store context info in a parseable format for the UI
    const totalContextLength = contexts.reduce((sum, ctx) => sum + ctx.text.length, 0);
    const displayMessage = contexts.length > 0
      ? `[CONTEXT:${totalContextLength}]${input}`
      : input;

    const userMessage: ConversationItem = {
      type: "user",
      id: Date.now(),
      content: displayMessage,
      timestamp: new Date().toLocaleTimeString("en-US", {
        hour12: false,
        hour: "2-digit",
        minute: "2-digit",
      }),
    };
    setConversation((prev) => [...prev, userMessage]);
    const currentInput = input;
    setInput("");

    // Keep context reference but don't clear it - user must manually clear
    const sentContexts = contexts;

    // Save user message to database (full message with context)
    try {
      await invoke("add_doc_chat_message", {
        threadId: activeThreadId,
        role: "user",
        content: sentContexts.length > 0 ? fullMessage : currentInput,
      });
    } catch (error) {
      console.error("Failed to save user message:", error);
    }

    // Prepare conversation history for the backend (user and assistant only)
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

    let response: string;
    try {
      response = await runChatStream(
        "doc_chat",
        {
          message: sentContexts.length > 0 ? fullMessage : currentInput,
          history: chatHistory,
          viewContext: null,
        },
        (content) => {
          setConversation((prev) =>
            prev.map((item) =>
              item.id === assistantMessageId ? { ...item, content } : item,
            ),
          );
        },
      );
      try {
        await invoke("add_doc_chat_message", {
          threadId: activeThreadId,
          role: "assistant",
          content: response,
        });
      } catch (error) {
        console.error("Failed to save assistant message:", error);
      }
    } catch (error) {
      console.error("Chat error:", error);
      toastError(`Failed to send message: ${error}`);
      return;
    } finally {
      setStreamingMessageId(null);
      setIsSending(false);
    }

    if (isNewThread && response) {
      try {
        const generatedTitle = await invoke<string>("generate_chat_title", {
          userMessage: currentInput,
          assistantResponse: response,
        });
        if (generatedTitle) {
          if (onRenameThread) {
            onRenameThread(activeThreadId, generatedTitle);
          } else {
            await invoke("update_doc_chat_thread_title", {
              threadId: activeThreadId,
              title: generatedTitle,
            });
          }
        }
      } catch (error) {
        console.error("Failed to generate chat title:", error);
      }
    }
  };

  const handleDeleteThread = async () => {
    if (threadId === null) return;

    const confirmed = await askDialog(
      "Delete this conversation thread?",
      { title: "Delete Thread", kind: "warning" }
    );
    if (confirmed) {
      try {
        await invoke("delete_doc_chat_thread", { threadId });
        setConversation([]);
        currentThreadIdRef.current = null;
        toast.success("Thread deleted");
        onThreadDeleted?.();
      } catch (error) {
        console.error("Failed to delete thread:", error);
        toastError("Failed to delete thread");
      }
    }
  };

  const [isEditingTitle, setIsEditingTitle] = useState(false);
  const [editingTitleText, setEditingTitleText] = useState("");

  const handleSaveTitle = useCallback(() => {
    if (!threadId || !isEditingTitle) return;

    const trimmedTitle = editingTitleText.trim();
    if (trimmedTitle && trimmedTitle !== threadTitle) {
      onRenameThread?.(threadId, trimmedTitle);
    }
    setIsEditingTitle(false);
  }, [threadId, isEditingTitle, editingTitleText, threadTitle, onRenameThread]);

  return (
    <div className="doc-chat-panel">
      <div className="doc-chat-header">
        <div className="doc-chat-header__breadcrumb">
          <button
            className="doc-chat-header__label"
            onClick={onBackToIndex}
          >
            Research
          </button>
          {threadId !== null && threadTitle && (
            <>
              <span className="doc-chat-header__sep">›</span>
              <div className="doc-chat-header__input-wrapper">
                <span className="doc-chat-header__input-sizer">
                  {isEditingTitle ? editingTitleText : threadTitle}
                </span>
                <input
                  type="text"
                  size={1}
                  className="doc-chat-header__pill-input"
                  value={isEditingTitle ? editingTitleText : threadTitle}
                  onChange={(e) => setEditingTitleText(e.target.value)}
                  onFocus={(e) => {
                    setIsEditingTitle(true);
                    setEditingTitleText(threadTitle);
                    e.target.select();
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      handleSaveTitle();
                      e.currentTarget.blur();
                    }
                    if (e.key === "Escape") {
                      setIsEditingTitle(false);
                      e.currentTarget.blur();
                    }
                  }}
                  onBlur={handleSaveTitle}
                />
              </div>
            </>
          )}
        </div>
        {threadId !== null && conversation.length > 0 && (
          <button
            onClick={handleDeleteThread}
            className="doc-chat-clear-btn"
          >
            Delete
          </button>
        )}
      </div>

      <div className="doc-chat-conversation">
        {isLoading ? (
          <div className="doc-chat-empty">
            <div className="doc-chat-empty-icon"><AIAssistantIcon width={36}/></div>
            <p>Loading conversation...</p>
          </div>
        ) : conversation.length === 0 ? (
          <div className="doc-chat-empty">
            <div className="doc-chat-empty-icon"><AIAssistantIcon width={36}/></div>
            <h2>Start a conversation</h2>
            <p>Ask questions about your indexed documentation sources.</p>
            <div className="doc-chat-suggestions">
              {suggestionsLoading ? (
                <>
                  {[1, 2, 3].map((i) => (
                    <div key={i} className="suggestion-skeleton">
                      <div className="skeleton-shimmer" />
                    </div>
                  ))}
                </>
              ) : (
                suggestions.map((suggestion, index) => (
                  <button
                    key={index}
                    className={shouldAnimate ? 'animate' : ''}
                    onClick={() => setInput(suggestion)}
                  >
                    {suggestion}
                  </button>
                ))
              )}
            </div>
          </div>
        ) : (
          <VirtualizedConversation
            conversation={conversation}
            scrollRef={scrollRef}
            streamingMessageId={streamingMessageId}
          />
        )}
      </div>

      <form className="doc-chat-input" onSubmit={handleSendMessage}>
        <div className="doc-chat-input-wrapper">
          <div className="doc-chat-input-top-row">
            <button
              type="button"
              className="doc-chat-add-context-btn"
              onClick={() => setIsSearchModalOpen(true)}
            >
              <PlusIcon width={12} height={12} />
              <span>Add context</span>
            </button>
            {contexts.map((ctx, index) => (
              <div key={index} className="doc-chat-context-chip">
                <span className="context-chip-icon">
                  {ctx.type === "transcript" && <TranscriptIcon width={10} height={10} />}
                  {(ctx.type === "note" || ctx.type === "account_note") && <NotesIcon width={10} height={10} />}
                  {ctx.type === "talk_track" && <TalkTracksIcon width={10} height={10} />}
                  {ctx.type === "pinned_resource" && <PinIcon width={10} height={10} />}
                  {ctx.type === "task" && <CheckIcon width={10} height={10} />}
                  {ctx.type === "session" && <SessionIcon width={10} height={10} />}
                  {ctx.type === "account" && <AccountIcon width={10} height={10} />}
                  {!ctx.type && <NotesIcon width={10} height={10} />}
                </span>
                <span className="context-chip-text">
                  {ctx.text.slice(0, 50)}{ctx.text.length > 50 ? '...' : ''}
                </span>
                <button
                  type="button"
                  className="context-chip-remove"
                  onClick={() => handleClearContext(index)}
                  title="Remove context"
                >
                  ×
                </button>
              </div>
            ))}
          </div>
          <div className="doc-chat-input-row">
            <textarea
              ref={inputRef}
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  if (input.trim()) {
                    handleSendMessage(e);
                  }
                }
              }}
              placeholder={contexts.length > 0 ? "Ask about this selection..." : "Ask a question about your documentation..."}
              autoComplete="off"
              rows={2}
            />
            <button
              type="submit"
              disabled={!input.trim() || isLoading || isSending}
              className="doc-chat-send-btn"
            >
              <SendIcon />
            </button>
          </div>
        </div>
      </form>

      {/* Search Modal for context selection */}
      <SearchModal
        isOpen={isSearchModalOpen}
        onClose={() => setIsSearchModalOpen(false)}
        onSelectSession={() => {}}
        onSelectAccount={() => {}}
        onSelectContext={(newContext) => {
          setContexts(prev => [...prev, newContext]);
          setIsSearchModalOpen(false);
          inputRef.current?.focus();
        }}
      />
    </div>
  );
}
