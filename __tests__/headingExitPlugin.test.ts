import { describe, expect, it } from "bun:test";
import { $createTextNode, $getRoot, KEY_ENTER_COMMAND, createEditor } from "lexical";
import { $createHeadingNode, HeadingNode, registerRichText } from "@lexical/rich-text";
import { registerHeadingExit } from "../src/components/notes/HeadingExitPlugin";

function createHeadingEditor() {
  const editor = createEditor({
    namespace: "heading-exit-test",
    nodes: [HeadingNode],
    onError: (error) => {
      throw error;
    },
  });

  registerRichText(editor);
  registerHeadingExit(editor);

  editor.update(
    () => {
      const heading = $createHeadingNode("h3");
      const text = $createTextNode("Heading");
      heading.append(text);
      $getRoot().append(heading);
      text.selectEnd();
    },
    { discrete: true },
  );

  return editor;
}

describe("HeadingExitPlugin", () => {
  it("creates a paragraph after an h3 when Enter is pressed", () => {
    const editor = createHeadingEditor();
    let prevented = false;

    editor.update(
      () => {
        editor.dispatchCommand(KEY_ENTER_COMMAND, {
          shiftKey: false,
          preventDefault: () => {
            prevented = true;
          },
        } as KeyboardEvent);
      },
      { discrete: true },
    );

    const children = editor.getEditorState().toJSON().root.children;
    expect(prevented).toBe(true);
    expect(children.map((node) => node.type)).toEqual(["heading", "paragraph"]);
    expect(children[0]).toMatchObject({ type: "heading", tag: "h3" });
  });

  it("leaves Shift+Enter available for a soft line break", () => {
    const editor = createHeadingEditor();

    editor.update(
      () => {
        editor.dispatchCommand(KEY_ENTER_COMMAND, {
          shiftKey: true,
          preventDefault: () => {},
        } as KeyboardEvent);
      },
      { discrete: true },
    );

    const children = editor.getEditorState().toJSON().root.children;
    expect(children).toHaveLength(1);
    expect(children[0]).toMatchObject({
      type: "heading",
      tag: "h3",
      children: [{ type: "text", text: "Heading" }, { type: "linebreak" }],
    });
  });
});
