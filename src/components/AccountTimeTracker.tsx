import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { LuChevronDown, LuPause, LuPlay, LuTimer, LuX } from "react-icons/lu";
import type { Session } from "../types";
import { toastError } from "../utils/toastUtils";
import {
  accountElapsedMs, accountManualMs, accountMeetingTime, accountMonthKey, accountTimerStorageKey, addManualAccountTime,
  emptyAccountTimer, formatAccountTime, manualDurationMs, parseAccountTimer, setAccountTimerTime, timerDurationMs, toggleAccountTimer,
  type AccountTimerState,
} from "../utils/accountTimer";
import { HeaderActionButton } from "./HeaderActionButton";
import { ActionIconButton } from "./ActionIconButton";
import "./AccountTimeTracker.css";

const CHANGE_EVENT = "ida:account-timer-change";
const NO_SESSIONS: Session[] = [];

export function AccountTimeTracker({ accountId, email, workspaceId, sessions = NO_SESSIONS }: {
  accountId: string | number;
  email: string;
  workspaceId: string;
  sessions?: readonly Session[];
}) {
  const storageKey = accountTimerStorageKey(email, workspaceId);
  return <ScopedAccountTimer key={`${storageKey}:${accountId}`} storageKey={storageKey} accountId={String(accountId)} sessions={sessions} />;
}

function ScopedAccountTimer({ storageKey, accountId, sessions }: {
  storageKey: string; accountId: string; sessions: readonly Session[];
}) {
  const [state, setState] = useState(emptyAccountTimer);
  const [unavailable, setUnavailable] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [open, setOpen] = useState(false);
  const [period, setPeriod] = useState("current");
  const [hours, setHours] = useState("");
  const [minutes, setMinutes] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [editing, setEditing] = useState(false);
  const [editHours, setEditHours] = useState("");
  const [editMinutes, setEditMinutes] = useState("");
  const [editSeconds, setEditSeconds] = useState("");
  const [editError, setEditError] = useState("");
  const [position, setPosition] = useState({ top: 0, left: 0, maxHeight: 500 });
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const errorId = useId();
  const running = Object.hasOwn(state.running, accountId);

  useEffect(() => { setEditing(false); setEditError(""); }, [period, running, open]);

  useEffect(() => {
    const refresh = () => {
      try {
        setState(parseAccountTimer(localStorage.getItem(storageKey)));
        setUnavailable(false);
        setNow(Date.now());
      } catch { setUnavailable(true); }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) refresh();
    };
    refresh();
    window.addEventListener("storage", onStorage);
    window.addEventListener(CHANGE_EVENT, refresh);
    window.addEventListener("focus", refresh);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(CHANGE_EVENT, refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [storageKey]);

  useEffect(() => {
    const interval = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);

  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const rect = trigger.current?.getBoundingClientRect();
      if (!rect) return;
      const height = panel.current?.offsetHeight || 410;
      const below = window.innerHeight - rect.bottom - 16;
      const above = rect.top - 16;
      const useAbove = below < height && above > below;
      setPosition({
        left: Math.max(8, Math.min(rect.right - 300, window.innerWidth - 308)),
        top: useAbove ? Math.max(8, rect.top - Math.min(height, above) - 8) : rect.bottom + 8,
        maxHeight: Math.max(100, useAbove ? above : below),
      });
    };
    place();
    panel.current?.querySelector<HTMLButtonElement>("button")?.focus();
    const outside = (event: PointerEvent) => {
      if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [open]);

  const close = () => { setOpen(false); trigger.current?.focus(); };
  const save = async (update: (latest: AccountTimerState) => AccountTimerState): Promise<boolean> => {
    const commit = () => {
      const next = update(parseAccountTimer(localStorage.getItem(storageKey)));
      localStorage.setItem(storageKey, JSON.stringify(next));
      setState(next);
      setNow(Date.now());
      window.dispatchEvent(new Event(CHANGE_EVENT));
    };
    try {
      if (navigator.locks) await navigator.locks.request(storageKey, commit);
      else commit();
      return true;
    } catch {
      toastError("Could not save your account time. Please try again.");
      return false;
    }
  };

  const currentMonth = accountMonthKey(now);
  const month = period === "all" ? undefined : period === "current" ? currentMonth : period;
  const periodLabel = month ? new Date(`${month}-01T12:00:00`).toLocaleDateString(undefined, { month: "long", year: "numeric" }) : "All time";
  const tracked = accountElapsedMs(state, accountId, now, month);
  const manual = accountManualMs(state, accountId, month);
  const meetings = accountMeetingTime(sessions, now, month);
  const datedTracked = Object.values(state.months).reduce((sum, bucket) => sum + (Object.hasOwn(bucket.totals, accountId) ? bucket.totals[accountId] : 0), 0);
  const datedManual = Object.values(state.months).reduce((sum, bucket) => sum + (Object.hasOwn(bucket.manual, accountId) ? bucket.manual[accountId] : 0), 0);
  const undated = Math.max(0, (state.totals[accountId] ?? 0) - datedTracked) + Math.max(0, accountManualMs(state, accountId) - datedManual);
  const includeMeetings = Object.hasOwn(state.includeMeetings, accountId) && state.includeMeetings[accountId];
  const total = formatAccountTime(tracked + manual + (includeMeetings ? meetings.milliseconds : 0));
  const action = running ? "Pause timer" : "Start timer";
  return <>
    <div className={`account-time-tracker${running ? " is-running" : ""}`}>
      <ActionIconButton size="compact" tooltip={null} label={`${action} for this account`} className="account-time-tracker__toggle" disabled={unavailable}
        onClick={() => void save(latest => toggleAccountTimer(latest, accountId, Date.now()))}
        aria-pressed={running} aria-label={`${action} for this account`} title={action}>
        {running ? <LuPause size={11} /> : <LuPlay size={11} />}
      </ActionIconButton>
      <HeaderActionButton size="compact" appearance="ghost" iconOnly={false} label="Account time details" ref={trigger} type="button" className="account-time-tracker__details" onClick={() => setOpen(!open)}
        aria-expanded={open} aria-haspopup="dialog" aria-controls={open ? titleId + "-panel" : undefined}
        aria-label={`Account time details, ${unavailable ? "unavailable" : total} total, ${periodLabel}`}>
        <LuTimer size={13} aria-hidden="true" />
        <span className="account-time-tracker__label">{period === "current" ? "This month" : periodLabel}</span>
        <span className="account-time-tracker__total">{unavailable ? "—" : total}</span>
        <LuChevronDown size={10} aria-hidden="true" />
      </HeaderActionButton>
    </div>
    {open && createPortal(<div ref={panel} id={titleId + "-panel"} role="dialog" aria-modal="true" aria-labelledby={titleId}
      className="account-time-popover" style={position} onKeyDown={event => {
        if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); close(); }
        if (event.key === "Tab") {
          const items = panel.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled)');
          if (!items?.length) return;
          const first = items[0], last = items[items.length - 1];
          if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
          else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      }}>
      <div className="account-time-popover__header">
        <strong id={titleId}>Account time</strong>
        <ActionIconButton size="compact" tooltip={null} label="Close account time" onClick={close}><LuX /></ActionIconButton>
      </div>
      <div className="account-time-popover__period">
        <label>Month<input type="month" aria-label="Time tracking month" value={month ?? currentMonth}
          onChange={event => { if (event.target.value) { setPeriod(event.target.value === currentMonth ? "current" : event.target.value); setNotice(""); } }} /></label>
        <HeaderActionButton size="compact" iconOnly={false} label="All time" selected={period === "all"} aria-pressed={period === "all"} onClick={() => { setPeriod(period === "all" ? "current" : "all"); setNotice(""); }}>
          {period === "all" ? "This month" : "All time"}
        </HeaderActionButton>
      </div>
      <div className="account-time-popover__sum"><span>{periodLabel}</span><strong>{total}</strong></div>
      <dl className="account-time-popover__breakdown">
        <div><dt>Timer {running && <span className="account-time-popover__live">Running</span>}</dt><dd>
          <HeaderActionButton size="compact" appearance="ghost" iconOnly={false} label="Edit timer time" className="account-time-popover__edit" disabled={unavailable || running || !month}
            title={running ? "Pause the timer to edit" : !month ? "Select a month to edit timer time" : "Edit timer time"}
            aria-label="Edit timer time" onClick={() => {
              const seconds = Math.floor(tracked / 1000);
              setEditHours(String(Math.floor(seconds / 3600)));
              setEditMinutes(String(Math.floor(seconds / 60) % 60));
              setEditSeconds(String(seconds % 60));
              setEditError(""); setNotice(""); setEditing(true);
            }}>{formatAccountTime(tracked)} <span>Edit</span></HeaderActionButton>
        </dd></div>
        <div><dt>Manually added</dt><dd>{formatAccountTime(manual)}</dd></div>
        <div className={includeMeetings ? "" : "is-excluded"}><dt>Meetings · {meetings.count}</dt><dd>{formatAccountTime(meetings.milliseconds)}{!includeMeetings && " · off"}</dd></div>
      </dl>
      {editing && month && !running && <form className="account-time-popover__form account-time-popover__editor" onSubmit={event => {
        event.preventDefault();
        setEditError("");
        let duration: number;
        try { duration = timerDurationMs(editHours, editMinutes, editSeconds); }
        catch (cause) { setEditError((cause as Error).message); return; }
        void save(latest => setAccountTimerTime(latest, accountId, duration, month)).then(saved => {
          if (saved) { setEditing(false); setNotice(`Timer updated to ${formatAccountTime(duration)} for ${periodLabel}.`); }
        });
      }}>
        <strong>Edit timer · {periodLabel}</strong>
        <div className="account-time-popover__inputs">
          <label>Hours<input autoFocus type="text" inputMode="numeric" aria-label="Timer hours" value={editHours} disabled={unavailable}
            aria-invalid={!!editError} aria-describedby={editError ? errorId + "-edit" : undefined} onChange={event => setEditHours(event.target.value)} /></label>
          <label>Minutes<input type="text" inputMode="numeric" aria-label="Timer minutes" value={editMinutes} disabled={unavailable}
            aria-invalid={!!editError} aria-describedby={editError ? errorId + "-edit" : undefined} onChange={event => setEditMinutes(event.target.value)} /></label>
          <label>Seconds<input type="text" inputMode="numeric" aria-label="Timer seconds" value={editSeconds} disabled={unavailable}
            aria-invalid={!!editError} aria-describedby={editError ? errorId + "-edit" : undefined} onChange={event => setEditSeconds(event.target.value)} /></label>
        </div>
        <div className="account-time-popover__inputs">
          <HeaderActionButton size="compact" iconOnly={false} tone="accent" label="Save timer" type="submit" disabled={unavailable} />
          <HeaderActionButton size="compact" iconOnly={false} appearance="ghost" label="Cancel" onClick={() => setEditing(false)} />
        </div>
        {editError && <span id={errorId + "-edit"} role="alert" className="account-time-popover__error">{editError}</span>}
      </form>}
      <label className="account-time-popover__setting">
        <input type="checkbox" checked={!!includeMeetings} disabled={unavailable} onChange={event => {
          const checked = event.target.checked;
          void save(latest => ({ ...latest, includeMeetings: { ...latest.includeMeetings, [accountId]: checked } }));
        }} /> Include meeting time
      </label>
      <p>Linked sessions: recorded duration first, completed calendar duration otherwise. Meetings add to timer and manual time; overlaps count twice.</p>
      {undated > 0 && <p>{formatAccountTime(undated)} of earlier saved time has no month and appears only in All time.</p>}
      <form className="account-time-popover__form" onSubmit={event => {
        event.preventDefault();
        setError(""); setNotice("");
        let duration: number;
        try { duration = manualDurationMs(hours, minutes); }
        catch (cause) { setError((cause as Error).message); return; }
        void save(latest => addManualAccountTime(latest, accountId, duration, month ?? currentMonth)).then(saved => {
          if (saved) { setHours(""); setMinutes(""); setNotice(`Added ${formatAccountTime(duration)} to ${month ?? currentMonth}.`); }
        });
      }}>
        <strong>Add time to {month ? periodLabel : "this month"}</strong>
        <div className="account-time-popover__inputs">
          <label>Hours<input type="text" inputMode="numeric" value={hours} placeholder="0" disabled={unavailable}
            aria-invalid={!!error} aria-describedby={error ? errorId : undefined} onChange={event => setHours(event.target.value)} /></label>
          <label>Minutes<input type="text" inputMode="numeric" value={minutes} placeholder="0" disabled={unavailable}
            aria-invalid={!!error} aria-describedby={error ? errorId : undefined} onChange={event => setMinutes(event.target.value)} /></label>
          <HeaderActionButton size="compact" iconOnly={false} tone="accent" label="Add time" type="submit" disabled={unavailable} />
        </div>
        {error && <span id={errorId} role="alert" className="account-time-popover__error">{error}</span>}
        <span role="status">{notice}</span>
      </form>
      <p className="account-time-popover__footnote">{unavailable ? "Saved time could not be loaded. Controls are disabled to protect your totals." : "Saved on this device for your profile and workspace. Each account keeps running until you pause it."}</p>
    </div>, document.body)}
  </>;
}
