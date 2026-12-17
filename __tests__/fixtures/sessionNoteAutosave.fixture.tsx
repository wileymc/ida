import { afterEach, describe, expect, it, mock } from "bun:test";
import { Window } from "happy-dom";

const testWindow = new Window({ url: "http://localhost" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Text", "MutationObserver", "DOMParser", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame", "CustomEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? testWindow : (testWindow as any)[key] });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

type SavedNote = { sessionId: string; content: string; noteId: string | null };
const saves: SavedNote[] = [];
let storedNote: { id: string; content: string } | null = null;
let saveBarrier: Promise<void> | null = null;
const platform = await import("../../src/lib/platform");
mock.module("../../src/lib/platform", () => ({
  ...platform,
  invoke: async (command: string, args: SavedNote) => {
    if (command === "get_session_note") return storedNote;
    if (command === "save_session_note") {
      saves.push(args);
      await saveBarrier;
      storedNote = { id: args.noteId ?? "new-note", content: args.content };
      return storedNote.id;
    }
    throw new Error(`Unexpected command: ${command}`);
  },
  listen: async () => () => {},
}));
mock.module("../../src/utils/syncLogger", () => ({ createSyncLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));

const { act, useEffect, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { LexicalComposer } = await import("@lexical/react/LexicalComposer");
const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
const { RichTextPlugin } = await import("@lexical/react/LexicalRichTextPlugin");
const { ContentEditable } = await import("@lexical/react/LexicalContentEditable");
const { LexicalErrorBoundary } = await import("@lexical/react/LexicalErrorBoundary");
const { $getRoot, $createParagraphNode, $createTextNode, $getSelection, $isRangeSelection, createEditor } = await import("lexical");

// Keep the real session persistence plugin and Lexical lifecycle, excluding unrelated UI.
mock.module("../../src/components/notes/SharedLexicalMarkdownEditor", () => ({
  SharedLexicalMarkdownEditor: ({ initialConfig, afterSharedPlugins }: any) => (
    <LexicalComposer initialConfig={initialConfig}>
      <RichTextPlugin contentEditable={<ContentEditable />} ErrorBoundary={LexicalErrorBoundary} />
      <CaptureEditor />
      {afterSharedPlugins}
    </LexicalComposer>
  ),
}));
const { NotesEditor } = await import("../../src/components/NotesEditor");
let editor: import("lexical").LexicalEditor;
let unmount: (() => Promise<void>) | null = null;
function CaptureEditor() {
  const [instance] = useLexicalComposerContext();
  useEffect(() => { editor = instance; }, [instance]);
  return null;
}
function serialize(text: string) {
  const instance = createEditor({ onError: error => { throw error; } });
  instance.update(() => { $getRoot().append($createParagraphNode().append($createTextNode(text))); }, { discrete: true });
  return JSON.stringify(instance.getEditorState().toJSON());
}
async function mount() {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(<StrictMode><NotesEditor sessionId="session" initialSessionNote={storedNote} /></StrictMode>);
  });
  await wait(70);
  unmount = async () => {
    await act(async () => { root.unmount(); await Promise.resolve(); });
    container.remove();
    unmount = null;
  };
}
async function start(existing = true) {
  saves.length = 0;
  saveBarrier = null;
  storedNote = existing ? { id: "note", content: serialize("Original session notes") } : null;
  await mount();
}
async function wait(ms = 400) {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
}
async function edit(text: string | null) {
  await act(async () => {
    window.dispatchEvent(new CustomEvent("notes-editor-explicit-user-edit"));
    editor.update(() => {
      if (text === null) {
        $getRoot().selectStart();
        const selection = $getSelection();
        const lastText = $getRoot().getLastDescendant();
        if ($isRangeSelection(selection) && lastText) {
          selection.focus.set(lastText.getKey(), lastText.getTextContentSize(), "text");
          selection.removeText();
        }
      } else {
        $getRoot().clear().append($createParagraphNode().append($createTextNode(text)));
      }
    }, { discrete: true });
  });
}
function textContent() {
  return editor.getEditorState().read(() => $getRoot().getTextContent());
}
afterEach(async () => { await unmount?.(); });

describe("session note autosave lifecycle", () => {
  it("keeps select-all deletion after leaving before autosave and reopening", async () => {
    await start();
    await edit(null);
    expect(textContent()).toBe("");
    await unmount!();
    expect(editor.getRootElement()).toBeNull();
    expect(saves).toHaveLength(1);
    expect(saves[0].noteId).toBe("note");
    await mount();
    expect(textContent()).toBe("");
  });

  it("force-saves an intentional clear before navigating", async () => {
    await start();
    await edit(null);
    await act(async () => { window.dispatchEvent(new CustomEvent("force-save-notes")); });
    expect(saves).toHaveLength(1);
    await unmount!();
    await mount();
    expect(textContent()).toBe("");
  });

  it("saves an empty existing note after the debounce", async () => {
    await start();
    await edit(null);
    await wait();
    expect(saves).toHaveLength(1);
    await unmount!();
    expect(saves).toHaveLength(1);
    await mount();
    expect(textContent()).toBe("");
  });

  it("preserves the captured nonempty edit when Lexical detaches", async () => {
    await start();
    await edit("Last edit before leaving");
    await unmount!();
    expect(saves).toHaveLength(1);
    await mount();
    expect(textContent()).toBe("Last edit before leaving");
  });

  it("does not save hydration or an untouched new note", async () => {
    await start();
    await unmount!();
    expect(saves).toHaveLength(0);
    await start(false);
    await edit("");
    await act(async () => { window.dispatchEvent(new CustomEvent("force-save-notes")); });
    await unmount!();
    expect(saves).toHaveLength(0);
  });

  it("keeps a deletion made while a force-save is in flight", async () => {
    await start();
    let release!: () => void;
    saveBarrier = new Promise<void>(resolve => { release = resolve; });
    await edit("Edit being saved");
    await act(async () => { window.dispatchEvent(new CustomEvent("force-save-notes")); });
    await edit(null);
    await act(async () => { release(); await Promise.resolve(); });
    await unmount!();
    expect(saves).toHaveLength(2);
    await mount();
    expect(textContent()).toBe("");
  });
});
