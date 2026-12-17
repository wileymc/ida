import { describe, expect, it } from "bun:test";
import { Window } from "happy-dom";
import { $generateNodesFromDOM } from "@lexical/html";
import { $createParagraphNode, $getRoot, createEditor } from "lexical";
import { editorNodes, isLikelyMarkdown, markdownToHtml } from "../src/components/notes/lexicalConfig";

function pasteMarkdown(markdown: string) {
  const dom = new Window().document;
  dom.body.innerHTML = markdownToHtml(markdown);
  const editor = createEditor({ nodes: editorNodes, onError: (error) => { throw error; } });
  editor.update(() => {
    const paragraph = $createParagraphNode();
    $getRoot().append(paragraph);
    paragraph.select().insertNodes($generateNodesFromDOM(editor, dom as unknown as Document));
  }, { discrete: true });
  return editor.getEditorState().toJSON().root.children;
}

describe("pasting checklist Markdown into notes", () => {
  it("preserves task states, multiline labels, formatting, and adjacent list types", () => {
    const markdown = [
      "- A bullet",
      "- [ ] **Review**",
      "  the proposal",
      "* [x] Sent",
      "+ [X] Filed",
      "1. Numbered",
    ].join("\r\n");
    expect(isLikelyMarkdown(markdown)).toBe(true);
    expect(pasteMarkdown(markdown)).toMatchObject([
      { listType: "bullet", children: [{ children: [{ text: "A bullet" }] }] },
      { listType: "check", children: [
        { checked: false, children: [{ text: "Review", format: 1 }, { type: "linebreak" }, { text: "the proposal" }] },
        { checked: true, children: [{ text: "Sent" }] },
        { checked: true, children: [{ text: "Filed" }] },
      ] },
      { listType: "number", children: [{ children: [{ text: "Numbered" }] }] },
    ]);
  });

  it("recognizes bare markers and keeps nested tasks under their parent", () => {
    const markdown = "[ ] Parent\n  [x] Child";
    expect(isLikelyMarkdown(markdown)).toBe(true);
    expect(pasteMarkdown(markdown)).toMatchObject([
      { listType: "check", children: [
        { checked: false, children: [{ text: "Parent" }] },
        { children: [{ listType: "check", children: [{ checked: true, children: [{ text: "Child" }] }] }] },
      ] },
    ]);
  });

  it("keeps literal task markers in code and inline prose", () => {
    expect(pasteMarkdown("```\n- [x] example\n```")).toMatchObject([
      { type: "code", children: [{ text: "- [x] example" }] },
    ]);
    expect(isLikelyMarkdown("See [x] in the text")).toBe(false);
    expect(isLikelyMarkdown("[x]ylophone")).toBe(false);
  });
});
