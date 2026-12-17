export type ActivityTime = {
  label: string;
  value: string;
  isFuture: boolean;
};

export function formatActivityTime(timestamp: number | null): ActivityTime {
  if (!timestamp) return { label: "", value: "No meetings", isFuture: false };

  const date = new Date(timestamp * 1000);
  const now = new Date();

  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const meetingDate = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const diffDays = Math.round((today.getTime() - meetingDate.getTime()) / (1000 * 60 * 60 * 24));

  if (diffDays === 0) return { label: "Last", value: "Today", isFuture: false };
  if (diffDays === 1) return { label: "Last", value: "Yesterday", isFuture: false };
  if (diffDays > 1 && diffDays < 7) return { label: "Last", value: `${diffDays}d ago`, isFuture: false };
  if (diffDays >= 7 && diffDays < 14) return { label: "Last", value: "1w ago", isFuture: false };
  if (diffDays >= 14 && diffDays < 30) return { label: "Last", value: `${Math.floor(diffDays / 7)}w ago`, isFuture: false };
  if (diffDays >= 30 && diffDays < 60) return { label: "Last", value: "1mo ago", isFuture: false };
  if (diffDays >= 60) return { label: "Last", value: `${Math.floor(diffDays / 30)}mo ago`, isFuture: false };

  if (diffDays === -1) return { label: "Next", value: "Tomorrow", isFuture: true };
  if (diffDays < -1 && diffDays > -7) return { label: "Next", value: `in ${Math.abs(diffDays)}d`, isFuture: true };
  if (diffDays <= -7 && diffDays > -14) return { label: "Next", value: "in 1w", isFuture: true };
  if (diffDays <= -14) return { label: "Next", value: `in ${Math.floor(Math.abs(diffDays) / 7)}w`, isFuture: true };

  return { label: "", value: "No meetings", isFuture: false };
}

export function formatRelativeActivityTime(timestamp: number | null): string {
  const activity = formatActivityTime(timestamp);
  if (activity.label && activity.value !== "No meetings") {
    return `${activity.label} ${activity.value}`;
  }
  return activity.value;
}

export function formatLastTouch(timestamp: number | null): string {
  if (!timestamp) return "-";
  return formatRelativeActivityTime(timestamp);
}
