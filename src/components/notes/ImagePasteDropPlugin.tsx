import { useEffect } from "react";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import { invoke } from "../../lib/platform";
import {
  $getNodeByKey,
  $createParagraphNode,
  $getRoot,
  $getSelection,
  $isNodeSelection,
  $isParagraphNode,
  $isRangeSelection,
  COMMAND_PRIORITY_HIGH,
  createCommand,
  DROP_COMMAND,
  PASTE_COMMAND,
} from "lexical";
import { toast } from "sonner";
import { $createImageNode, $isImageNode } from "./ImageNode";

const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const INSERT_IMAGE_FILES_COMMAND = createCommand<File[]>(
  "INSERT_IMAGE_FILES_COMMAND",
);

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error("Failed to read image"));
    };
    reader.onerror = () => reject(new Error("Failed to read image"));
    reader.readAsDataURL(file);
  });
}

function extractImageFiles(files: FileList | null): File[] {
  if (!files || files.length === 0) return [];
  return Array.from(files).filter((file) => file.type.startsWith("image/"));
}

function hasFilePayload(dataTransfer: DataTransfer | null): boolean {
  if (!dataTransfer) return false;

  if (dataTransfer.files && dataTransfer.files.length > 0) {
    return true;
  }

  if (dataTransfer.items && dataTransfer.items.length > 0) {
    return Array.from(dataTransfer.items).some((item) => item.kind === "file");
  }

  return Array.from(dataTransfer.types || []).includes("Files");
}

function extractClipboardImageFiles(clipboardData: DataTransfer): File[] {
  const files: File[] = [];

  for (const item of Array.from(clipboardData.items)) {
    if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
    const file = item.getAsFile();
    if (file) files.push(file);
  }

  return files;
}

function toAltText(fileName: string): string {
  const withoutExtension = fileName.replace(/\.[^.]+$/, "");
  return withoutExtension.trim();
}

function parseDataUrl(
  dataUrl: string,
): { contentType: string; dataBase64: string } | null {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    return null;
  }
  return {
    contentType: match[1],
    dataBase64: match[2],
  };
}

function createImageNodeForEditor(
  editor: ReturnType<typeof useLexicalComposerContext>[0],
  params: { src: string; altText: string },
) {
  const editorAny = editor as unknown as {
    _nodes?: Map<string, { klass?: new (...args: unknown[]) => unknown }>;
  };
  const imageKlass = editorAny._nodes?.get("image")?.klass;

  if (typeof imageKlass === "function") {
    try {
      return new (
        imageKlass as new (
          src: string,
          altText: string,
          widthPct?: number | null,
        ) => ReturnType<typeof $createImageNode>
      )(params.src, params.altText, null);
    } catch {
      try {
        return new (
          imageKlass as new (
            src: string,
            altText: string,
          ) => ReturnType<typeof $createImageNode>
        )(params.src, params.altText);
      } catch {
        // Fall through to standard constructor.
      }
    }
  }

  return $createImageNode(params);
}

export function ImagePasteDropPlugin({
  fileInputId,
}: {
  fileInputId?: string;
} = {}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    const dropTargetClassName = "notes-editor-inner--drop-target";

    const getDropTargetElement = (): HTMLElement | null => {
      const rootElement = editor.getRootElement();
      if (!rootElement) return null;
      return rootElement.closest(".notes-editor-inner");
    };

    const setDropTargetActive = (active: boolean) => {
      const dropTarget = getDropTargetElement();
      if (dropTarget) {
        dropTarget.classList.toggle(dropTargetClassName, active);
      }
    };

    const insertFiles = async (files: File[]) => {
      for (const file of files) {
        if (file.size > MAX_IMAGE_BYTES) {
          toast.error(`Image too large: ${file.name} (max 8MB)`);
          continue;
        }

        try {
          const workspaceConfig = await invoke<{
            active_vaults?: Array<{ vault_id: string }>;
          }>("get_workspace_config");
          const vaultId = workspaceConfig.active_vaults?.[0]?.vault_id?.trim();
          if (!vaultId) {
            throw new Error("Select a workspace before uploading an image");
          }
          const dataUrl = await fileToDataUrl(file);
          editor.update(() => {
            const selection = $getSelection();
            const imageNode = createImageNodeForEditor(editor, {
              src: dataUrl,
              altText: toAltText(file.name),
            });
            const imageNodeKey = imageNode.getKey();

            const parsed = parseDataUrl(dataUrl);
            if (parsed) {
              void invoke<string>("upload_note_image", {
                vaultId,
                fileName: file.name,
                contentType: parsed.contentType,
                dataBase64: parsed.dataBase64,
              })
                .then((uploadedUrl) => {
                  editor.update(() => {
                    const node = $getNodeByKey(imageNodeKey);
                    if ($isImageNode(node)) {
                      node.setSrc(uploadedUrl);
                    }
                  });
                })
                .catch((uploadError) => {
                  console.error("Failed to upload note image:", uploadError);
                  toast.error(
                    `Image upload failed, keeping local copy: ${file.name}`,
                  );
                });
            }

            if ($isRangeSelection(selection)) {
              selection.insertNodes([imageNode]);
            } else if ($isNodeSelection(selection)) {
              const selectedNodes = selection.getNodes();
              const selectedNode =
                selectedNodes.length > 0 ? selectedNodes[0] : null;
              if ($isImageNode(selectedNode)) {
                selectedNode.insertAfter(imageNode);
              } else {
                const root = $getRoot();
                root.append(imageNode);
              }
            } else {
              const root = $getRoot();
              root.append(imageNode);
            }

            // Always ensure a paragraph exists after the image so the
            // cursor has somewhere to land for continued typing.
            const nextSibling = imageNode.getNextSibling();
            if (!nextSibling || !$isParagraphNode(nextSibling)) {
              const trailingParagraph = $createParagraphNode();
              imageNode.insertAfter(trailingParagraph);
              trailingParagraph.selectStart();
            } else {
              nextSibling.selectStart();
            }
          });
        } catch (error) {
          console.error("Failed to insert image:", error);
          toast.error(`Failed to insert image: ${file.name}`);
        }
      }
    };

    const unregisterPaste = editor.registerCommand(
      PASTE_COMMAND,
      (event: ClipboardEvent) => {
        const clipboardData = event.clipboardData;
        if (!clipboardData) return false;

        const imageFiles = extractClipboardImageFiles(clipboardData);
        if (imageFiles.length === 0) return false;

        event.preventDefault();
        void insertFiles(imageFiles);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterDrop = editor.registerCommand(
      DROP_COMMAND,
      (event: DragEvent) => {
        const imageFiles = extractImageFiles(event.dataTransfer?.files ?? null);
        if (imageFiles.length === 0) return false;

        event.preventDefault();
        setDropTargetActive(false);
        void insertFiles(imageFiles);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterFilePicker = editor.registerCommand(
      INSERT_IMAGE_FILES_COMMAND,
      (files) => {
        void insertFiles(files);
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const rootElement = editor.getRootElement();
    let dragDepth = 0;

    const onDragEnter = (event: DragEvent) => {
      if (!hasFilePayload(event.dataTransfer)) return;
      dragDepth += 1;
      setDropTargetActive(true);
    };

    const onDragOver = (event: DragEvent) => {
      if (!hasFilePayload(event.dataTransfer)) return;
      event.preventDefault();
      const dataTransfer = event.dataTransfer;
      if (dataTransfer) {
        dataTransfer.dropEffect = "copy";
      }
      setDropTargetActive(true);
    };

    const clearDropTarget = () => {
      dragDepth = 0;
      setDropTargetActive(false);
    };

    const onDragLeave = () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) {
        setDropTargetActive(false);
      }
    };

    const onDrop = (event: DragEvent) => {
      if (hasFilePayload(event.dataTransfer)) {
        event.preventDefault();
      }
      clearDropTarget();
    };

    if (rootElement) {
      rootElement.addEventListener("dragenter", onDragEnter);
      rootElement.addEventListener("dragover", onDragOver);
      rootElement.addEventListener("dragleave", onDragLeave);
      rootElement.addEventListener("drop", onDrop);
    }

    return () => {
      if (rootElement) {
        rootElement.removeEventListener("dragenter", onDragEnter);
        rootElement.removeEventListener("dragover", onDragOver);
        rootElement.removeEventListener("dragleave", onDragLeave);
        rootElement.removeEventListener("drop", onDrop);
      }

      setDropTargetActive(false);
      unregisterPaste();
      unregisterDrop();
      unregisterFilePicker();
    };
  }, [editor]);

  return fileInputId ? (
    <input
      id={fileInputId}
      type="file"
      accept="image/*"
      multiple
      hidden
      tabIndex={-1}
      aria-hidden="true"
      onChange={(event) => {
        const files = extractImageFiles(event.currentTarget.files);
        event.currentTarget.value = "";
        if (files.length)
          editor.dispatchCommand(INSERT_IMAGE_FILES_COMMAND, files);
      }}
    />
  ) : null;
}
