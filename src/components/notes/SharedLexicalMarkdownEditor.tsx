import type { ReactElement, ReactNode } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import type { InitialConfigType } from "@lexical/react/LexicalComposer";
import { RichTextPlugin } from "@lexical/react/LexicalRichTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { LexicalErrorBoundary } from "@lexical/react/LexicalErrorBoundary";
import { CoreEditorPlugins } from "../EditorPlugins";
import { FloatingToolbarPlugin } from "./FloatingToolbarPlugin";
import { LinkClickPlugin } from "./LinkClickPlugin";
import { EditorCollaborationPresencePlugin } from "./EditorCollaborationPresencePlugin";

type SharedLexicalMarkdownEditorProps = {
  initialConfig: InitialConfigType;
  editorKey?: string | number | null;
  placeholder: ReactElement;
  wrapperClassName?: string;
  innerClassName?: string;
  containerClassName?: string;
  beforeSharedPlugins?: ReactNode;
  afterSharedPlugins?: ReactNode;
  collaborationDocumentId?: string | null;
};

export function SharedLexicalMarkdownEditor({
  initialConfig,
  editorKey,
  placeholder,
  wrapperClassName = "notes-editor-wrapper",
  innerClassName = "notes-editor-inner",
  containerClassName,
  beforeSharedPlugins,
  afterSharedPlugins,
  collaborationDocumentId,
}: SharedLexicalMarkdownEditorProps) {
  const editorContent = (
    <div className={wrapperClassName}>
      <div className={innerClassName}>
        <div className="notes-live-overlay-host" aria-hidden="true" />
        <RichTextPlugin
          contentEditable={<div className="notes-content-editable-wrapper"><ContentEditable className="notes-content-editable" /></div>}
          placeholder={placeholder}
          ErrorBoundary={LexicalErrorBoundary}
        />
        <CoreEditorPlugins />
        <EditorCollaborationPresencePlugin
          presenceKey={collaborationDocumentId}
        />
        {beforeSharedPlugins}
        <LinkClickPlugin />
        <FloatingToolbarPlugin />
        {afterSharedPlugins}
      </div>
    </div>
  );

  return (
    <LexicalComposer initialConfig={initialConfig} key={editorKey ?? undefined}>
      {containerClassName ? <div className={containerClassName}>{editorContent}</div> : editorContent}
    </LexicalComposer>
  );
}
