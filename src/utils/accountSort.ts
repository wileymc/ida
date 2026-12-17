type AccountWithNextMeeting = {
  account: { name: string };
  next_session_at: number | null;
};

export function compareAccountsByNextMeeting(
  a: AccountWithNextMeeting,
  b: AccountWithNextMeeting,
  direction: "asc" | "desc",
): number {
  // The list shows the meeting date even when its RSVP is declined, so the
  // ordering should follow that same visible date.
  if (a.next_session_at !== null && b.next_session_at !== null) {
    const difference = direction === "desc"
      ? b.next_session_at - a.next_session_at
      : a.next_session_at - b.next_session_at;
    if (difference !== 0) return difference;
  } else {
    if (a.next_session_at !== null) return -1;
    if (b.next_session_at !== null) return 1;
  }

  return a.account.name.localeCompare(b.account.name);
}
