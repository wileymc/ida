import { PRIORITY_CONFIG, type AccountPriority } from "../types";

interface PriorityIconProps {
  priority: string | null;
  size?: number;
}

const NO_PRIORITY_COLOR = "#94a3b8";

/**
 * Linear-style priority icon: a set of stacked bars.
 * Urgent = 4 bars, High = 3, Medium = 2, Low = 1, null = empty outline.
 */
export function PriorityIcon({ priority, size = 14 }: PriorityIconProps) {
  const config = priority ? PRIORITY_CONFIG[priority as AccountPriority] : null;
  const color = config?.color ?? NO_PRIORITY_COLOR;
  const filledBars = priority === "Urgent" ? 4 : priority === "High" ? 3 : priority === "Medium" ? 2 : priority === "Low" ? 1 : 0;

  // 4-bar icon, each bar is a rounded rect
  const barWidth = size * 0.15;
  const barGap = size * 0.06;
  const totalBarsWidth = 4 * barWidth + 3 * barGap;
  const startX = (size - totalBarsWidth) / 2;
  const maxBarHeight = size * 0.7;
  const baseY = size * 0.85;

  return (
    <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} fill="none" style={{ display: "inline-block", verticalAlign: "middle", flexShrink: 0 }}>
      {[0, 1, 2, 3].map((i) => {
        const barHeight = maxBarHeight * ((i + 1) / 4);
        const x = startX + i * (barWidth + barGap);
        const y = baseY - barHeight;
        const isFilled = i < filledBars;
        return (
          <rect
            key={i}
            x={x}
            y={y}
            width={barWidth}
            height={barHeight}
            rx={barWidth * 0.3}
            fill={isFilled ? color : "none"}
            stroke={isFilled ? color : NO_PRIORITY_COLOR}
            strokeWidth={isFilled ? 0 : 0.8}
            opacity={isFilled ? 1 : 0.4}
          />
        );
      })}
    </svg>
  );
}

export function priorityBadgeStyle(priority: string | null): React.CSSProperties {
  const config = priority ? PRIORITY_CONFIG[priority as AccountPriority] : null;
  return { color: config?.color ?? NO_PRIORITY_COLOR };
}
