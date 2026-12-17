import { v7 as uuidv7 } from "uuid";
import { invoke, listen } from "./platform";

/** Stream progress for one turn. The command result is the complete response. */
export async function runChatStream(
  command: "doc_chat" | "agent_chat",
  args: Record<string, unknown>,
  onContent: (content: string) => void,
  onToolStatus?: (status: unknown) => void,
): Promise<string> {
  const streamId = uuidv7();
  const unlisten: Array<() => void> = [];
  let content = "";
  let active = true;

  try {
    unlisten.push(await listen<string>(`chat-stream-chunk:${streamId}`, ({ payload }) => {
      if (!active) return;
      content += payload;
      onContent(content);
    }));
    if (onToolStatus) {
      unlisten.push(await listen(`agent-tool-status:${streamId}`, ({ payload }) => {
        if (active) onToolStatus(payload);
      }));
    }

    const response = await invoke<string>(command, { ...args, streamId });
    if (response !== content) onContent(response);
    return response;
  } finally {
    active = false;
    for (const dispose of unlisten) dispose();
  }
}
