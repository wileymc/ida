import { afterEach, describe, expect, it, mock } from "bun:test";
import { Window } from "happy-dom";
import type { LexicalEditor } from "lexical";

const win = new Window({ url: "http://localhost" });
for (const key of [
  "window", "document", "navigator", "HTMLElement", "Element", "Node", "Text",
  "MutationObserver", "DOMParser", "getComputedStyle", "requestAnimationFrame",
  "cancelAnimationFrame",
]) {
  Object.defineProperty(globalThis, key, {
    configurable: true,
    value: key === "window" ? win : (win as any)[key],
  });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const saves: { id: string; content: string }[] = [];
mock.module("../../src/lib/platform", () => ({
  normalizeId: (id: string | number | null | undefined) => id == null ? null : String(id),
  invoke: async (command: string, args: { id: string; content: string }) => {
    if (command !== "update_talk_track_content") throw new Error(`Unexpected command: ${command}`);
    saves.push(args);
  },
  listen: async () => () => {},
  openUrl: async () => {},
  writeClipboardText: async () => {},
}));
mock.module("../../src/components/IconPicker", () => ({ IconPicker: () => null }));
mock.module("../../src/components/PresenceAvatars", () => ({ PresenceAvatars: () => null }));
mock.module("../../src/utils/syncLogger", () => ({
  createSyncLogger: () => ({ debug() {}, info() {}, warn() {}, error() {} }),
}));

const { act, useEffect, StrictMode } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useLexicalComposerContext } = await import("@lexical/react/LexicalComposerContext");
const { $getRoot, $createParagraphNode, $createTextNode, createEditor } = await import("lexical");
const { $createListItemNode, $createListNode } = await import("@lexical/list");

let editor: LexicalEditor;
function CaptureEditor() {
  const [instance] = useLexicalComposerContext();
  useEffect(() => { editor = instance; }, [instance]);
  return null;
}
// Keep the real shared editor and core plugin stack, replacing only unrelated
// presence/toolbar UI. All content loads, edits and saves use TalkTracksPage.
mock.module("../../src/components/notes/EditorCollaborationPresencePlugin", () => ({
  EditorCollaborationPresencePlugin: CaptureEditor,
}));
mock.module("../../src/components/notes/FloatingToolbarPlugin", () => ({
  FloatingToolbarPlugin: () => null,
}));
const { TalkTracksPage } = await import("../../src/components/TalkTracksPage");

function content(text: string) {
  const instance = createEditor();
  instance.update(() => {
    $getRoot().append($createParagraphNode().append($createTextNode(text)));
  }, { discrete: true });
  return JSON.stringify(instance.getEditorState().toJSON());
}
const track = (id: string, body: string) => ({
  id, title: id, content: body, icon: null, sort_order: 0, created_at: 1, updated_at: 1,
});
let root: ReturnType<typeof createRoot> | null = null;
let container: HTMLElement;

async function render(id: string | null, tracks: ReturnType<typeof track>[]) {
  if (!root) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  }
  await act(async () => {
    const page = <TalkTracksPage activeTalkTrackId={id} talkTracks={tracks} />;
    root!.render(process.env.IDA_TEST_STRICT_MODE === "1" ? <StrictMode>{page}</StrictMode> : page);
  });
}
async function edit(text: string) {
  await act(async () => {
    editor.update(() => {
      $getRoot().clear().append($createParagraphNode().append($createTextNode(text)));
    }, { discrete: true });
  });
}
async function unmount() {
  await act(async () => { root?.unmount(); root = null; });
  container?.remove();
}
afterEach(async () => { await unmount(); saves.length = 0; });

describe("talk track editor lifecycle", () => {
  for (const { key, nextText } of [
    { key: "Backspace", nextText: "Keep this bullet" },
    { key: "Delete", nextText: "Keep this bullet" },
    { key: "Delete", nextText: "" },
  ]) {
    it(`exits an empty ${nextText ? "first" : "only"} bullet with ${key}`, async () => {
      await render("a", [track("a", "")]);
      const editable = editor.getRootElement()!;

      await act(async () => {
        editable.focus();
        editor.update(() => {
          const emptyBullet = $createListItemNode();
          const list = $createListNode("bullet").append(emptyBullet);
          if (nextText) {
            list.append($createListItemNode().append($createTextNode(nextText)));
          }
          $getRoot().clear().append(list);
          emptyBullet.selectStart();
        }, { discrete: true });
      });

      await act(async () => {
        editable.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      });

      const children = editor.getEditorState().toJSON().root.children;
      expect(children).toHaveLength(nextText ? 2 : 1);
      expect(children[0]).toMatchObject({ type: "paragraph", children: [] });
      if (nextText) {
        expect(children[1]).toMatchObject({
          type: "list",
          children: [{ type: "listitem", children: [{ text: nextText }] }],
        });
      }
    });
  }

  it("shows existing stored content without writing it back", async () => {
    await render("a", [track("a", content("Stored body"))]);
    expect(container.textContent).toContain("Stored body");
    await unmount();
    expect(saves).toHaveLength(0);
  });

  it("hydrates when the list arrives asynchronously", async () => {
    await render("a", []);
    await render("a", [track("a", content("Stored body"))]);
    expect(container.textContent).toContain("Stored body");
    await unmount();
    expect(saves).toHaveLength(0);
  });

  it("saves a paste immediately after opening a fresh track", async () => {
    await render("a", [track("a", "")]);
    await edit("Fresh paste");
    await unmount();
    expect(saves).toHaveLength(1);
    expect(saves[0].content).toContain("Fresh paste");
  });

  it("preserves a fresh draft across a temporary missing list entry", async () => {
    await render("a", [track("a", "")]);
    // Exercise the old remount failure independently of the initial-input bug.
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 120)); });
    await edit("Fresh");
    await edit("Fresh paste");
    await render("a", []);
    await render("a", [track("a", content("Fresh paste"))]);
    expect(container.textContent).toContain("Fresh paste");
    await unmount();
    expect(saves.length).toBeGreaterThan(0);
    expect(saves.every(save => save.id === "a" && save.content.includes("Fresh paste"))).toBe(true);
  });

  it("keeps the same focused editor throughout repeated list refresh gaps", async () => {
    await render("a", [track("a", "")]);
    await edit("Draft in progress");
    const originalEditor = editor;
    const editable = container.querySelector<HTMLElement>(".notes-content-editable")!;
    await act(async () => { editable.focus(); });
    expect(document.activeElement === editable).toBe(true);
    const originalState = editor.getEditorState();

    for (let refresh = 0; refresh < 3; refresh++) {
      await render("a", [track("b", content("Another track"))]);
      expect(container.textContent).not.toContain("No talk track selected");
      expect(container.querySelector(".notes-content-editable") === editable).toBe(true);
      expect(document.activeElement === editable).toBe(true);
      expect(editor === originalEditor).toBe(true);
      expect(editor.getEditorState() === originalState).toBe(true);
      await render("a", [track("a", "")]);
      expect(document.activeElement === editable).toBe(true);
      expect(editor.getEditorState() === originalState).toBe(true);
    }
    await edit("Draft in progress, continued");
    await unmount();
    expect(saves.at(-1)?.content).toContain("Draft in progress, continued");
  });

  it("preserves the title input and its selection during a refresh gap", async () => {
    await render("a", [track("a", content("Body"))]);
    const input = container.querySelector<HTMLInputElement>(".talk-tracks-page__title-input")!;
    await act(async () => { input.focus(); input.setSelectionRange(1, 1); });
    await render("a", []);
    expect(container.querySelector(".talk-tracks-page__title-input") === input).toBe(true);
    expect(document.activeElement === input).toBe(true);
    expect(input.value).toBe("a");
    expect(input.selectionStart).toBe(1);
    await render("a", [track("a", content("Body"))]);
    expect(document.activeElement === input).toBe(true);
  });

  it("does not reuse an open document after navigating to a missing track or the index", async () => {
    await render("a", [track("a", content("First body"))]);
    await render("missing", []);
    expect(container.textContent).toContain("No talk track selected");
    expect(container.textContent).not.toContain("First body");
    await render("a", []);
    expect(container.textContent).toContain("No talk track selected");
    await render("a", [track("a", content("First body"))]);
    await render(null, []);
    await render("a", []);
    expect(container.textContent).toContain("No talk track selected");
    expect(container.textContent).not.toContain("First body");
  });

  it("switches between documents without saving hydration", async () => {
    const tracks = [track("a", content("First body")), track("b", content("Second body"))];
    await render("a", tracks);
    await render("b", tracks);
    expect(container.textContent).toContain("Second body");
    await unmount();
    expect(saves).toHaveLength(0);
  });

  it("keeps an intentional clear when the editor remounts", async () => {
    const tracks = [track("a", content("Stored body"))];
    await render("a", tracks);
    await edit("");
    await render("a", []);
    await render("a", tracks);
    expect(container.textContent).not.toContain("Stored body");
    await unmount();
    expect(saves.length).toBeGreaterThan(0);
    expect(saves.every(save => !save.content.includes("Stored body"))).toBe(true);
  });

  it("keeps the draft through title updates and stale content echoes", async () => {
    await render("a", [track("a", "")]);
    await edit("Local draft");
    await render("a", [{ ...track("a", ""), title: "Renamed" }]);
    expect(container.textContent).toContain("Local draft");
    await unmount();
    expect(saves.length).toBeGreaterThan(0);
    expect(saves.every(save => save.content.includes("Local draft"))).toBe(true);
  });

  it("flushes the previous track draft to its own ID when switching", async () => {
    const tracks = [track("a", ""), track("b", content("Second body"))];
    await render("a", tracks);
    await edit("First track draft");
    await render("b", tracks);
    expect(container.textContent).toContain("Second body");
    await unmount();
    expect(saves).toHaveLength(1);
    expect(saves[0].id).toBe("a");
    expect(saves[0].content).toContain("First track draft");
  });

  it("does not save a blank after a failed load", async () => {
    await render("a", [track("a", content("Stored body"))]);
    await render("a", [track("a", "invalid JSON")]);
    expect(container.textContent).toContain("Stored body");
    await unmount();
    expect(saves).toHaveLength(0);
  });

  it("does not save normalized legacy rich text as an edit", async () => {
    const stored = JSON.parse(content("Older serialized body"));
    delete stored.root.children[0].textFormat;
    delete stored.root.children[0].textStyle;
    await render("a", [track("a", JSON.stringify(stored))]);
    await act(async () => {
      editor.update(() => { $getRoot().markDirty(); }, { discrete: true });
    });
    await unmount();
    expect(saves).toHaveLength(0);
  });
});
