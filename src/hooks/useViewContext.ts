import { useMemo } from "react";
import type { NavSection } from "../components/layout/NewLayout";
import {
  useAccountsListQuery,
  useAccountQuery,
  useAccountSessionsQuery,
  useAccountSessionNotesQuery,
} from "./queries";
import type { AccountSummary, NullableEntityId, Session } from "../types";
import { resolveSessionTitle, resolveSessionTitleFromFields } from "../utils/sessionTitles";

export interface ViewContextInput {
  navSection: NavSection;
  viewingAccountId: NullableEntityId;
  viewingSessionId: NullableEntityId;
  viewingAccountNotesId: NullableEntityId;
  activeTalkTrackId: number | string | null;
  activeTalkTrackTitle: string | null;
  // Session state from App
  currentSessionId: NullableEntityId;
  currentSessionTitle: string | null;
  currentSessionAccountName: string | null;
  currentSessionCalendarEventSummary: string | null;
  currentUserName: string | null;
  currentUserEmail: string | null;
  // Counts
  sessionCount: number;
  accountCount: number;
  // Talk tracks
  talkTrackCount: number;
}

/**
 * Builds a context string describing what the user is currently viewing.
 * This context is injected into the agent chat panel so the AI understands
 * the user's current view and can answer questions about their data.
 */
export function useViewContext(input: ViewContextInput): string {
  const {
    navSection,
    viewingAccountId,
    viewingSessionId,
    viewingAccountNotesId,
    activeTalkTrackId,
    activeTalkTrackTitle,
    currentSessionId,
    currentSessionTitle,
    currentSessionAccountName,
    currentSessionCalendarEventSummary,
    currentUserName,
    currentUserEmail,
    sessionCount,
    accountCount,
    talkTrackCount,
  } = input;

  // Fetch accounts list when on accounts index
  const isOnAccountsList = navSection === "accounts" && !viewingAccountId && !viewingAccountNotesId;
  const { data: accountsList } = useAccountsListQuery();

  // Fetch account detail when viewing a specific account
  const accountDetailId = navSection === "accounts" ? (viewingAccountId ?? viewingAccountNotesId) : null;
  const { data: accountDetail } = useAccountQuery(accountDetailId);
  const { data: accountSessions } = useAccountSessionsQuery(accountDetailId);
  const { data: accountSessionNotes } = useAccountSessionNotesQuery(accountDetailId);

  return useMemo(() => {
    const parts: string[] = [];

    switch (navSection) {
      case "accounts": {
        if (viewingAccountNotesId && accountDetail) {
          // Account notes view
          parts.push(`The user is viewing notes for account "${accountDetail.name}" (Account ID: ${accountDetail.id}).`);
          appendAccountInfo(parts, accountDetail);
          if (accountSessionNotes && accountSessionNotes.length > 0) {
            parts.push(`\nThis account has ${accountSessionNotes.length} session note(s).`);
            appendSessionNotesSummary(parts, accountSessionNotes);
          }
        } else if (viewingAccountId && accountDetail) {
          // Account detail/overview
          parts.push(`The user is viewing the detail page for account "${accountDetail.name}" (Account ID: ${accountDetail.id}).`);
          appendAccountInfo(parts, accountDetail);
          if (accountSessions && accountSessions.length > 0) {
            appendAccountSessionsSummary(parts, accountSessions);
          }
          if (accountSessionNotes && accountSessionNotes.length > 0) {
            parts.push(`\nSession notes: ${accountSessionNotes.length} note(s) across sessions.`);
            appendSessionNotesSummary(parts, accountSessionNotes);
          }
        } else if (accountDetailId != null) {
          parts.push(`The user is viewing account (ID: ${accountDetailId}).`);
        } else if (isOnAccountsList && accountsList) {
          // Accounts index
          parts.push(`The user is on the accounts index page.`);
          parts.push(`Total accounts: ${accountsList.length}`);
          if (accountsList.length > 0) {
            appendAccountsListSummary(parts, accountsList);
          }
        } else {
          parts.push(`The user is on the accounts page.`);
          parts.push(`Total accounts: ${accountCount}`);
        }
        break;
      }

      case "sessions": {
        if (viewingSessionId) {
          const sessionId = viewingSessionId;
          parts.push(`The user is viewing a session (ID: ${sessionId}).`);
          if (currentSessionTitle) {
            parts.push(`Session title: ${currentSessionTitle}`);
          }
          if (currentSessionCalendarEventSummary) {
            parts.push(`Calendar event: ${currentSessionCalendarEventSummary}`);
          }
          if (currentSessionAccountName) {
            parts.push(`Associated account: ${currentSessionAccountName}`);
          }
        } else {
          parts.push(`The user is on the sessions index page.`);
          parts.push(`Total sessions: ${sessionCount}`);
        }
        break;
      }

      case "sources": {
        parts.push(`The user is on the documentation sources page, where they manage indexed documentation and knowledge bases.`);
        break;
      }

      case "tasks": {
        parts.push(`The user is viewing the all-accounts tasks panel, which manages first-class account tasks with due dates.`);
        break;
      }

      case "talk-tracks": {
        if (activeTalkTrackId) {
          parts.push(`The user is currently viewing and editing talk track "${activeTalkTrackTitle || 'Untitled'}" (ID: ${activeTalkTrackId}). When the user asks to update, modify, or add to a talk track, they are referring to THIS talk track — use update_talk_track with this ID directly. Do NOT create a new talk track.`);
        } else {
          parts.push(`The user is on the talk tracks index page.`);
          parts.push(`Total talk tracks: ${talkTrackCount}`);
        }
        break;
      }

      case "analytics": {
        parts.push(`The user is viewing their personal analytics dashboard.`);
        break;
      }

      case "settings": {
        parts.push(`The user is in the settings view.`);
        break;
      }

      case "admin": {
        parts.push(`The user is in the admin dashboard.`);
        break;
      }

      default: {
        parts.push(`The user is on the "${navSection}" page.`);
      }
    }

    if (currentUserName || currentUserEmail) {
      const identity = currentUserName
        ? `${currentUserName}${currentUserEmail ? ` (${currentUserEmail})` : ""}`
        : currentUserEmail;
      parts.push(`Current user: ${identity}`);
    }
    return parts.join("\n");
  }, [
    navSection,
    viewingAccountId,
    viewingAccountNotesId,
    viewingSessionId,
    activeTalkTrackId,
    activeTalkTrackTitle,
    currentSessionId,
    currentSessionTitle,
    currentSessionAccountName,
    currentSessionCalendarEventSummary,
    currentUserName,
    currentUserEmail,
    sessionCount,
    accountCount,
    talkTrackCount,
    isOnAccountsList,
    accountDetailId,
    accountsList,
    accountDetail,
    accountSessions,
    accountSessionNotes,
  ]);
}

// --- Helper functions ---

function appendAccountInfo(
  parts: string[],
  account: { name: string; domain: string | null; industry: string | null; stage: string | null; estimated_deal_size: number | null; assignees: string[] }
) {
  if (account.domain) parts.push(`Domain: ${account.domain}`);
  if (account.industry) parts.push(`Industry: ${account.industry}`);
  if (account.stage) parts.push(`Stage: ${account.stage}`);
  if (account.estimated_deal_size !== null && account.estimated_deal_size !== undefined) {
    parts.push(`Estimated deal size: $${account.estimated_deal_size.toLocaleString()}`);
  }
  if (account.assignees && account.assignees.length > 0) {
    parts.push(`Assignees: ${account.assignees.join(", ")}`);
  }
}

function appendAccountSessionsSummary(parts: string[], sessions: Session[]) {
  const totalDuration = sessions.reduce((sum, s) => sum + (s.total_duration || 0), 0);
  const hours = Math.floor(totalDuration / 3600);
  const mins = Math.floor((totalDuration % 3600) / 60);
  parts.push(`\nMeetings: ${sessions.length} session(s) (${hours}h ${mins}m total)`);

  const recentSessions = sessions.slice(0, 5);
  if (recentSessions.length > 0) {
    parts.push("Recent meetings:");
    recentSessions.forEach((session) => {
      const date = new Date(session.created_at * 1000).toLocaleDateString();
      const title = resolveSessionTitle(session);
      const duration = session.total_duration
        ? `${Math.floor(session.total_duration / 60)}m`
        : "";
      parts.push(`- ${date}: ${title}${duration ? ` (${duration})` : ""} (Session ID: ${session.id})`);
    });
  }
}

function appendSessionNotesSummary(
  parts: string[],
  notes: { session_title: string | null; calendar_event_summary: string | null; session_id: string | number; note_content: string }[]
) {
  const recentNotes = notes.slice(0, 5);
  if (recentNotes.length > 0) {
    parts.push("Recent session notes:");
    recentNotes.forEach((note) => {
      const title = resolveSessionTitleFromFields(note.session_title, note.calendar_event_summary);
      let preview = "";
      try {
        const parsed = JSON.parse(note.note_content);
        if (parsed.root?.children) {
          const extractText = (node: any): string => {
            if (node.text) return node.text;
            if (node.children) return node.children.map(extractText).join(" ");
            return "";
          };
          preview = extractText(parsed.root).slice(0, 150);
        }
      } catch {
        preview = note.note_content?.slice(0, 150) || "";
      }
      if (preview) {
        parts.push(`- ${title}: ${preview}...`);
      }
    });
  }
}

function appendAccountsListSummary(parts: string[], accounts: AccountSummary[]) {
  // Stage breakdown
  const stageGroups: Record<string, number> = {};
  accounts.forEach((a) => {
    const stage = a.account?.stage || "No Stage";
    stageGroups[stage] = (stageGroups[stage] || 0) + 1;
  });
  const stageEntries = Object.entries(stageGroups).sort((a, b) => b[1] - a[1]);
  if (stageEntries.length > 0) {
    parts.push("\nAccounts by stage:");
    stageEntries.forEach(([stage, count]) => {
      parts.push(`- ${stage}: ${count}`);
    });
  }

  // Total deal value
  const totalDealValue = accounts.reduce(
    (sum, a) => sum + (a.account?.estimated_deal_size ?? 0),
    0
  );
  if (totalDealValue > 0) {
    parts.push(`\nTotal estimated pipeline: $${totalDealValue.toLocaleString()}`);
  }

  // Recent accounts (top 5 by last session)
  const sortedByActivity = [...accounts]
    .filter((a) => a.last_session_at)
    .sort((a, b) => (b.last_session_at || 0) - (a.last_session_at || 0));

  if (sortedByActivity.length > 0) {
    parts.push("\nMost recently active accounts:");
    sortedByActivity.slice(0, 5).forEach((a) => {
      const lastDate = a.last_session_at
        ? new Date(a.last_session_at * 1000).toLocaleDateString()
        : "never";
      parts.push(
        `- ${a.account?.name || "Unknown"} (${a.account?.stage || "no stage"}, ${a.session_count} sessions, last: ${lastDate})`
      );
    });
  }
}
