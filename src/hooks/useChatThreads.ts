import { useState, useCallback } from "react";
import { invoke } from "../lib/platform";
import type { DocChatThread } from "../types";

export interface ChatContext {
  text: string;
  source: string;
}

export function useChatThreads() {
  const [chatThreads, setChatThreads] = useState<DocChatThread[]>([]);
  const [activeChatThreadId, setActiveChatThreadId] = useState<number | null>(null);
  const [chatContext, setChatContext] = useState<ChatContext | null>(null);

  const loadChatThreads = useCallback(async () => {
    try {
      const threads = await invoke<DocChatThread[]>("get_doc_chat_threads");
      setChatThreads(threads);
    } catch (error) {
      console.error("Failed to load chat threads:", error);
    }
  }, []);

  const clearChat = useCallback(() => {
    setChatThreads([]);
    setActiveChatThreadId(null);
    setChatContext(null);
  }, []);

  return {
    chatThreads,
    setChatThreads,
    activeChatThreadId,
    setActiveChatThreadId,
    chatContext,
    setChatContext,
    loadChatThreads,
    clearChat,
  };
}
