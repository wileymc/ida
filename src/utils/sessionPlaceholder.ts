const PLACEHOLDER_SESSION_MARKER = "ida-session-placeholder-v1";

export const PLACEHOLDER_SESSION_TITLE =
  "Start Here: A Meeting Captures One Conversation";

export const PLACEHOLDER_SESSION_DISMISSED_STORAGE_KEY =
  "ida-session-placeholder-dismissed";

export const PLACEHOLDER_SESSION_DESCRIPTION =
  "A meeting is your workspace for one conversation: transcript, notes, recommendations, and follow-ups all in one place.";

const makeTextNode = (text: string) => ({
  type: "text",
  text,
  format: 0,
  detail: 0,
  mode: "normal",
  style: "",
  version: 1,
});

const makeParagraph = (text: string) => ({
  type: "paragraph",
  children: [makeTextNode(text)],
  direction: "ltr",
  format: "",
  indent: 0,
  version: 1,
});
const makeHeading = (text: string) => ({
  type: "heading",
  tag: "h2",
  children: [makeTextNode(text)],
  direction: "ltr",
  format: "",
  indent: 0,
  version: 1,
});

export function buildPlaceholderSessionMetadata(startTimeIso: string): string {
  return JSON.stringify({
    startTime: startTimeIso,
    autoCreated: true,
    placeholderSession: true,
    placeholderMarker: PLACEHOLDER_SESSION_MARKER,
    placeholderDescription: PLACEHOLDER_SESSION_DESCRIPTION,
  });
}

export function buildPlaceholderSessionNoteContent(): string {
  const root = {
    root: {
      type: "root",
      children: [
        makeHeading("Welcome to Ida!"),
        makeParagraph(
          "You may notice some meetings have been created for you based on external events in your calendar. Meetings are a container for a single conversation, where you can take notes, record and view the transcript, and get live AI-generated recommendations based on your context and conversation.",
        ),
        makeParagraph(
          "Start recording to capture transcript, then use this note area for your scratch pad for your meeting notes.  Once you've recorded a meeting, you can enhance your notes based on the transcript, and use the agent chat panel (click the bottom right button) to ask questions.",
        ),
        makeParagraph(
          "Invite your team members to your workspace so they can collaborate with you in the same meeting and see the same notes and recommendations in real time."
        )
      ],
      direction: "ltr",
      format: "",
      indent: 0,
      version: 1,
    },
  };

  return JSON.stringify(root);
}

export function isPlaceholderSessionMetadata(metadata: string | null): boolean {
  if (!metadata) return false;
  try {
    const parsed = JSON.parse(metadata) as Record<string, unknown>;
    return (
      parsed.placeholderSession === true ||
      parsed.placeholderMarker === PLACEHOLDER_SESSION_MARKER
    );
  } catch {
    return false;
  }
}

export function hasDismissedPlaceholderSession(): boolean {
  return (
    localStorage.getItem(PLACEHOLDER_SESSION_DISMISSED_STORAGE_KEY) === "true"
  );
}

export function markPlaceholderSessionDismissed(): void {
  localStorage.setItem(PLACEHOLDER_SESSION_DISMISSED_STORAGE_KEY, "true");
}
