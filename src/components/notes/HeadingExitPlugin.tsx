import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { $isHeadingNode } from "@lexical/rich-text";
import {
  $getSelection,
  $isRangeSelection,
  COMMAND_PRIORITY_HIGH,
  INSERT_PARAGRAPH_COMMAND,
  KEY_ENTER_COMMAND,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";

function $findHeadingAncestor(node: LexicalNode): LexicalNode | null {
  let current: LexicalNode | null = node;

  while (current !== null) {
    if ($isHeadingNode(current)) {
      return current;
    }
    current = current.getParent();
  }

  return null;
}

/**
 * Ensures a plain Enter in a heading uses Lexical's block-splitting behavior.
 *
 * WebKit can otherwise handle Enter natively and keep the new line inside the
 * heading DOM element. Shift+Enter is intentionally left alone so it remains a
 * soft line break within the heading.
 */
export function registerHeadingExit(editor: LexicalEditor): () => void {
  return editor.registerCommand(
    KEY_ENTER_COMMAND,
    (event: KeyboardEvent | null) => {
      if (event?.shiftKey || editor.isComposing()) {
        return false;
      }

      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
        return false;
      }

      if ($findHeadingAncestor(selection.anchor.getNode()) === null) {
        return false;
      }

      event?.preventDefault();
      return editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
    },
    COMMAND_PRIORITY_HIGH,
  );
}

export function HeadingExitPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => registerHeadingExit(editor), [editor]);

  return null;
}
