type EventTypeCount = { event_type: string; count: number };

export function parseAdminAnalyticsStats(value: unknown) {
  if (!value || typeof value !== "object" ||
      !("total_events" in value) || typeof value.total_events !== "number" ||
      !("events_today" in value) || typeof value.events_today !== "number") {
    throw new Error("Invalid admin analytics totals");
  }

  const rows = "event_breakdown" in value ? value.event_breakdown : null;
  const validRows = Array.isArray(rows) && rows.every(
    row => typeof row?.event_type === "string" && typeof row.count === "number",
  );
  return {
    total_events: value.total_events,
    events_today: value.events_today,
    event_breakdown: validRows ? rows as EventTypeCount[] : null,
  };
}
