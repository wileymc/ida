import { CodeNode } from "@lexical/code";
import {
  $createParagraphNode,
  $getSelection,
  $isRangeSelection,
  $isTextNode,
  COMMAND_PRIORITY_HIGH,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_RIGHT_COMMAND,
  KEY_ARROW_UP_COMMAND,
  type LexicalEditor,
  type LexicalNode,
} from "lexical";

type VerticalDirection = "up" | "down";

function getCaretOffsetWithinCode(
  codeNode: CodeNode,
  anchorNode: LexicalNode,
  anchorOffset: number,
): number {
  if (anchorNode === codeNode) {
    return codeNode
      .getChildren()
      .slice(0, anchorOffset)
      .reduce((offset, child) => offset + child.getTextContentSize(), 0);
  }

  return anchorNode
    .getPreviousSiblings()
    .reduce(
      (offset, sibling) => offset + sibling.getTextContentSize(),
      anchorOffset,
    );
}

function registerVerticalArrowCommand(
  editor: LexicalEditor,
  direction: VerticalDirection,
) {
  const command =
    direction === "up" ? KEY_ARROW_UP_COMMAND : KEY_ARROW_DOWN_COMMAND;

  return editor.registerCommand(
    command,
    (event) => {
      // Preserve selection expansion and Lexical's Alt+Arrow line-moving behavior.
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
        return false;
      }

      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;

      const anchor = selection.anchor;
      const anchorNode = anchor.getNode();
      const codeNode =
        anchorNode instanceof CodeNode
          ? anchorNode
          : anchorNode.getParent() instanceof CodeNode
            ? (anchorNode.getParent() as CodeNode)
            : null;
      if (!codeNode) return false;

      const code = codeNode.getTextContent();
      const caretOffset = Math.max(
        0,
        Math.min(
          code.length,
          getCaretOffsetWithinCode(codeNode, anchorNode, anchor.offset),
        ),
      );
      const isBoundaryLine =
        direction === "up"
          ? !code.slice(0, caretOffset).includes("\n")
          : !code.slice(caretOffset).includes("\n");
      if (!isBoundaryLine) return false;

      event.preventDefault();

      if (direction === "up") {
        if (codeNode.getPreviousSibling()) {
          codeNode.selectPrevious();
        } else {
          const paragraph = $createParagraphNode();
          codeNode.insertBefore(paragraph);
          paragraph.selectEnd();
        }
      } else if (codeNode.getNextSibling()) {
        codeNode.selectNext();
      } else {
        const paragraph = $createParagraphNode();
        codeNode.insertAfter(paragraph);
        paragraph.selectStart();
      }

      return true;
    },
    COMMAND_PRIORITY_HIGH,
  );
}

function registerInlineCodeRightArrowCommand(editor: LexicalEditor) {
  return editor.registerCommand(
    KEY_ARROW_RIGHT_COMMAND,
    (event) => {
      if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) {
        return false;
      }

      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;

      const anchorNode = selection.anchor.getNode();
      if (
        !$isTextNode(anchorNode) ||
        !anchorNode.hasFormat("code") ||
        selection.anchor.offset !== anchorNode.getTextContentSize()
      ) {
        return false;
      }

      const nextSibling = anchorNode.getNextSibling();
      if ($isTextNode(nextSibling) && nextSibling.hasFormat("code")) {
        return false;
      }

      event.preventDefault();
      const nextSelection = anchorNode.selectNext(0, 0);
      if (nextSelection.hasFormat("code")) {
        nextSelection.toggleFormat("code");
      }
      return true;
    },
    COMMAND_PRIORITY_HIGH,
  );
}

/** Lets arrow keys leave code blocks and inline-code boundaries. */
export function registerCodeBlockArrowNavigation(editor: LexicalEditor) {
  const unregisterUp = registerVerticalArrowCommand(editor, "up");
  const unregisterDown = registerVerticalArrowCommand(editor, "down");
  const unregisterInlineRight = registerInlineCodeRightArrowCommand(editor);

  return () => {
    unregisterUp();
    unregisterDown();
    unregisterInlineRight();
  };
}
