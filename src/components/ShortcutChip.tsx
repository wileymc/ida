import { ReactNode } from "react";
import { Tooltip } from "./Tooltip";
import "./ShortcutChip.css";

interface ShortcutChipProps {
  label: string;
  shortcut: string; // e.g. "⌘K", "⌘⇧F", "⌘\"
  children: ReactNode;
  position?: "top" | "bottom" | "left" | "right";
  delay?: number;
}

/**
 * Wraps a button/element with a Tooltip that shows the label + keyboard shortcut keys.
 * Shortcut keys are rendered as individual styled chips.
 */
export function ShortcutChip({
  label,
  shortcut,
  children,
  position = "right",
  delay,
}: ShortcutChipProps) {
  // Parse the shortcut string into individual keys
  const keys = parseShortcut(shortcut);

  return (
    <Tooltip
      position={position}
      delay={delay}
      content={
        <div className="shortcut-chip-tooltip">
          <span className="shortcut-chip-tooltip__label">{label}</span>
          <span className="shortcut-chip-tooltip__keys">
            {keys.map((key, i) => (
              <kbd key={i} className="shortcut-chip-tooltip__key">
                {key}
              </kbd>
            ))}
          </span>
        </div>
      }
    >
      {children}
    </Tooltip>
  );
}

function parseShortcut(shortcut: string): string[] {
  const keys: string[] = [];
  let i = 0;
  while (i < shortcut.length) {
    const ch = shortcut[i];
    // Single-char modifiers
    if (ch === "⌘" || ch === "⇧" || ch === "⌥" || ch === "⌃") {
      keys.push(ch);
      i++;
    } else {
      // Grab remaining as the key
      keys.push(shortcut.slice(i));
      break;
    }
  }
  return keys;
}
