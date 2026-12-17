import { useId, useRef, useState } from "react";
import { HeaderActionButton } from "../HeaderActionButton";
import { MenuDropdown, MenuItem } from "../shared/Menu";
import { IdaFullIcon } from "../icons";

interface SessionNotesAiActionsProps {
  canEnhanceNotes: boolean;
  canSuggestTasks: boolean;
  hasRestorableNotes: boolean;
  isEnhancingNotes: boolean;
  onEnhanceNotes: () => void | Promise<void>;
  onSuggestTasks: () => void | Promise<void>;
  onRestoreNotes: () => void | Promise<void>;
}

export function SessionNotesAiActions({
  canEnhanceNotes,
  canSuggestTasks,
  hasRestorableNotes,
  isEnhancingNotes,
  onEnhanceNotes,
  onSuggestTasks,
  onRestoreNotes,
}: SessionNotesAiActionsProps) {
  const [isOpen, setIsOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const enhanceSubtitle = !canSuggestTasks
    ? "Add transcript to enhance notes."
    : canEnhanceNotes
      ? "Rewrite the session notes from transcript context."
      : "Available after new transcript or note edits.";
  const suggestSubtitle = canSuggestTasks
    ? "Reopen task suggestions for this session."
    : "Add transcript before suggesting tasks.";

  const runAction = (action: () => void | Promise<void>) => {
    setIsOpen(false);
    triggerRef.current?.focus();
    void action();
  };

  return (
    <div className="session-notes-ai-actions">
      <HeaderActionButton
        ref={triggerRef}
        label={isEnhancingNotes ? "Enhancing notes…" : "AI Actions"}
        icon={<IdaFullIcon />}
        size="compact"
        appearance="ghost"
        selected={isOpen}
        onClick={() => setIsOpen((current) => !current)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setIsOpen(true);
          }
        }}
        disabled={isEnhancingNotes}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-controls={isOpen ? menuId : undefined}
      />
      {isOpen && (
        <MenuDropdown
          id={menuId}
          anchorRef={triggerRef}
          ariaLabel="AI Actions"
          onClose={() => setIsOpen(false)}
        >
          <MenuItem
            reserveLeadingSpace={false}
            onClick={() => runAction(onEnhanceNotes)}
            disabled={!canEnhanceNotes || isEnhancingNotes}
            label={
              <>
                <span className="session-notes-ai-actions__item-title">Enhance notes</span>
                <span className="session-notes-ai-actions__item-subtitle">{enhanceSubtitle}</span>
              </>
            }
          />
          <MenuItem
            reserveLeadingSpace={false}
            onClick={() => runAction(onSuggestTasks)}
            disabled={!canSuggestTasks || isEnhancingNotes}
            label={
              <>
                <span className="session-notes-ai-actions__item-title">Suggest tasks</span>
                <span className="session-notes-ai-actions__item-subtitle">{suggestSubtitle}</span>
              </>
            }
          />
          {hasRestorableNotes && (
            <MenuItem
              reserveLeadingSpace={false}
              onClick={() => runAction(onRestoreNotes)}
              disabled={isEnhancingNotes}
              label={
                <>
                  <span className="session-notes-ai-actions__item-title">Restore original</span>
                  <span className="session-notes-ai-actions__item-subtitle">Bring back the notes from before enhancement.</span>
                </>
              }
            />
          )}
        </MenuDropdown>
      )}
    </div>
  );
}
