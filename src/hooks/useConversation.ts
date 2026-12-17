import { useState } from "react";
import { ConversationItem, PinnedResource } from "../types";

export function useConversation() {
  const [transcription, setTranscription] = useState("");
  const [conversation, setConversation] = useState<ConversationItem[]>([]);
  const [input, setInput] = useState("");
  const [pinnedResources, setPinnedResources] = useState<PinnedResource[]>([]);

  const pinResource = (resource: Omit<PinnedResource, "id">) => {
    const newResource: PinnedResource = {
      ...resource,
      id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
    };
    setPinnedResources((prev) => [...prev, newResource]);
    return newResource;
  };

  const unpinResource = (id: string) => {
    setPinnedResources((prev) => prev.filter((r) => r.id !== id));
  };

  const isPinned = (
    conversationId: number,
    type: "recommendation" | "source",
    sourceUrl?: string
  ) => {
    return pinnedResources.some(
      (r) =>
        r.conversationId === conversationId &&
        r.type === type &&
        (!sourceUrl || r.url === sourceUrl)
    );
  };

  return {
    transcription,
    setTranscription,
    conversation,
    setConversation,
    input,
    setInput,
    pinnedResources,
    setPinnedResources,
    pinResource,
    unpinResource,
    isPinned,
  };
}
