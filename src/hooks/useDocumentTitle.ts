import { useCallback, useEffect, useSyncExternalStore } from "react";
import { useQueryClient, type InfiniteData } from "@tanstack/react-query";
import type { NavSection } from "../components/layout/NewLayout";
import type { NullableEntityId, AccountSummary, AccountTask, TalkTrack, DocChatThread, TaskPageResult } from "../types";
import { queryKeys } from "../lib/queryClient";
import { getSessionTitleFromCache } from "./sessionCacheHelpers";

const APP_NAME = "Ida";

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

interface UseDocumentTitleParams {
  navSection: NavSection;
  vaultName: string | null;
  viewingSessionId: NullableEntityId;
  viewingAccountId: NullableEntityId;
  viewingAccountNotesId: NullableEntityId;
  viewingProspectId?: NullableEntityId;
  viewingProspectNotesId?: NullableEntityId;
  accountViewSlug?: string | null;
  viewingTaskId: NullableEntityId;
  activeTalkTrackId: string | number | null;
  activeChatThreadId: number | null;
  settingsSection: string | null;
  accounts: AccountSummary[];
  talkTracks: TalkTrack[];
  chatThreads: DocChatThread[];
  isAuthenticated: boolean;
}

function findAccountName(
  accounts: AccountSummary[],
  accountId: NullableEntityId,
): string | null {
  if (accountId === null) return null;
  const match = accounts.find(
    (a) => String(a.account.id) === String(accountId),
  );
  return match?.account.name ?? null;
}

function findTalkTrackTitle(
  talkTracks: TalkTrack[],
  talkTrackId: string | number | null,
): string | null {
  if (talkTrackId === null) return null;
  const match = talkTracks.find(
    (t) => String(t.id) === String(talkTrackId),
  );
  return match?.title ?? null;
}

function findChatThreadTitle(
  chatThreads: DocChatThread[],
  threadId: number | null,
): string | null {
  if (threadId === null) return null;
  const match = chatThreads.find((t) => t.id === threadId);
  return match?.title ?? null;
}

function useCachedTaskTitle(taskId: NullableEntityId): string | null {
  const queryClient = useQueryClient();
  const subscribe = useCallback((onChange: () => void) => {
    if (taskId === null) return () => {};
    return queryClient.getQueryCache().subscribe(({ query }) => {
      if (query.queryKey[0] === "accounts" && query.queryKey[1] === "tasks") {
        onChange();
      }
    });
  }, [queryClient, taskId]);
  const getSnapshot = useCallback(() => {
    if (taskId === null) return null;
    // Prefer the latest cache, including optimistic title edits in paged lists.
    const queries = queryClient.getQueryCache().findAll({
      queryKey: [...queryKeys.accounts.all, "tasks"],
    }).sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt);
    for (const query of queries) {
      const data = query.state.data as AccountTask[] | InfiniteData<TaskPageResult> | undefined;
      const tasks = Array.isArray(data) ? data : data?.pages.flatMap((page) => page.tasks);
      const task = tasks?.find((item) => String(item.id) === String(taskId));
      if (task) return task.title.trim() || null;
    }
    return null;
  }, [queryClient, taskId]);
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function buildPageTitle(params: UseDocumentTitleParams, taskTitle: string | null): {
  parts: string[];
  tabLabel?: string;
} {
  switch (params.navSection) {
    case "sessions": {
      const sessionTitle = getSessionTitleFromCache(params.viewingSessionId);
      return { parts: [sessionTitle || "Meetings"] };
    }
    case "prospects": {
      const notesId = params.viewingProspectNotesId ?? null;
      const prospectId = notesId ?? params.viewingProspectId ?? null;
      const name = findAccountName(params.accounts, prospectId);
      if (notesId !== null) {
        return {
          parts: ["Prospects"],
          tabLabel: name ? `${name} · Notes` : "Prospect Notes",
        };
      }
      return {
        parts: ["Prospects"],
        tabLabel: prospectId !== null ? name || "Prospect" : undefined,
      };
    }
    case "accounts": {
      if (params.viewingAccountNotesId) {
        const name = findAccountName(params.accounts, params.viewingAccountNotesId);
        return { parts: name ? [name, "Notes"] : ["Account Notes"] };
      }
      if (params.viewingAccountId) {
        const name = findAccountName(params.accounts, params.viewingAccountId);
        return { parts: [name || "Account"] };
      }
      const viewName = params.accountViewSlug
        ?.split("-")
        .filter(Boolean)
        .map(capitalize)
        .join(" ");
      return { parts: ["Accounts"], tabLabel: viewName || undefined };
    }
    case "tasks":
      return {
        parts: ["Tasks"],
        tabLabel: params.viewingTaskId !== null
          ? taskTitle || "Task"
          : undefined,
      };
    case "chat": {
      const threadTitle = findChatThreadTitle(params.chatThreads, params.activeChatThreadId);
      return { parts: [threadTitle || "Chat"], tabLabel: threadTitle || "Research" };
    }
    case "talk-tracks": {
      const trackTitle = findTalkTrackTitle(params.talkTracks, params.activeTalkTrackId);
      return { parts: [trackTitle || "Talk Tracks"] };
    }
    case "settings": {
      const sub = params.settingsSection;
      return { parts: sub ? ["Settings", capitalize(sub.replace(/-/g, " "))] : ["Settings"] };
    }
    case "placeholder":
      return { parts: ["Placeholder"], tabLabel: "Snake" };
    default:
      return { parts: [capitalize(params.navSection)] };
  }
}

export function useDocumentTitle(params: UseDocumentTitleParams): string {
  const taskTitle = useCachedTaskTitle(params.navSection === "tasks" ? params.viewingTaskId : null);
  const { parts, tabLabel } = buildPageTitle(params, taskTitle);
  const segments = params.vaultName ? [params.vaultName, ...parts] : parts;
  const body = segments.join(" → ");
  const title = params.isAuthenticated && body ? `${body} — ${APP_NAME}` : APP_NAME;

  useEffect(() => {
    document.title = title;
  }, [title]);

  return tabLabel ?? parts.join(" · ");
}
