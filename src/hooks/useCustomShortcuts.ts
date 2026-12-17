import { useState, useEffect, useCallback } from "react";

// Shortcut binding (just the keys, no action)
export interface ShortcutBinding {
  key: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  alt?: boolean;
}

// Full shortcut definition with metadata
export interface ShortcutDefinition extends ShortcutBinding {
  id: string;
  description: string;
  category: string;
  desktopOnly?: boolean;
}

const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);

// Default shortcut bindings - these are the factory defaults
export const DEFAULT_SHORTCUTS: ShortcutDefinition[] = [
  // Recording
  {
    id: "start-stop-recording",
    key: " ",
    meta: true,
    shift: true,
    description: "Start/Stop Recording",
    category: "Recording",
  },
  {
    id: "inject-test-transcription",
    key: "t",
    meta: true,
    shift: true,
    description: "Inject Test Transcription",
    category: "Recording",
  },

  // Navigation
  {
    id: "new-tab",
    key: "t",
    meta: isMac,
    ctrl: !isMac,
    description: "New Tab",
    category: "Navigation",
    desktopOnly: true,
  },
  {
    id: "show-keyboard-shortcuts",
    key: "?",
    meta: true,
    shift: true,
    description: "Show Keyboard Shortcuts",
    category: "Navigation",
  },
  {
    id: "search-everything",
    key: "k",
    meta: true,
    description: "Search Everything",
    category: "Navigation",
  },
  {
    id: "open-settings",
    key: ",",
    meta: true,
    description: "Open Settings",
    category: "Navigation",
  },

  // Actions
  {
    id: "new-task",
    key: "n",
    meta: true,
    shift: true,
    description: "New Task",
    category: "Actions",
  },
  {
    id: "toggle-logs-panel",
    key: "l",
    meta: true,
    shift: true,
    description: "Toggle Logs Panel",
    category: "Actions",
  },


  // Documentation
  {
    id: "index-documents",
    key: "d",
    meta: true,
    shift: true,
    description: "Index Documents",
    category: "Documentation",
  },
  {
    id: "ingest-url",
    key: "u",
    meta: true,
    shift: true,
    description: "Ingest URL",
    category: "Documentation",
  },
  {
    id: "index-pasted-text",
    key: "v",
    meta: true,
    shift: true,
    alt: true,
    description: "Index Pasted Text",
    category: "Documentation",
  },

  // UI
  {
    id: "toggle-notes-panel",
    key: "1",
    meta: true,
    description: "Toggle Notes Panel",
    category: "UI",
  },
  {
    id: "toggle-transcription-panel",
    key: "2",
    meta: true,
    description: "Toggle Transcription Panel",
    category: "UI",
  },
  {
    id: "show-recommendations-panel",
    key: "3",
    meta: true,
    description: "Toggle Recommendations Panel",
    category: "UI",
  },
  {
    id: "toggle-agent-chat",
    key: "i",
    meta: true,
    shift: true,
    description: "Toggle Agent Chat Panel",
    category: "UI",
  },
  {
    id: "toggle-sources-panel",
    key: "5",
    meta: true,
    description: "Toggle Sources Panel",
    category: "UI",
  },
  {
    id: "toggle-pinned-resources",
    key: "p",
    meta: true,
    alt: true,
    description: "Toggle Pinned Resources",
    category: "UI",
  },
  {
    id: "toggle-sidebar",
    key: "\\",
    meta: true,
    description: "Hide/Show Sidebar",
    category: "UI",
  },

  // Navigation
  {
    id: "navigate-back",
    key: "[",
    meta: true,
    description: "Navigate Back",
    category: "Navigation",
  },
  {
    id: "navigate-forward",
    key: "]",
    meta: true,
    description: "Navigate Forward",
    category: "Navigation",
  },
  {
    id: "navigate-previous-session",
    key: "ArrowUp",
    shift: true,
    alt: true,
    description: "Previous Meeting (Meeting Detail)",
    category: "Navigation",
  },
  {
    id: "navigate-next-session",
    key: "ArrowDown",
    shift: true,
    alt: true,
    description: "Next Meeting (Meeting Detail)",
    category: "Navigation",
  },

  // General
  {
    id: "close-modal",
    key: "Escape",
    description: "Close Modal/Menu",
    category: "General",
  },
  {
    id: "edit-system-prompt",
    key: "e",
    meta: true,
    shift: true,
    description: "Edit System Prompt",
    category: "General",
  },
  {
    id: "test-meeting-notification",
    key: "m",
    meta: true,
    shift: true,
    alt: true,
    description: "Test Meeting Notification",
    category: "General",
  },
];

const STORAGE_KEY = "ida-custom-shortcuts";

// Type for stored custom bindings (just the key changes, not the full definition)
type CustomBindings = Record<string, ShortcutBinding>;

export function useCustomShortcuts({ desktop = false } = {}) {
  const [customBindings, setCustomBindings] = useState<CustomBindings>({});
  const [isLoaded, setIsLoaded] = useState(false);

  // Load custom bindings from localStorage on mount
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        setCustomBindings(JSON.parse(saved));
      }
    } catch (e) {
      console.error("Failed to load custom shortcuts:", e);
    }
    setIsLoaded(true);
  }, []);

  // Save custom bindings to localStorage
  const saveBindings = useCallback((bindings: CustomBindings) => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(bindings));
    } catch (e) {
      console.error("Failed to save custom shortcuts:", e);
    }
  }, []);

  // Get the current shortcuts (defaults merged with custom bindings)
  const getShortcuts = useCallback((): ShortcutDefinition[] => {
    return DEFAULT_SHORTCUTS.filter((shortcut) => desktop || !shortcut.desktopOnly).map((shortcut) => {
      const custom = customBindings[shortcut.id];
      if (custom) {
        return {
          ...shortcut,
          key: custom.key,
          ctrl: custom.ctrl,
          meta: custom.meta,
          shift: custom.shift,
          alt: custom.alt,
        };
      }
      return shortcut;
    });
  }, [customBindings, desktop]);

  // Update a single shortcut binding
  const updateShortcut = useCallback(
    (id: string, binding: ShortcutBinding) => {
      const newBindings = {
        ...customBindings,
        [id]: binding,
      };
      setCustomBindings(newBindings);
      saveBindings(newBindings);
    },
    [customBindings, saveBindings]
  );

  // Reset a single shortcut to default
  const resetShortcut = useCallback(
    (id: string) => {
      const newBindings = { ...customBindings };
      delete newBindings[id];
      setCustomBindings(newBindings);
      saveBindings(newBindings);
    },
    [customBindings, saveBindings]
  );

  // Reset all shortcuts to defaults
  const resetAllShortcuts = useCallback(() => {
    setCustomBindings({});
    localStorage.removeItem(STORAGE_KEY);
  }, []);

  // Check if a shortcut has been customized
  const isCustomized = useCallback(
    (id: string) => {
      return id in customBindings;
    },
    [customBindings]
  );

  // Check for conflicts with other shortcuts
  const findConflict = useCallback(
    (id: string, binding: ShortcutBinding): ShortcutDefinition | null => {
      const shortcuts = getShortcuts();
      for (const shortcut of shortcuts) {
        if (shortcut.id === id) continue;

        const keysMatch =
          shortcut.key.toLowerCase() === binding.key.toLowerCase();
        const modifiersMatch =
          !!shortcut.ctrl === !!binding.ctrl &&
          !!shortcut.meta === !!binding.meta &&
          !!shortcut.shift === !!binding.shift &&
          !!shortcut.alt === !!binding.alt;

        if (keysMatch && modifiersMatch) {
          return shortcut;
        }
      }
      return null;
    },
    [getShortcuts]
  );

  return {
    shortcuts: getShortcuts(),
    customBindings,
    isLoaded,
    updateShortcut,
    resetShortcut,
    resetAllShortcuts,
    isCustomized,
    findConflict,
  };
}

// Helper to format shortcut for display
export function formatShortcutDisplay(binding: ShortcutBinding): string {
  const parts: string[] = [];

  if (binding.ctrl) parts.push("Ctrl");
  if (binding.meta) parts.push(isMac ? "⌘" : "Win");
  if (binding.shift) parts.push("⇧");
  if (binding.alt) parts.push(isMac ? "⌥" : "Alt");

  // Format the key nicely
  let keyDisplay = binding.key;
  if (keyDisplay === "Escape") keyDisplay = "Esc";
  else if (keyDisplay === "Enter") keyDisplay = "↵";
  else if (keyDisplay === "ArrowUp") keyDisplay = "↑";
  else if (keyDisplay === "ArrowDown") keyDisplay = "↓";
  else if (keyDisplay === "ArrowLeft") keyDisplay = "←";
  else if (keyDisplay === "ArrowRight") keyDisplay = "→";
  else if (keyDisplay === " ") keyDisplay = "Space";
  else if (keyDisplay.length === 1) keyDisplay = keyDisplay.toUpperCase();

  parts.push(keyDisplay);

  return parts.join(isMac ? "" : "+");
}

// Parse a keyboard event into a ShortcutBinding
export function parseKeyboardEvent(event: KeyboardEvent): ShortcutBinding {
  return {
    key: event.key,
    ctrl: event.ctrlKey,
    meta: event.metaKey,
    shift: event.shiftKey,
    alt: event.altKey,
  };
}
