/**
 * Shared Lexical editor plugin stack.
 * Used by NotesEditor, TalkTracksPage, and AccountNoteEditor
 * to avoid duplicating the common rich-text plugin setup.
 *
 * NOTE: Checklist, markdown-paste, and checklist-shortcut plugins live here
 * (not in NotesEditor) to avoid circular imports, since NotesEditor also
 * imports CoreEditorPlugins.
 */
import { useEffect, useState, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { ListPlugin } from "@lexical/react/LexicalListPlugin";
import { LinkPlugin } from "@lexical/react/LexicalLinkPlugin";
import { CheckListPlugin } from "@lexical/react/LexicalCheckListPlugin";
import { MarkdownShortcutPlugin } from "@lexical/react/LexicalMarkdownShortcutPlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { mergeRegister } from "@lexical/utils";
import {
  $getNodeByKey,
  $getRoot,
  $getSelection,
  $createParagraphNode,
  $isElementNode,
  $isRangeSelection,
  $isRootOrShadowRoot,
  $isParagraphNode,
  $createTextNode,
  COMMAND_PRIORITY_HIGH,
  COMMAND_PRIORITY_CRITICAL,
  INSERT_PARAGRAPH_COMMAND,
  KEY_BACKSPACE_COMMAND,
  KEY_DELETE_COMMAND,
  KEY_ENTER_COMMAND,
  LexicalNode,
  PASTE_COMMAND,
} from "lexical";
import { $generateNodesFromDOM } from "@lexical/html";
import {
  $createCodeNode,
  CodeNode,
  PrismTokenizer,
  registerCodeHighlighting,
} from "@lexical/code";
import { $toggleLink } from "@lexical/link";
import {
  registerCheckList,
  $createListItemNode,
  $createListNode,
  $isListItemNode,
  $isListNode,
} from "@lexical/list";
import {
  MARKDOWN_SHORTCUT_TRANSFORMERS,
  isLikelyMarkdown,
  markdownToHtml,
} from "./notes/lexicalConfig";
import { $createMermaidNode } from "./notes/MermaidNode";
import { ImagePasteDropPlugin } from "./notes/ImagePasteDropPlugin";
import { HeadingExitPlugin } from "./notes/HeadingExitPlugin";
import { registerCodeBlockArrowNavigation } from "./notes/codeBlockNavigation";
import { CopyButton } from "./CopyButton";

// ── Small plugins (moved here from NotesEditor to break circular dep) ──

/** Registers checklist transforms and commands with the editor. */
export function CheckListRegisterPlugin() {
  const [editor] = useLexicalComposerContext();
  useEffect(() => registerCheckList(editor), [editor]);
  return null;
}

const NOTES_CODE_TOKENIZER = {
  ...PrismTokenizer,
  // Lexical defaults unlabeled blocks to JavaScript. Plain text keeps an
  // unlabeled fence neutral while explicit languages still get highlighted.
  defaultLanguage: "plain",
};

/** Enables Prism-based tokenization for Lexical code blocks. */
export function CodeSyntaxHighlightPlugin() {
  const [editor] = useLexicalComposerContext();
  useEffect(() => registerCodeHighlighting(editor, NOTES_CODE_TOKENIZER), [editor]);
  return null;
}

/** Converts bullet items starting with "[ ] " or "[x] " into checklists. */
export function CheckListShortcutPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerTextContentListener((_textContent) => {
      editor.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;

        const anchorNode = selection.anchor.getNode();
        const listItemNode = anchorNode.getParent();

        if ($isListItemNode(listItemNode)) {
          const listNode = listItemNode.getParent();
          if (!$isListNode(listNode) || listNode.getListType() !== "bullet") return;

          const itemText = listItemNode.getTextContent();
          const uncheckedMatch = itemText.match(/^\[\s?\]\s*(.*)$/);
          const checkedMatch = itemText.match(/^\[x\]\s*(.*)$/i);

          if (uncheckedMatch || checkedMatch) {
            const isChecked = !!checkedMatch;
            const remainingText = (checkedMatch || uncheckedMatch)![1];

            listNode.setListType("check");
            listItemNode.setChecked(isChecked);
            listItemNode.clear();
            if (remainingText) {
              const textNode = $createTextNode(remainingText);
              listItemNode.append(textNode);
              textNode.selectEnd();
            } else {
              listItemNode.selectEnd();
            }
            return;
          }
        }

        // Handle markdown-style checklist in a paragraph ("- [ ] text")
        const topLevelNode = anchorNode.getTopLevelElementOrThrow();
        if (!$isParagraphNode(topLevelNode)) return;

        const paragraphText = topLevelNode.getTextContent();
        const paragraphMatch = paragraphText.match(/^\s*[-*+]\s+\[( |x|X)\]\s*(.*)$/);
        if (!paragraphMatch) return;

        const isChecked = paragraphMatch[1].toLowerCase() === "x";
        const remainingText = paragraphMatch[2];

        const listNode = $createListNode("check");
        const newListItemNode = $createListItemNode();
        newListItemNode.setChecked(isChecked);
        if (remainingText) {
          newListItemNode.append($createTextNode(remainingText));
        }
        listNode.append(newListItemNode);
        topLevelNode.replace(listNode);
        newListItemNode.selectEnd();
      });
    });
  }, [editor]);

  return null;
}

/**
 * Converts a triple-backtick paragraph into a code block after trailing whitespace
 * or when Enter is pressed.
 * Examples that trigger:
 * - "``` "
 * - "```mermaid "
 * - "```" + Enter
 * - "```python" + Enter
 */
export function TripleBacktickCodeShortcutPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const replaceFenceParagraph = () => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;

      const anchorNode = selection.anchor.getNode();
      const topLevelNode = anchorNode.getTopLevelElementOrThrow();
      if (!$isParagraphNode(topLevelNode)) return false;

      const fenceMatch = topLevelNode
        .getTextContent()
        .match(/^```([A-Za-z0-9_+-]+)?\s*$/);
      if (!fenceMatch) return false;

      const language = fenceMatch[1]?.toLowerCase();
      const codeNode = $createCodeNode(language);
      topLevelNode.replace(codeNode);
      codeNode.selectStart();
      return true;
    };

    const unregisterTextListener = editor.registerTextContentListener(() => {
      editor.update(() => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) return;
        const topLevelNode = selection.anchor.getNode().getTopLevelElementOrThrow();
        if (!$isParagraphNode(topLevelNode)) return;
        if (!/^```([A-Za-z0-9_+-]+)?\s+$/.test(topLevelNode.getTextContent())) return;
        replaceFenceParagraph();
      });
    });

    const unregisterEnterCommand = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event) => {
        if (!replaceFenceParagraph()) return false;
        event?.preventDefault();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    return () => {
      unregisterTextListener();
      unregisterEnterCommand();
    };
  }, [editor]);

  return null;
}

/** Lets arrow keys leave code blocks and inline-code boundaries. */
export function CodeBlockArrowNavigationPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => registerCodeBlockArrowNavigation(editor), [editor]);

  return null;
}

/** Intercepts paste and converts markdown text to rich text. */
export function MarkdownPastePlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerCommand(
      PASTE_COMMAND,
      (event: ClipboardEvent) => {
        const clipboardData = event.clipboardData;
        if (!clipboardData) return false;

        const textData = clipboardData.getData("text/plain");
        if (!textData || !textData.trim()) return false;

        const shouldParseMarkdown = isLikelyMarkdown(textData);
        if (!shouldParseMarkdown) {
          const htmlData = clipboardData.getData("text/html");
          if (htmlData && htmlData.trim().length > 0) return false;
          return false;
        }

        event.preventDefault();

        editor.update(() => {
          const html = markdownToHtml(textData);
          const parser = new DOMParser();
          const dom = parser.parseFromString(html, "text/html");
          const nodes = $generateNodesFromDOM(editor, dom);

          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.removeText();
            selection.insertNodes(nodes);
          } else {
            const root = $getRoot();
            for (const node of nodes) {
              root.append(node);
            }
          }
        });

        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );
  }, [editor]);

  return null;
}

/** Auto-linkifies pasted plain-text URLs and supports paste-over-selection linking. */
export function PlainUrlPasteLinkPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    return editor.registerCommand(
      PASTE_COMMAND,
      (event: ClipboardEvent) => {
        const clipboardData = event.clipboardData;
        if (!clipboardData) return false;

        const textData = clipboardData.getData("text/plain").trim();
        if (!textData) return false;

        // Only handle single-token plain text that looks like a URL.
        if (/\s/.test(textData)) return false;

        const resolvedUrl = normalizePastedUrl(textData);
        if (!resolvedUrl) return false;

        event.preventDefault();

        editor.update(() => {
          const selection = $getSelection();
          if (!$isRangeSelection(selection)) return;

          if (selection.isCollapsed()) {
            const textNode = $createTextNode(textData);
            selection.insertNodes([textNode]);
            textNode.select(0, textData.length);
            $toggleLink(resolvedUrl);
            textNode.selectEnd();
            return;
          }

          // If text is selected, convert that selection into a link target.
          $toggleLink(resolvedUrl);
        });

        return true;
      },
      COMMAND_PRIORITY_CRITICAL,
    );
  }, [editor]);

  return null;
}

function normalizePastedUrl(rawValue: string): string | null {
  let value = rawValue.trim();
  if (!value) return null;

  if (value.startsWith("<") && value.endsWith(">")) {
    value = value.slice(1, -1).trim();
  }

  value = value.replace(/[),.!?:;]+$/, "");
  if (!value) return null;

  if (value.startsWith("www.")) {
    return `https://${value}`;
  }

  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) {
    return `mailto:${value}`;
  }

  try {
    const parsed = new URL(value);
    const protocol = parsed.protocol.toLowerCase();
    if (protocol === "http:" || protocol === "https:" || protocol === "mailto:" || protocol === "tel:") {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

function isMermaidLanguage(language: string | null | undefined): boolean {
  const normalized = (language ?? "").trim().toLowerCase();
  return normalized === "mermaid" || normalized === "mmd" || normalized === "mermaide";
}

/**
 * Adds code-block actions without inserting nodes into Lexical's managed DOM.
 *
 * Lexical's reconciler strips any DOM nodes injected as siblings or children
 * of managed elements, so the actions are rendered via a React portal into a
 * container outside the editor DOM.
 */

interface CodeBlockInfo {
  key: string;
  content: string;
  isMermaid: boolean;
}

function CodeBlockActionButtons({
  nodeKey,
  codeDom,
  editor,
  portalContainer,
  isMermaid,
  content,
}: {
  nodeKey: string;
  codeDom: HTMLElement;
  editor: ReturnType<typeof useLexicalComposerContext>[0];
  portalContainer: HTMLElement;
  isMermaid: boolean;
  content: string;
}) {
  const [renderLabel, setRenderLabel] = useState("Render");
  const renderTimerRef = useRef<number>(0);

  const handleRender = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      e.stopPropagation();

      let definition = "";
      editor.getEditorState().read(() => {
        const node = $getNodeByKey(nodeKey);
        if (node instanceof CodeNode) {
          definition = node.getTextContent().trim();
        }
      });

      if (!definition) {
        setRenderLabel("Empty");
        if (renderTimerRef.current) clearTimeout(renderTimerRef.current);
        renderTimerRef.current = window.setTimeout(() => setRenderLabel("Render"), 1200);
        return;
      }

      editor.update(() => {
        const node = $getNodeByKey(nodeKey);
        if (!(node instanceof CodeNode)) return;

        // If the code block is currently selected, move selection before replace
        // to avoid Lexical error #19 (selection lost on removed node).
        const nextSibling = node.getNextSibling();
        if (nextSibling && $isParagraphNode(nextSibling)) {
          nextSibling.selectStart();
        } else {
          const paragraph = $createParagraphNode();
          node.insertAfter(paragraph);
          paragraph.selectStart();
        }

        const mermaidNode = $createMermaidNode(definition);
        node.replace(mermaidNode);
      });
    },
    [editor, nodeKey],
  );

  // Position the button absolutely relative to the portal container
  const [pos, setPos] = useState<{ top: number; right: number } | null>(null);

  useEffect(() => {
    // Find the nearest scrollable ancestor for scroll tracking
    const findScrollParent = (el: HTMLElement): HTMLElement | null => {
      let cur = el.parentElement;
      while (cur) {
        const style = getComputedStyle(cur);
        if (/(auto|scroll)/.test(style.overflowY) || /(auto|scroll)/.test(style.overflow)) {
          return cur;
        }
        cur = cur.parentElement;
      }
      return null;
    };

    const container = portalContainer;
    if (!container) return;

    const scrollEl = findScrollParent(codeDom);

    const update = () => {
      if (!codeDom.isConnected) return;
      const codeRect = codeDom.getBoundingClientRect();
      const containerRect = container.getBoundingClientRect();
      setPos({
        top: codeRect.top - containerRect.top + container.scrollTop + 6,
        right: containerRect.right - codeRect.right + 10,
      });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(codeDom);
    // Listen on both the portal container and the scrollable ancestor
    container.addEventListener("scroll", update, { passive: true });
    if (scrollEl && scrollEl !== container) {
      scrollEl.addEventListener("scroll", update, { passive: true });
    }
    return () => {
      ro.disconnect();
      container.removeEventListener("scroll", update);
      if (scrollEl && scrollEl !== container) {
        scrollEl.removeEventListener("scroll", update);
      }
    };
  }, [codeDom, portalContainer]);

  useEffect(() => {
    return () => {
      if (renderTimerRef.current) clearTimeout(renderTimerRef.current);
    };
  }, []);

  if (!pos) return null;

  return (
    <div
      style={{
        position: "absolute",
        top: pos.top,
        right: pos.right,
        zIndex: 5,
        display: "inline-flex",
        gap: "6px",
      }}
      onMouseDown={(e) => {
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {isMermaid && (
        <button type="button" className="notes-code-block-render" onClick={handleRender}>
          {renderLabel}
        </button>
      )}
      <CopyButton
        text={content}
        className="notes-code-block-copy"
        title="Copy code"
        ariaLabel="Copy code"
        successMessage="Code copied to clipboard"
        appearance="surface-outline"
      />
    </div>
  );
}

export function CodeBlockHeaderPlugin() {
  const [editor] = useLexicalComposerContext();
  const [codeBlocks, setCodeBlocks] = useState<CodeBlockInfo[]>([]);
  const [portalContainer, setPortalContainer] = useState<HTMLElement | null>(null);

  // Find the portal container (parent of the contenteditable)
  // Use registerRootListener so we pick up the root even if it mounts later (e.g. inside a portal/modal)
  useEffect(() => {
    return editor.registerRootListener((root) => {
      if (root) {
        const container = root.parentElement;
        if (container) {
          container.style.position = "relative";
          setPortalContainer(container);
        }
      } else {
        setPortalContainer(null);
      }
    });
  }, [editor]);

  // Track code blocks and their current content for the portal actions.
  useEffect(() => {
    const sync = () => {
      const blocks: CodeBlockInfo[] = [];
      editor.getEditorState().read(() => {
        const walk = (node: { getChildren: () => LexicalNode[] }) => {
          for (const child of node.getChildren()) {
            if (child instanceof CodeNode) {
              const rawLanguage = child.getLanguage();
              blocks.push({
                key: child.getKey(),
                content: child.getTextContent(),
                isMermaid: isMermaidLanguage(rawLanguage),
              });
            }
            if ($isElementNode(child)) walk(child);
          }
        };
        walk($getRoot());
      });

      setCodeBlocks((prev) => {
        if (
          prev.length === blocks.length &&
          prev.every(
            (p, i) =>
              p.key === blocks[i].key &&
              p.content === blocks[i].content &&
              p.isMermaid === blocks[i].isMermaid,
          )
        ) {
          return prev;
        }
        return blocks;
      });
    };

    const unregister = editor.registerUpdateListener(() => sync());
    sync();
    return unregister;
  }, [editor]);

  // Render copy buttons via portal
  if (!portalContainer) return null;

  return createPortal(
    <>
      {codeBlocks.map((block) => {
        const codeDom = editor.getElementByKey(block.key) as HTMLElement | null;
        if (!codeDom) return null;
        return (
          <CodeBlockActionButtons
            key={block.key}
            nodeKey={block.key}
            codeDom={codeDom}
            editor={editor}
            portalContainer={portalContainer}
            isMermaid={block.isMermaid}
            content={block.content}
          />
        );
      })}
    </>,
    portalContainer,
  );
}

// ── Composite plugin bundle ──

function EmptyFirstBulletPlugin() {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const exitEmptyBullet = (event: KeyboardEvent) => {
      if (event.isComposing || editor.isComposing()) {
        return false;
      }

      const selection = $getSelection();
      if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
        return false;
      }

      const item = selection.anchor.getNode();
      if (!$isListItemNode(item) || !item.isEmpty() || item.getPreviousSibling() !== null) {
        return false;
      }

      const list = item.getParent();
      if (!$isListNode(list) || list.getListType() !== "bullet" || !$isRootOrShadowRoot(list.getParent())) {
        return false;
      }

      // Use the same list exit as Return, including placement of the remaining bullets.
      event.preventDefault();
      return editor.dispatchCommand(INSERT_PARAGRAPH_COMMAND, undefined);
    };

    return mergeRegister(
      editor.registerCommand(KEY_BACKSPACE_COMMAND, exitEmptyBullet, COMMAND_PRIORITY_HIGH),
      editor.registerCommand(KEY_DELETE_COMMAND, exitEmptyBullet, COMMAND_PRIORITY_HIGH),
    );
  }, [editor]);

  return null;
}

/**
 * Core rich-text plugins shared by all Lexical editors.
 * Includes: history, markdown shortcuts, lists, checklists, links, and markdown paste.
 */
export function CoreEditorPlugins() {
  return (
    <>
      <HistoryPlugin />
      <ImagePasteDropPlugin />
      <CodeSyntaxHighlightPlugin />
      <MarkdownShortcutPlugin transformers={MARKDOWN_SHORTCUT_TRANSFORMERS} />
      <HeadingExitPlugin />
      <ListPlugin />
      <EmptyFirstBulletPlugin />
      <CheckListPlugin />
      <CheckListRegisterPlugin />
      <CheckListShortcutPlugin />
      <TripleBacktickCodeShortcutPlugin />
      <CodeBlockArrowNavigationPlugin />
      <CodeBlockHeaderPlugin />
      <LinkPlugin />
      <PlainUrlPasteLinkPlugin />
      <MarkdownPastePlugin />
    </>
  );
}
