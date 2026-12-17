export const CALENDAR_SHOW_WEEKENDS_STORAGE_KEY = "sessions-calendar-show-weekends";
export const CALENDAR_VIEW_PREFERENCES_CHANGED_EVENT =
  "calendar-view-preferences-changed";

export function readShowCalendarWeekends(): boolean {
  if (typeof window === "undefined") return true;
  return window.localStorage.getItem(CALENDAR_SHOW_WEEKENDS_STORAGE_KEY) !== "false";
}

export function writeShowCalendarWeekends(showWeekends: boolean): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(
    CALENDAR_SHOW_WEEKENDS_STORAGE_KEY,
    showWeekends ? "true" : "false",
  );
  window.dispatchEvent(
    new CustomEvent<boolean>(CALENDAR_VIEW_PREFERENCES_CHANGED_EVENT, {
      detail: showWeekends,
    }),
  );
}
