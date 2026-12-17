import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { openUrl } from "../../lib/platform";

// Handles link activation in the editor and always routes it through the system browser.
export function LinkClickPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const editorElement = editor.getRootElement();
    if (!editorElement) return;

    let isMetaPressed = false;

    const updateLinkCursors = (pressed: boolean) => {
      editorElement.querySelectorAll("a.notes-link").forEach((link) => {
        link.classList.toggle("cmd-clickable", pressed);
      });
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey && !isMetaPressed) {
        isMetaPressed = true;
        updateLinkCursors(true);
      }
    };

    const handleKeyUp = (event: KeyboardEvent) => {
      if (!event.metaKey && isMetaPressed) {
        isMetaPressed = false;
        updateLinkCursors(false);
      }
    };

    const handleLinkClick = (event: MouseEvent) => {
      const link = (event.target as HTMLElement)?.closest("a");
      if (!link || !editorElement.contains(link)) return;

      const url = link.getAttribute("href");
      if (!url) return;

      event.preventDefault();

      if (event.metaKey || event.ctrlKey || event.button === 1) {
        event.stopPropagation();
        event.stopImmediatePropagation();

        openUrl(url).catch(() => {
          window.open(url, "_blank", "noopener,noreferrer");
        });
      }
    };

    window.addEventListener("keydown", handleKeyDown, true);
    window.addEventListener("keyup", handleKeyUp, true);
    editorElement.addEventListener("click", handleLinkClick, true);
    editorElement.addEventListener("auxclick", handleLinkClick, true);

    return () => {
      window.removeEventListener("keydown", handleKeyDown, true);
      window.removeEventListener("keyup", handleKeyUp, true);
      editorElement.removeEventListener("click", handleLinkClick, true);
      editorElement.removeEventListener("auxclick", handleLinkClick, true);
      updateLinkCursors(false);
    };
  }, [editor]);

  return null;
}
