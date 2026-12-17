import type { Session } from "../types";

export const UNTITLED_SESSION_LABEL = "Untitled meeting";

function nonEmpty(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

export function resolveSessionTitle(
  session: Pick<Session, "title" | "calendar_event_summary">,
): string {
  return (
    nonEmpty(session.title)
    || nonEmpty(session.calendar_event_summary)
    || UNTITLED_SESSION_LABEL
  );
}

export function resolveSessionTitleFromFields(
  title: string | null | undefined,
  calendarEventSummary?: string | null,
): string {
  return nonEmpty(title) || nonEmpty(calendarEventSummary) || UNTITLED_SESSION_LABEL;
}
