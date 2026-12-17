import { useEffect, useState, useRef } from "react";
import { CloseIcon } from "./icons";
import "./MeetingNotification.css";

const TIMEOUT_DURATION = 15000; // 15 seconds

interface MeetingNotificationProps {
  id: string;
  title: string;
  startTime: string;
  meetLink?: string;
  onDismiss: (id: string) => void;
}

export function MeetingNotification({
  id,
  title,
  startTime,
  meetLink,
  onDismiss,
}: MeetingNotificationProps) {
  const [isVisible, setIsVisible] = useState(false);
  const [isPaused, setIsPaused] = useState(false);
  const [progress, setProgress] = useState(100);
  const startTimeRef = useRef(Date.now());
  const remainingTimeRef = useRef(TIMEOUT_DURATION);

  useEffect(() => {
    // Trigger animation after mount
    setTimeout(() => setIsVisible(true), 10);
  }, []);

  useEffect(() => {
    if (isPaused) return;

    const startTime = Date.now();
    const initialRemaining = remainingTimeRef.current;

    const interval = setInterval(() => {
      const elapsed = Date.now() - startTime;
      const remaining = initialRemaining - elapsed;
      const newProgress = (remaining / TIMEOUT_DURATION) * 100;

      if (remaining <= 0) {
        clearInterval(interval);
        handleDismiss();
      } else {
        setProgress(newProgress);
        remainingTimeRef.current = remaining;
      }
    }, 50);

    return () => clearInterval(interval);
  }, [isPaused]);

  const handleDismiss = () => {
    setIsVisible(false);
    setTimeout(() => onDismiss(id), 300); // Wait for animation
  };

  const handleJoinMeeting = () => {
    handleDismiss();
  };

  const handleMouseEnter = () => {
    setIsPaused(true);
  };

  const handleMouseLeave = () => {
    startTimeRef.current = Date.now();
    setIsPaused(false);
  };

  const formatTime = (dateTimeStr: string) => {
    try {
      const date = new Date(dateTimeStr);
      return date.toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      });
    } catch {
      return dateTimeStr;
    }
  };

  return (
    <div
      className={`meeting-notification ${isVisible ? "visible" : ""}`}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
    >
      <div className="meeting-notification-progress">
        <div
          className="meeting-notification-progress-bar"
          style={{ width: `${progress}%` }}
        />
      </div>

      <div className="meeting-notification-body">
        <div className="meeting-notification-icon">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none">
            <rect
              x="3"
              y="4"
              width="18"
              height="18"
              rx="2"
              stroke="currentColor"
              strokeWidth="2"
            />
            <line
              x1="16"
              y1="2"
              x2="16"
              y2="6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
            <line
              x1="8"
              y1="2"
              x2="8"
              y2="6"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
            <line
              x1="3"
              y1="10"
              x2="21"
              y2="10"
              stroke="currentColor"
              strokeWidth="2"
            />
          </svg>
        </div>

        <div className="meeting-notification-content">
          <div className="meeting-notification-event-title">{title}</div>
          <div className="meeting-notification-time">{formatTime(startTime)}</div>
        </div>

        <div className="meeting-notification-actions">
          {meetLink ? (
            <a
              href={meetLink}
              target="_blank"
              rel="noopener noreferrer"
              onClick={handleJoinMeeting}
              className="meeting-notification-join-btn"
            >
              Join
            </a>
          ) : null}
          <button
            onClick={handleDismiss}
            className="meeting-notification-close"
            aria-label="Dismiss"
          >
            <CloseIcon width={12} height={12} />
          </button>
        </div>
      </div>
    </div>
  );
}
