import { describe, expect, test } from "bun:test";
import {
  $createLineBreakNode,
  $getRoot,
  $getSelection,
  createEditor,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
} from "lexical";
import {
  $createCodeHighlightNode,
  $createCodeNode,
  CodeHighlightNode,
  CodeNode,
} from "@lexical/code";
import { registerCodeBlockArrowNavigation } from "../src/components/notes/codeBlockNavigation";

function createArrowEvent(overrides: Partial<KeyboardEvent> = {}) {
  let prevented = false;
  const event = {
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    preventDefault: () => {
      prevented = true;
    },
    ...overrides,
  } as KeyboardEvent;

  return { event, wasPrevented: () => prevented };
}

function createTestEditor() {
  const editor = createEditor({
    namespace: "code-block-arrow-navigation-test",
    nodes: [CodeNode, CodeHighlightNode],
    onError: (error) => {
      throw error;
    },
  });
  registerCodeBlockArrowNavigation(editor);
  return editor;
}

describe("code block arrow navigation", () => {
  test("ArrowDown exits a single-line block from any caret position", () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        const code = $createCodeNode("plain");
        const content = $createCodeHighlightNode("one line");
        code.append(content);
        $getRoot().append(code);
        content.select(3, 3);
      },
      { discrete: true },
    );

    const arrow = createArrowEvent();
    let handled = false;
    editor.update(
      () => {
        handled = editor.dispatchCommand(KEY_ARROW_DOWN_COMMAND, arrow.event);
      },
      { discrete: true },
    );

    expect(handled).toBe(true);
    expect(arrow.wasPrevented()).toBe(true);
    editor.getEditorState().read(() => {
      expect($getRoot().getChildren().map((node) => node.getType())).toEqual([
        "code",
        "paragraph",
      ]);
      expect($getSelection()?.getNodes()[0]?.getType()).toBe("paragraph");
    });
  });

  test("ArrowUp exits a single-line block from any caret position", () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        const code = $createCodeNode("plain");
        const content = $createCodeHighlightNode("one line");
        code.append(content);
        $getRoot().append(code);
        content.select(5, 5);
      },
      { discrete: true },
    );

    const arrow = createArrowEvent();
    editor.update(
      () => {
        editor.dispatchCommand(KEY_ARROW_UP_COMMAND, arrow.event);
      },
      { discrete: true },
    );

    expect(arrow.wasPrevented()).toBe(true);
    editor.getEditorState().read(() => {
      expect($getRoot().getChildren().map((node) => node.getType())).toEqual([
        "paragraph",
        "code",
      ]);
      expect($getSelection()?.getNodes()[0]?.getType()).toBe("paragraph");
    });
  });

  test("keeps vertical arrows inside a multiline block when another line exists", () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        const code = $createCodeNode("plain");
        const firstLine = $createCodeHighlightNode("first");
        const lastLine = $createCodeHighlightNode("last");
        code.append(firstLine, $createLineBreakNode(), lastLine);
        $getRoot().append(code);
        firstLine.select(2, 2);
      },
      { discrete: true },
    );

    const down = createArrowEvent();
    let downHandled = true;
    editor.update(
      () => {
        downHandled = editor.dispatchCommand(KEY_ARROW_DOWN_COMMAND, down.event);
      },
      { discrete: true },
    );

    expect(downHandled).toBe(false);
    expect(down.wasPrevented()).toBe(false);

    editor.update(
      () => {
        const code = $getRoot().getFirstChildOrThrow() as CodeNode;
        code.getLastChildOrThrow().select(2, 2);
      },
      { discrete: true },
    );
    const up = createArrowEvent();
    let upHandled = true;
    editor.update(
      () => {
        upHandled = editor.dispatchCommand(KEY_ARROW_UP_COMMAND, up.event);
      },
      { discrete: true },
    );

    expect(upHandled).toBe(false);
    expect(up.wasPrevented()).toBe(false);
    editor.getEditorState().read(() => {
      expect($getRoot().getChildrenSize()).toBe(1);
    });
  });

  test("leaves modified arrow shortcuts to Lexical and the browser", () => {
    const editor = createTestEditor();
    editor.update(
      () => {
        const code = $createCodeNode("plain");
        const content = $createCodeHighlightNode("one line");
        code.append(content);
        $getRoot().append(code);
        content.select(3, 3);
      },
      { discrete: true },
    );

    const arrow = createArrowEvent({ altKey: true });
    let handled = true;
    editor.update(
      () => {
        handled = editor.dispatchCommand(KEY_ARROW_DOWN_COMMAND, arrow.event);
      },
      { discrete: true },
    );

    expect(handled).toBe(false);
    expect(arrow.wasPrevented()).toBe(false);
  });
});
