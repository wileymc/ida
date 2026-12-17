import { useRef, useEffect } from "react";
import { CloseIcon } from "../icons";
import { LogEntry } from "../../types";

interface LogsPanelProps {
  logs: LogEntry[];
  onClearLogs: () => void;
  onInjectTranscription: () => void;
  onTestNotification: () => void;
  onTestIndicator?: () => void;
  onClose: () => void;
}

export function LogsPanel({
  logs,
  onClearLogs,
  onInjectTranscription,
  onTestNotification,
  onTestIndicator,
  onClose,
}: LogsPanelProps) {
  const logsEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    logsEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [logs]);

  return (
    <section className="logs-panel">
      <div className="logs-header">
        <div className="logs-title-group">
          <h3>System Logs</h3>
        </div>
        <div className="logs-actions">
          <button onClick={onTestNotification} className="clear-logs-btn">
            Test Notification
          </button>
          {onTestIndicator && (
            <button onClick={onTestIndicator} className="clear-logs-btn">
              Test Indicator
            </button>
          )}
          <button onClick={onInjectTranscription} className="clear-logs-btn">
            Inject
          </button>
          <button onClick={onClearLogs} className="clear-logs-btn">
            Clear
          </button>
          <button
            onClick={onClose}
            className="logs-close-btn"
            title="Hide logs"
          >
            <CloseIcon width={14} height={14} />
          </button>
        </div>
      </div>
      <div className="logs-content">
        {logs.length === 0 ? (
          <div className="logs-empty">No logs yet...</div>
        ) : (
          logs.map((log, idx) => (
            <div key={idx} className={`log-entry log-${log.type}`}>
              <span className="log-time">{log.timestamp}</span>
              <span className="log-type">[{log.type.toUpperCase()}]</span>
              <span className="log-message">{log.message}</span>
            </div>
          ))
        )}
        <div ref={logsEndRef} />
      </div>
    </section>
  );
}
