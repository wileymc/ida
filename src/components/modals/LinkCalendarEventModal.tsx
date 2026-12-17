import { CloseIcon } from "../icons";
import type { CalendarEvent } from "../../types";
import "./LinkCalendarEventModal.css";

type LinkCalendarEventModalProps = {
  isOpen: boolean;
  title?: string;
  isLoading: boolean;
  isSubmitting?: boolean;
  events: CalendarEvent[];
  onClose: () => void;
  onSelectEvent: (event: CalendarEvent) => void;
};

export function LinkCalendarEventModal({
  isOpen,
  title = "Link Calendar Event",
  isLoading,
  isSubmitting = false,
  events,
  onClose,
  onSelectEvent,
}: LinkCalendarEventModalProps) {
  if (!isOpen) return null;

  return (
    <div className="link-calendar-modal-overlay" onClick={onClose}>
      <div className="link-calendar-modal" onClick={(e) => e.stopPropagation()}>
        <div className="link-calendar-modal__header">
          <h4>{title}</h4>
          <button
            className="link-calendar-modal__close"
            onClick={onClose}
            disabled={isSubmitting}
            aria-label="Close link calendar dialog"
          >
            <CloseIcon width={14} height={14} />
          </button>
        </div>
        <div className="link-calendar-modal__content">
          {isLoading ? (
            <div className="link-calendar-modal__status">Loading events...</div>
          ) : events.length === 0 ? (
            <div className="link-calendar-modal__status">No upcoming events found</div>
          ) : (
            <div className="link-calendar-modal__list">
              {events.map((event) => (
                <button
                  key={event.id}
                  className="link-calendar-modal__item"
                  onClick={() => onSelectEvent(event)}
                  disabled={isSubmitting}
                >
                  <div className="link-calendar-modal__item-summary">
                    {event.summary || "Untitled event"}
                  </div>
                  <div className="link-calendar-modal__item-time">
                    {new Date(event.start).toLocaleString()}
                  </div>
                </button>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
