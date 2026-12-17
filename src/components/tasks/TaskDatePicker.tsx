import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
} from "react";
import { createPortal } from "react-dom";
import {
  CalendarIcon,
  CloseIcon,
  NavArrowLeftIcon,
  NavArrowRightIcon,
} from "../icons";
import {
  formatTaskDueDate,
  parseTaskDueDate,
  toNextMeetingTaskDueDate,
} from "../../utils/taskDueDate";
import { getTaskDatePickerPopoverPlacement } from "./taskDatePickerPlacement";
import "./TaskDatePicker.css";

interface TaskDatePickerProps {
  value: string;
  onChange: (nextValue: string) => void;
  nextMeetingDate?: string | null;
}

const WEEKDAYS = ["Su", "Mo", "Tu", "We", "Th", "Fr", "Sa"];

function parseIsoDate(value: string | null): Date | null {
  if (!value) return null;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  return new Date(year, month, day);
}

function toIsoDate(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function startOfMonth(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), 1);
}

function addMonths(date: Date, delta: number): Date {
  return new Date(date.getFullYear(), date.getMonth() + delta, 1);
}

function isSameDay(a: Date, b: Date): boolean {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function formatChipDate(value: string): string {
  return formatTaskDueDate(value);
}

function formatMonthYear(date: Date): string {
  return date.toLocaleDateString(undefined, {
    month: "long",
    year: "numeric",
  });
}

export function TaskDatePicker({
  value,
  onChange,
  nextMeetingDate = null,
}: TaskDatePickerProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [openAbove, setOpenAbove] = useState(false);
  const [popoverStyle, setPopoverStyle] = useState<CSSProperties | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);
  const parsedValue = parseTaskDueDate(value);
  const selectedDate = parseIsoDate(parsedValue.isoDate);
  const [viewMonth, setViewMonth] = useState<Date>(() =>
    startOfMonth(selectedDate ?? new Date()),
  );

  const selectedIso = parsedValue.isoDate ?? null;
  useEffect(() => {
    if (!isOpen) return;
    const date = parseIsoDate(selectedIso);
    setViewMonth(startOfMonth(date ?? new Date()));
  }, [isOpen, selectedIso]);

  useEffect(() => {
    if (!isOpen) {
      setOpenAbove(false);
      setPopoverStyle(null);
      return;
    }

    const updatePlacement = () => {
      const triggerRect = triggerRef.current?.getBoundingClientRect();
      if (!triggerRect) return;
      const placement = getTaskDatePickerPopoverPlacement(
        {
          top: triggerRect.top,
          bottom: triggerRect.bottom,
          left: triggerRect.left,
        },
        {
          width: window.innerWidth,
          height: window.innerHeight,
        },
      );
      setOpenAbove(placement.openAbove);
      setPopoverStyle(placement.style);
    };

    updatePlacement();
    const rafId = window.requestAnimationFrame(updatePlacement);
    window.addEventListener("resize", updatePlacement);
    window.addEventListener("scroll", updatePlacement, true);
    return () => {
      window.cancelAnimationFrame(rafId);
      window.removeEventListener("resize", updatePlacement);
      window.removeEventListener("scroll", updatePlacement, true);
    };
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const onMouseDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (rootRef.current?.contains(target)) return;
      if (popoverRef.current?.contains(target)) return;
      setIsOpen(false);
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setIsOpen(false);
      }
    };

    document.addEventListener("mousedown", onMouseDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen]);

  const dayGrid = useMemo(() => {
    const first = startOfMonth(viewMonth);
    const firstWeekday = first.getDay();
    const start = new Date(
      first.getFullYear(),
      first.getMonth(),
      1 - firstWeekday,
    );

    return Array.from({ length: 42 }, (_, index) => {
      const date = new Date(
        start.getFullYear(),
        start.getMonth(),
        start.getDate() + index,
      );
      return {
        date,
        inMonth: date.getMonth() === viewMonth.getMonth(),
      };
    });
  }, [viewMonth]);

  const pickDate = (date: Date) => {
    onChange(toIsoDate(date));
    setIsOpen(false);
  };

  const applyPreset = (days: number) => {
    const date = new Date();
    date.setDate(date.getDate() + days);
    pickDate(date);
  };

  const applyNextMeetingPreset = () => {
    if (!nextMeetingDate) return;
    onChange(toNextMeetingTaskDueDate(nextMeetingDate));
    setIsOpen(false);
  };

  return (
    <div ref={rootRef} className="task-date-picker">
      <button
        ref={triggerRef}
        type="button"
        className={`task-date-picker__trigger ${isOpen ? "task-date-picker__trigger--open" : ""}`}
        onClick={() => setIsOpen((prev) => !prev)}
        aria-label="Task due date"
      >
        <CalendarIcon width={14} height={14} />
        <span>{formatChipDate(value)}</span>
      </button>

      {isOpen && popoverStyle
        ? createPortal(
            <div
              ref={popoverRef}
              className={`task-date-picker__popover ${openAbove ? "task-date-picker__popover--above" : ""}`}
              role="dialog"
              aria-label="Select due date"
              style={popoverStyle}
            >
              <div className="task-date-picker__top">
                <div className="task-date-picker__label">Target date</div>
                <div className="task-date-picker__value-row">
                  <span className="task-date-picker__value">
                    {selectedDate ? formatChipDate(value) : "No due date"}
                  </span>
                  {value ? (
                    <button
                      type="button"
                      className="task-date-picker__clear"
                      onClick={() => onChange("")}
                      aria-label="Clear due date"
                    >
                      <CloseIcon width={12} height={12} />
                    </button>
                  ) : null}
                </div>
              </div>

              <div className="task-date-picker__presets">
                {nextMeetingDate ? (
                  <button type="button" onClick={applyNextMeetingPreset}>
                    Next Meeting
                  </button>
                ) : null}
                <button type="button" onClick={() => applyPreset(0)}>
                  Today
                </button>
                <button type="button" onClick={() => applyPreset(3)}>
                  +3d
                </button>
                <button type="button" onClick={() => applyPreset(7)}>
                  +1w
                </button>
                <button type="button" onClick={() => applyPreset(30)}>
                  +1m
                </button>
                <button type="button" onClick={() => onChange("")}>
                  Clear
                </button>
              </div>

              <div className="task-date-picker__month-row">
                <span>{formatMonthYear(viewMonth)}</span>
                <div className="task-date-picker__month-nav">
                  <button
                    type="button"
                    onClick={() => setViewMonth((m) => addMonths(m, -1))}
                    aria-label="Previous month"
                  >
                    <NavArrowLeftIcon width={18} height={18} />
                  </button>
                  <button
                    type="button"
                    onClick={() => setViewMonth((m) => addMonths(m, 1))}
                    aria-label="Next month"
                  >
                    <NavArrowRightIcon width={18} height={18} />
                  </button>
                </div>
              </div>

              <div className="task-date-picker__weekdays">
                {WEEKDAYS.map((day) => (
                  <span key={day}>{day}</span>
                ))}
              </div>

              <div className="task-date-picker__grid">
                {dayGrid.map(({ date, inMonth }) => {
                  const selected = selectedDate
                    ? isSameDay(date, selectedDate)
                    : false;
                  return (
                    <button
                      key={toIsoDate(date)}
                      type="button"
                      className={[
                        "task-date-picker__day",
                        inMonth ? "" : "task-date-picker__day--outside",
                        selected ? "task-date-picker__day--selected" : "",
                      ]
                        .filter(Boolean)
                        .join(" ")}
                      onClick={() => pickDate(date)}
                    >
                      {date.getDate()}
                    </button>
                  );
                })}
              </div>
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
