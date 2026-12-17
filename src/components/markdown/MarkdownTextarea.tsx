import { useId, useMemo, useRef, useEffect } from "react";
import type { MutableRefObject } from "react";
import type { KeyboardEventHandler } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { AutoFocusPlugin } from "@lexical/react/LexicalAutoFocusPlugin";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { OnChangePlugin } from "@lexical/react/LexicalOnChangePlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { ListPlugin } from "@lexical/react/LexicalListPlugin";
import { LinkPlugin } from "@lexical/react/LexicalLinkPlugin";
import { CheckListPlugin } from "@lexical/react/LexicalCheckListPlugin";
import { MarkdownShortcutPlugin } from "@lexical/react/LexicalMarkdownShortcutPlugin";
import {
  MARKDOWN_SHORTCUT_TRANSFORMERS,
  convertFromMarkdown,
  convertToMarkdown,
  editorNodes,
  notesEditorTheme,
  onEditorError,
} from "../notes/lexicalConfig";
import { ImagePasteDropPlugin } from "../notes/ImagePasteDropPlugin";
import { FloatingToolbarPlugin } from "../notes/FloatingToolbarPlugin";
import {
  CodeBlockArrowNavigationPlugin,
  CodeBlockHeaderPlugin,
  TripleBacktickCodeShortcutPlugin,
} from "../EditorPlugins";

function normalizeMarkdownValue(value: string): string {
  return value.replace(/\r\n/g, "\n").replace(/\s+$/g, "");
}

function SyncFromValuePlugin({
  value,
  latestEditorValueRef,
}: {
  value: string;
  latestEditorValueRef: MutableRefObject<string>;
}) {
  const [editor] = useLexicalComposerContext();
  const lastAppliedRef = useRef<string>("");

  useEffect(() => {
    const normalized = normalizeMarkdownValue(value);
    // Ignore prop updates that originated from this editor instance to avoid
    // re-importing markdown on every keystroke (which resets caret position).
    if (normalized === latestEditorValueRef.current) {
      lastAppliedRef.current = normalized;
      return;
    }
    if (normalized === lastAppliedRef.current) return;

    editor.update(() => {
      convertFromMarkdown(normalized);
      lastAppliedRef.current = normalized;
    });
  }, [editor, latestEditorValueRef, value]);

  return null;
}

export function MarkdownTextarea({
  value,
  onChange,
  onKeyDown,
  className,
  placeholder,
  rows,
  autoFocus,
  imageInputId,
}: {
  value: string;
  onChange: (next: string) => void;
  onKeyDown?: KeyboardEventHandler<HTMLElement>;
  className?: string;
  placeholder?: string;
  rows?: number;
  autoFocus?: boolean;
  imageInputId?: string;
}) {
  const editorId = useId();
  const latestEditorValueRef = useRef<string>(normalizeMarkdownValue(value));
  const placeholderText = placeholder ?? "";
  const minHeight = useMemo(() => {
    const lines = Math.max(1, rows ?? 1);
    return `${lines * 1.55 + 0.35}em`;
  }, [rows]);

  const initialConfig = useMemo(
    () => ({
      namespace: `MarkdownTextarea-${editorId}`,
      theme: notesEditorTheme,
      onError: onEditorError,
      editable: true,
      nodes: editorNodes,
      editorState: () => {
        convertFromMarkdown(normalizeMarkdownValue(value));
      },
    }),
    [editorId, value],
  );

  return (
    <div className="markdown-textarea-root">
      <LexicalComposer initialConfig={initialConfig}>
        <RichTextPlugin
          contentEditable={
            <ContentEditable
              className={className}
              onKeyDown={onKeyDown}
              style={{ minHeight }}
              aria-label={placeholderText || "Input"}
            />
          }
          placeholder={
            placeholderText ? (
              <div className="account-comments__textarea-placeholder">
                {placeholderText}
              </div>
            ) : null
          }
          ErrorBoundary={LexicalErrorBoundary}
        />
        {autoFocus && <AutoFocusPlugin />}
        <HistoryPlugin />
        <ImagePasteDropPlugin fileInputId={imageInputId} />
        <ListPlugin />
        <LinkPlugin />
        <FloatingToolbarPlugin />
        <CheckListPlugin />
        <MarkdownShortcutPlugin transformers={MARKDOWN_SHORTCUT_TRANSFORMERS} />
        <TripleBacktickCodeShortcutPlugin />
        <CodeBlockArrowNavigationPlugin />
        <CodeBlockHeaderPlugin />
        <OnChangePlugin
          onChange={(editorState) => {
            editorState.read(() => {
              const next = normalizeMarkdownValue(convertToMarkdown());
              latestEditorValueRef.current = next;
              if (next !== normalizeMarkdownValue(value)) {
                onChange(next);
              }
            });
          }}
        />
        <SyncFromValuePlugin
          value={value}
          latestEditorValueRef={latestEditorValueRef}
        />
      </LexicalComposer>
    </div>
  );
}
