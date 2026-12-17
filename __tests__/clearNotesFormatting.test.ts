import { describe, expect, it } from "bun:test";
import { $createParagraphNode, $createTextNode, $getRoot, $getSelection, createEditor } from "lexical";
import { $createLinkNode, LinkNode } from "@lexical/link";
import { $createListItemNode, $createListNode, ListItemNode, ListNode } from "@lexical/list";
import { $createHeadingNode, $createQuoteNode, HeadingNode, QuoteNode } from "@lexical/rich-text";
import { $createCodeNode, CodeNode } from "@lexical/code";
import { $clearFormatting } from "../src/components/notes/clearFormatting";

function createTestEditor() {
  return createEditor({
    namespace: "clear-notes-formatting-test",
    nodes: [LinkNode, ListNode, ListItemNode, HeadingNode, QuoteNode, CodeNode],
    onError: (error) => { throw error; },
  });
}

describe("clear notes formatting", () => {
  it("clears only the selected part of styled linked text", () => {
    const editor = createTestEditor();
    editor.update(() => {
      const text = $createTextNode("before selected after").setFormat("bold").setStyle("color: red;");
      $getRoot().append($createParagraphNode().append($createLinkNode("https://example.com").append(text)));
      text.select(7, 15);
      $clearFormatting();
      expect($getSelection()?.getTextContent()).toBe("selected");
    }, { discrete: true });

    editor.getEditorState().read(() => {
      expect($getRoot().getTextContent()).toBe("before selected after");
      const paragraph = $getRoot().getFirstChildOrThrow();
      expect(paragraph.exportJSON()).toMatchObject({
        type: "paragraph", format: "", indent: 0,
      });
      const children = (paragraph as ReturnType<typeof $createParagraphNode>).getChildren();
      expect(children.map((node) => node.getType())).toEqual(["link", "text", "link"]);
      expect(children[1].exportJSON()).toMatchObject({ text: "selected", format: 0, style: "" });
      for (const link of [children[0], children[2]]) {
        expect((link as LinkNode).getFirstChildOrThrow().exportJSON()).toMatchObject({ format: 1, style: "color: red;" });
      }
    });
  });

  it("removes a selected list item's bullets without changing adjacent items", () => {
    const editor = createTestEditor();
    editor.update(() => {
      const selected = $createTextNode("selected").setFormat("italic");
      $getRoot().append($createListNode("bullet").append(
        $createListItemNode().append($createTextNode("before")),
        $createListItemNode().append(selected),
        $createListItemNode().append($createTextNode("after")),
      ));
      selected.select(0, 8);
      $clearFormatting();
    }, { discrete: true });
    const children = editor.getEditorState().toJSON().root.children;
    expect(children.map((node) => node.type)).toEqual(["list", "paragraph", "list"]);
    expect(children[1]).toMatchObject({ children: [{ text: "selected", format: 0 }] });
  });

  it("resets headings, quotes, code, alignment, and indentation while retaining text", () => {
    const editor = createTestEditor();
    editor.update(() => {
      const headingText = $createTextNode("Heading").setFormat("underline");
      const quoteText = $createTextNode("Quote").setFormat("strikethrough");
      const codeText = $createTextNode("Code");
      $getRoot().append(
        $createHeadingNode("h2").setFormat("center").setIndent(2).append(headingText),
        $createQuoteNode().append(quoteText),
        $createCodeNode().append(codeText),
      );
      const selection = headingText.select(0, 0);
      selection.focus.set(codeText.getKey(), 4, "text");
      $clearFormatting();
    }, { discrete: true });
    const children = editor.getEditorState().toJSON().root.children;
    expect(children).toHaveLength(3);
    for (const [index, text] of ["Heading", "Quote", "Code"].entries()) {
      expect(children[index]).toMatchObject({
        type: "paragraph", format: "", indent: 0,
        children: [{ text, format: 0, style: "" }],
      });
    }
  });
});
