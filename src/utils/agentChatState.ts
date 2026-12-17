export interface AgentContextItem {
  text: string;
  source: string;
  type?: string;
  origin?: "view" | "search" | "email";
  accountId?: string;
}

export interface AgentToolTimelineEntry {
  id: number;
  phase: "start" | "done" | "error";
  rawToolName: string;
  toolName: string;
  toolKind: "internal" | "mcp";
  message: string;
}

export function replaceViewContext(
  contexts: AgentContextItem[],
  nextViewContext: Omit<AgentContextItem, "origin"> | null,
): AgentContextItem[] {
  const withoutOldView = contexts.filter((context) => context.origin !== "view");
  if (!nextViewContext) return withoutOldView;
  return [...withoutOldView, { ...nextViewContext, origin: "view" }];
}

export function buildAgentChatRequest(
  question: string,
  contexts: AgentContextItem[],
  docsOnly: boolean,
): { message: string; viewContext: string | null; accountId: string | null; contextLength: number } {
  const trimmedQuestion = question.trim();
  const currentView = contexts.find((context) => context.origin === "view");
  // Agent mode sends the current view through the dedicated view-context
  // channel so the backend can enrich it with session data exactly once.
  const embeddedContexts = docsOnly
    ? contexts
    : contexts.filter((context) => context.origin !== "view");
  const contextBlocks = embeddedContexts
    .map(
      (context) =>
        `Context from ${context.source}${!docsOnly && context.accountId ? ` (Account ID: ${context.accountId})` : ""}:\n"""\n${context.text}\n"""`,
    )
    .join("\n\n");

  return {
    message: contextBlocks
      ? `${contextBlocks}\n\nQuestion: ${trimmedQuestion}`
      : trimmedQuestion,
    accountId: docsOnly ? null : currentView?.accountId ?? contexts.find((context) => context.accountId)?.accountId ?? null,
    viewContext: docsOnly ? null : currentView?.text ?? null,
    contextLength: contexts.reduce(
      (total, context) => total + context.text.length,
      0,
    ),
  };
}

export function mergeToolTimeline(
  current: AgentToolTimelineEntry[],
  incoming: AgentToolTimelineEntry,
  maxItems: number,
): AgentToolTimelineEntry[] {
  const trim = (items: AgentToolTimelineEntry[]) =>
    items.length <= maxItems ? items : items.slice(items.length - maxItems);

  if (incoming.phase === "start") {
    const lastIndex = current.length - 1;
    const last = current[lastIndex];
    if (
      last &&
      last.rawToolName === incoming.rawToolName &&
      last.toolKind === incoming.toolKind
    ) {
      if (last.phase === "start" && last.message === incoming.message) {
        return current;
      }
      return current.map((item, index) =>
        index === lastIndex ? incoming : item,
      );
    }
    return trim([...current, incoming]);
  }

  const openIndexFromEnd = [...current].reverse().findIndex(
    (item) =>
      item.rawToolName === incoming.rawToolName &&
      item.toolKind === incoming.toolKind &&
      item.phase === "start",
  );
  if (openIndexFromEnd !== -1) {
    const resolvedIndex = current.length - 1 - openIndexFromEnd;
    return current.map((item, index) =>
      index === resolvedIndex
        ? { ...item, phase: incoming.phase, message: incoming.message }
        : item,
    );
  }

  const last = current[current.length - 1];
  if (
    last &&
    last.rawToolName === incoming.rawToolName &&
    last.toolKind === incoming.toolKind &&
    last.phase === incoming.phase
  ) {
    return current;
  }
  return trim([...current, incoming]);
}
