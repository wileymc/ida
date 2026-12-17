import { CalendarIcon } from "../icons";
import { Tooltip } from "../Tooltip";
import {
  formatTaskDueDate,
  formatTaskDueDateCompact,
  parseTaskDueDate,
} from "../../utils/taskDueDate";

interface TaskDueDateLabelProps {
  value: string | null | undefined;
  className?: string;
}

export function TaskDueDateLabel({ value, className }: TaskDueDateLabelProps) {
  const fullLabel = formatTaskDueDate(value);
  const { isNextMeeting } = parseTaskDueDate(value);

  return (
    <Tooltip content={fullLabel} position="top">
      <span className={className} aria-label={fullLabel}>
        <span className="todo-due__text">
          {formatTaskDueDateCompact(value)}
        </span>
        {isNextMeeting && (
          <span className="todo-due__next-meeting-icon" aria-hidden="true">
            <CalendarIcon width={12} height={12} />
          </span>
        )}
      </span>
    </Tooltip>
  );
}
