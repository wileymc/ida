import { afterEach, describe, expect, it, mock } from "bun:test";
import { Window } from "happy-dom";

const testWindow = new Window({ url: "http://localhost" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Text", "MutationObserver", "DOMParser", "getComputedStyle", "requestAnimationFrame", "cancelAnimationFrame"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? testWindow : (testWindow as any)[key] });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

let saveBarrier: Promise<void> | null = null;
const saves: { content: string; noteId: string; title: string | null }[] = [];
const platform = await import("../../src/lib/platform");
mock.module("../../src/lib/platform", () => ({
  ...platform,
  invoke: async (command: string, args: any) => {
    if (command === "save_account_note") { saves.push(args); await saveBarrier; return args.noteId ?? "new-note"; }
    throw new Error(`Unexpected command: ${command}`);
  },
  listen: async () => () => {},
  saveDialog: async () => null,
}));
// Avoid loading unrelated account page UI in this editor integration test.
mock.module("../../src/components/NotesEditor", () => ({ NotesEditor: () => null, TabIndentPlugin: () => null, ListExitPlugin: () => null }));
mock.module("../../src/components/notes/SharedLexicalMarkdownEditor", () => ({ SharedLexicalMarkdownEditor: () => null }));
mock.module("../../src/utils/syncLogger", () => ({ createSyncLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }) }));

const { act, useEffect, useState, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { LexicalComposer } = await import("@lexical/react/LexicalComposer");
const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
const { RichTextPlugin } = await import("@lexical/react/LexicalRichTextPlugin");
const { ContentEditable } = await import("@lexical/react/LexicalContentEditable");
const { LexicalErrorBoundary } = await import("@lexical/react/LexicalErrorBoundary");
const { $getRoot, $createParagraphNode, $createTextNode } = await import("lexical");
const { AccountNotePlugin } = await import("../../src/components/AccountNoteEditor");
const { queryKeys } = await import("../../src/lib/queryClient");

let editor: import("lexical").LexicalEditor;
let updateRemote: (content: string) => Promise<void>;
let unmount: (() => Promise<void>) | null = null;
const refetch = async () => {};
function CaptureEditor() {
  const [instance] = useLexicalComposerContext();
  useEffect(() => { editor = instance; }, [instance]);
  return null;
}
function Harness({ content }: { content: string }) {
  const [noteId, setNoteId] = useState<string | null>(null);
  return <LexicalComposer initialConfig={{ namespace: "test-account-note", onError: (error) => { throw error; } }}>
    <RichTextPlugin contentEditable={<ContentEditable />} ErrorBoundary={LexicalErrorBoundary} />
    <CaptureEditor />
    <AccountNotePlugin accountId="account" noteId={noteId} onNoteIdChange={setNoteId}
      noteData={{ id: "note", content }} isQueryLoading={false} refetchNotes={refetch} />
  </LexicalComposer>;
}
async function mount(content = "Remote discovery notes") {
  saves.length = 0;
  saveBarrier = null;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  client.setQueryData(queryKeys.accounts.notes("account"), [{ id: "note", content, title: "Discovery" }]);
  updateRemote = async (value) => { await act(async () => { root.render(<StrictMode><QueryClientProvider client={client}><Harness content={value} /></QueryClientProvider></StrictMode>); }); };
  await updateRemote(content);
  unmount = async () => {
    await act(async () => { root.unmount(); await Promise.resolve(); });
    container.remove(); client.clear(); unmount = null;
  };
}
async function edit(text: string) {
  await act(async () => {
    editor.update(() => { $getRoot().clear().append($createParagraphNode().append($createTextNode(text))); }, { discrete: true });
  });
}
afterEach(async () => { await unmount?.(); });

describe("account note autosave lifecycle", () => {
  it("does not write back a remotely hydrated note when the page closes", async () => {
    await mount();
    await updateRemote("A second remote edit");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    await unmount!();
    expect(saves).toHaveLength(0);
  });

  it("does not overwrite a remote note if its editor state cannot be loaded", async () => {
    await mount();
    await updateRemote('{"root":{"children":[],"direction":null,"format":"","indent":0,"type":"root","version":1}}');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    await unmount!();
    expect(saves).toHaveLength(0);
  });

  it("flushes the actual pending edit when Lexical is detached before the debounce", async () => {
    await mount();
    await edit("Keep this last edit");
    await unmount!();
    expect(editor.getRootElement()).toBeNull();
    expect(saves).toHaveLength(1);
    expect(saves[0].content).toContain("Keep this last edit");
    expect(saves[0].noteId).toBe("note");
    expect(saves[0].title).toBe("Discovery");
  });

  it("still saves an intentional clear of an existing note", async () => {
    await mount();
    await edit("");
    await unmount!();
    expect(saves).toHaveLength(1);
    expect(saves[0].content).not.toContain("Remote discovery notes");
  });

  it("keeps a newer pending edit when an earlier save completes", async () => {
    await mount();
    let release!: () => void;
    saveBarrier = new Promise<void>(resolve => { release = resolve; });
    await edit("First edit");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 350)); });
    await edit("Newer edit still awaiting debounce");
    await act(async () => { release(); await Promise.resolve(); });
    await unmount!();
    expect(saves).toHaveLength(2);
    expect(saves[1].content).toContain("Newer edit still awaiting debounce");
  });

  it("saves typing after the debounce and does not save again on close", async () => {
    await mount();
    await edit("A durable edit");
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 400)); });
    expect(saves).toHaveLength(1);
    await unmount!();
    expect(saves).toHaveLength(1);
    expect(saves[0].content).toContain("A durable edit");
  });
});
