import { useMemo, useState } from "react";
import { LuGripVertical } from "react-icons/lu";
import {
  WORKSPACE_NAV_TAB_DEFINITIONS,
  type WorkspaceNavigationConfig,
  type WorkspaceNavTabId,
} from "../lib/workspaceNavigation";
import "./WorkspaceNavigationEditor.css";

interface WorkspaceNavigationEditorProps {
  config: WorkspaceNavigationConfig;
  onChange: (config: WorkspaceNavigationConfig) => void;
  disabled?: boolean;
}

export function WorkspaceNavigationEditor({
  config,
  onChange,
  disabled = false,
}: WorkspaceNavigationEditorProps) {
  const [draggedTab, setDraggedTab] = useState<WorkspaceNavTabId | null>(null);
  const [dropTarget, setDropTarget] = useState<WorkspaceNavTabId | null>(null);

  const { enabled, disabled: hidden } = useMemo(() => {
    const definitions = new Map(
      WORKSPACE_NAV_TAB_DEFINITIONS.map((definition) => [
        definition.id,
        definition,
      ]),
    );
    const enabledDefinitions = config.enabled_tabs
      .map((id) => definitions.get(id))
      .filter(
        (
          definition,
        ): definition is (typeof WORKSPACE_NAV_TAB_DEFINITIONS)[number] =>
          Boolean(definition),
      );
    const enabledIds = new Set(config.enabled_tabs);
    return {
      enabled: enabledDefinitions,
      disabled: WORKSPACE_NAV_TAB_DEFINITIONS.filter(
        (definition) => !enabledIds.has(definition.id),
      ),
    };
  }, [config.enabled_tabs]);

  const reorder = (source: WorkspaceNavTabId, target: WorkspaceNavTabId) => {
    if (source === target) return;
    const reordered = [...config.enabled_tabs];
    const sourceIndex = reordered.indexOf(source);
    const targetIndex = reordered.indexOf(target);
    if (sourceIndex < 0 || targetIndex < 0) return;
    reordered.splice(sourceIndex, 1);
    reordered.splice(targetIndex, 0, source);
    onChange({ schema_version: 1, enabled_tabs: reordered });
  };

  const finishDrag = () => {
    setDraggedTab(null);
    setDropTarget(null);
  };

  const toggle = (tabId: WorkspaceNavTabId) => {
    const isEnabled = config.enabled_tabs.includes(tabId);
    if (isEnabled && config.enabled_tabs.length === 1) return;
    onChange({
      schema_version: 1,
      enabled_tabs: isEnabled
        ? config.enabled_tabs.filter((id) => id !== tabId)
        : [...config.enabled_tabs, tabId],
    });
  };

  const tabs = [...enabled, ...hidden];

  return (
    <div className="workspace-tab-editor">
      <div className="workspace-tab-editor-heading">
        <strong>Tab order</strong>
        <span>{enabled.length} of {tabs.length} visible</span>
      </div>
      <ol className="workspace-tab-editor-list" aria-label="Workspace tabs">
        {tabs.map((definition, index) => {
          const isVisible = index < enabled.length;
          const canReorder = isVisible && !disabled && enabled.length > 1;
          const isLastVisible = isVisible && enabled.length === 1;
          return (
            <li
              key={definition.id}
              className="workspace-tab-editor-row"
              data-visible={isVisible}
              data-dragging={draggedTab === definition.id || undefined}
              data-drop-target={dropTarget === definition.id && draggedTab !== definition.id || undefined}
              draggable={canReorder}
              onDragStart={(event) => {
                if (!canReorder) return;
                setDraggedTab(definition.id);
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", definition.id);
              }}
              onDragOver={(event) => {
                if (canReorder && draggedTab && draggedTab !== definition.id) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  setDropTarget(definition.id);
                }
              }}
              onDrop={(event) => {
                if (canReorder && draggedTab) {
                  event.preventDefault();
                  reorder(draggedTab, definition.id);
                }
                finishDrag();
              }}
              onDragEnd={finishDrag}
            >
              {isVisible && (
                <button
                  className="workspace-tab-editor-handle"
                  type="button"
                  disabled={!canReorder}
                  aria-label={`Reorder ${definition.label}. Use up and down arrow keys, or drag.`}
                  title="Drag or use the up and down arrow keys to reorder"
                  onKeyDown={(event) => {
                    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                    event.preventDefault();
                    const target = enabled[index + (event.key === "ArrowUp" ? -1 : 1)];
                    if (target) reorder(definition.id, target.id);
                  }}
                >
                  <LuGripVertical size={16} aria-hidden="true" />
                </button>
              )}
              <div className="workspace-tab-editor-copy">
                <strong>{definition.label}</strong>
                <span>{definition.description}</span>
              </div>
              <label
                className="workspace-tab-editor-visibility"
                title={isLastVisible ? "Keep at least one tab visible" : undefined}
              >
                <input
                  type="checkbox"
                  checked={isVisible}
                  disabled={disabled || isLastVisible}
                  aria-label={`Show ${definition.label} in workspace navigation`}
                  onChange={() => toggle(definition.id)}
                />
              </label>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
