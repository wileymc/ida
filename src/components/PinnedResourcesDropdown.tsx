import { LuEye } from "react-icons/lu";
import { ActionIconButton } from "./ActionIconButton";
import { PinnedResourcePreviewModal } from "./PinnedResourcePreviewModal";
import { canPreviewPinnedResource, type PinnedResourcePreviewItem } from "../utils/pinnedResourcePreview";
import { resolvePinnedFileUrl } from "../utils/pinnedFileUrl";
import { emailAttachmentMetadata } from "../utils/emailAttachmentResource";
import { toast } from "sonner";
import { useState, useEffect, useRef, useCallback } from "react";
import { openUrl, invoke } from "../lib/platform";
import { PinIcon, TrashIcon, ExternalLinkIcon, PlusIcon, PencilIcon, CheckIcon, CloseIcon } from "./icons";
import { CopyButton, CopyButtonRef } from "./CopyButton";
import { HeaderActionButton } from "./HeaderActionButton";
import { PinnedResource } from "../types";
import "./PinnedResourcesDropdown.css";


async function resolveResourceUrl(resource: PinnedResource): Promise<string> {
  return resource.type === "file" ? resolvePinnedFileUrl(resource.url!) : resource.url!;
}

async function openResource(resource: PinnedResource): Promise<void> {
  try { await openUrl(await resolveResourceUrl(resource)); }
  catch { toast.error("Failed to open pinned file. Please retry."); }
}

interface PinnedResourcesDropdownProps {
  pinnedResources: PinnedResource[];
  onUnpin: (id: string) => void;
  onRename?: (id: string, newTitle: string) => void;
  onAddLink?: (url: string, title: string) => void;
  isOpen?: boolean;
  onOpenChange?: (open: boolean) => void;
}

export function PinnedResourcesDropdown({
  pinnedResources,
  onUnpin,
  onRename,
  onAddLink,
  isOpen: controlledIsOpen,
  onOpenChange,
}: PinnedResourcesDropdownProps) {
  const [previewResource, setPreviewResource] = useState<PinnedResourcePreviewItem | null>(null);
  const [internalIsOpen, setInternalIsOpen] = useState(false);
  const [linkInput, setLinkInput] = useState("");
  const [isAddingLink, setIsAddingLink] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingTitle, setEditingTitle] = useState("");
  const inputRef = useRef<HTMLInputElement>(null);
  const editInputRef = useRef<HTMLInputElement>(null);

  // Use controlled or internal state
  const isOpen = controlledIsOpen !== undefined ? controlledIsOpen : internalIsOpen;
  const setIsOpen = (open: boolean) => {
    if (onOpenChange) {
      onOpenChange(open);
    }
    if (controlledIsOpen === undefined) {
      setInternalIsOpen(open);
    }
  };
  const [selectedIndex, setSelectedIndex] = useState(0);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  const copyButtonRefs = useRef<(CopyButtonRef | null)[]>([]);

  // Close on click outside
  useEffect(() => {
    function handleClickOutside(event: MouseEvent) {
      if (
        dropdownRef.current &&
        !dropdownRef.current.contains(event.target as Node)
      ) {
        setIsOpen(false);
      }
    }

    if (isOpen && !previewResource) {
      document.addEventListener("mousedown", handleClickOutside);
      return () => {
        document.removeEventListener("mousedown", handleClickOutside);
      };
    }
  }, [isOpen, previewResource]);

  // Keyboard navigation
  const handleKeyDown = useCallback(
    (event: KeyboardEvent) => {
      if (!isOpen || previewResource || pinnedResources.length === 0) return;

      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          setSelectedIndex((prev) =>
            prev < pinnedResources.length - 1 ? prev + 1 : 0
          );
          break;
        case "ArrowUp":
          event.preventDefault();
          setSelectedIndex((prev) =>
            prev > 0 ? prev - 1 : pinnedResources.length - 1
          );
          break;
        case "Enter":
          event.preventDefault();
          const resource = pinnedResources[selectedIndex];
          if (resource?.url) {
            void openResource(resource);
          }
          break;
        case "Backspace":
        case "Delete":
          event.preventDefault();
          const toDelete = pinnedResources[selectedIndex];
          if (toDelete) {
            onUnpin(toDelete.id);
            // Adjust selection if needed
            if (selectedIndex >= pinnedResources.length - 1 && selectedIndex > 0) {
              setSelectedIndex(selectedIndex - 1);
            }
          }
          break;
        case "Escape":
          event.preventDefault();
          setIsOpen(false);
          break;
        case "c":
          if (event.metaKey || event.ctrlKey) {
            event.preventDefault();
            // Trigger the copy button animation via ref
            const copyRef = copyButtonRefs.current[selectedIndex];
            if (copyRef) {
              copyRef.triggerCopy();
            }
          }
          break;
      }
    },
    [previewResource, isOpen, pinnedResources, selectedIndex, onUnpin]
  );

  useEffect(() => {
    if (isOpen) {
      document.addEventListener("keydown", handleKeyDown);
      return () => {
        document.removeEventListener("keydown", handleKeyDown);
      };
    }
  }, [isOpen, handleKeyDown]);

  // Scroll selected item into view
  useEffect(() => {
    if (isOpen && listRef.current) {
      const selectedEl = listRef.current.children[selectedIndex] as HTMLElement;
      if (selectedEl) {
        selectedEl.scrollIntoView({ block: "nearest" });
      }
    }
  }, [selectedIndex, isOpen]);

  // Reset selection when opening
  useEffect(() => {
    if (isOpen) {
      setSelectedIndex(0);
      setEditingId(null);
    }
  }, [isOpen]);

  // Focus edit input when editing starts
  useEffect(() => {
    if (editingId && editInputRef.current) {
      editInputRef.current.focus();
      editInputRef.current.select();
    }
  }, [editingId]);

  const handleToggle = () => {
    setIsOpen(!isOpen);
  };

  const handleStartEdit = (resource: PinnedResource) => {
    setEditingId(resource.id);
    setEditingTitle(resource.title);
  };

  const handleSaveEdit = () => {
    if (!editingId || !editingTitle.trim() || !onRename) {
      setEditingId(null);
      return;
    }
    onRename(editingId, editingTitle.trim());
    setEditingId(null);
  };

  const handleCancelEdit = () => {
    setEditingId(null);
    setEditingTitle("");
  };

  const handleAddLink = async () => {
    if (!linkInput.trim() || !onAddLink || isAddingLink) return;

    let url = linkInput.trim();
    // Add https:// if no protocol
    if (!url.startsWith("http://") && !url.startsWith("https://")) {
      url = "https://" + url;
    }

    setIsAddingLink(true);
    try {
      const title = await invoke<string>("fetch_page_title", { url });
      onAddLink(url, title);
      setLinkInput("");
    } catch (error) {
      console.error("Failed to fetch page title:", error);
      // Use URL as fallback title
      try {
        const hostname = new URL(url).hostname;
        onAddLink(url, hostname);
        setLinkInput("");
      } catch {
        onAddLink(url, url);
        setLinkInput("");
      }
    } finally {
      setIsAddingLink(false);
    }
  };

  const formatBreadcrumb = (title: string) => {
    if (!title) return "";
    // Split by common separators and show nicely
    const parts = title.split(/\s*[›>|]\s*/);
    if (parts.length <= 1) return title;
    return parts;
  };

  return (
    <div className="pinned-dropdown-container" ref={dropdownRef}>
      {previewResource && (
        <PinnedResourcePreviewModal key={previewResource.id} resource={previewResource}
          onClose={() => setPreviewResource(null)} />
      )}
      <HeaderActionButton
        label="Pinned resources"
        tooltip={`Pinned resources${
          pinnedResources.length > 0 ? ` (${pinnedResources.length})` : ""
        }`}
        icon={<PinIcon />}
        selected={isOpen}
        badge={pinnedResources.length > 0 ? pinnedResources.length : undefined}
        onClick={handleToggle}
        aria-expanded={isOpen}
        aria-haspopup="menu"
      />

      {isOpen && (
        <div className="pinned-dropdown">
          <div className="pinned-dropdown-header">
            <h3>Pinned Links</h3>
          </div>

          <div className="pinned-add-link">
            <input
              ref={inputRef}
              type="text"
              placeholder="Paste a link..."
              value={linkInput}
              onChange={(e) => setLinkInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  handleAddLink();
                }
                e.stopPropagation();
              }}
              disabled={isAddingLink}
            />
            <button
              className="add-link-btn"
              onClick={handleAddLink}
              disabled={!linkInput.trim() || isAddingLink}
              title="Add link"
            >
              {isAddingLink ? (
                <span className="loading-spinner" />
              ) : (
                <PlusIcon width={16} height={16} />
              )}
            </button>
          </div>

          <div className="pinned-dropdown-content">
            {pinnedResources.length === 0 ? (
              <div className="pinned-empty">
                <PinIcon className="empty-icon" />
                <p>No pinned links</p>
                <span className="empty-hint">
                  Add links above to save them here
                </span>
              </div>
            ) : (
              <ul className="pinned-list" ref={listRef}>
                {pinnedResources.map((resource, index) => {
                  const breadcrumbs = formatBreadcrumb(resource.title);
                  const isArray = Array.isArray(breadcrumbs);
                  const isEditing = editingId === resource.id;

                  return (
                    <li
                      key={resource.id}
                      className={`pinned-item ${
                        index === selectedIndex ? "selected" : ""
                      } ${isEditing ? "editing" : ""}`}
                      onMouseEnter={() => setSelectedIndex(index)}
                    >
                      <div className="pinned-item-content">
                        {isEditing ? (
                          <div className="pinned-edit-form">
                            <input
                              ref={editInputRef}
                              type="text"
                              value={editingTitle}
                              onChange={(e) => setEditingTitle(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === "Enter") {
                                  e.preventDefault();
                                  handleSaveEdit();
                                } else if (e.key === "Escape") {
                                  e.preventDefault();
                                  handleCancelEdit();
                                }
                                e.stopPropagation();
                              }}
                              className="pinned-edit-input"
                            />
                            <button
                              className="pinned-action-btn save"
                              onClick={handleSaveEdit}
                              title="Save"
                            >
                              <CheckIcon width={14} height={14} />
                            </button>
                            <button
                              className="pinned-action-btn cancel"
                              onClick={handleCancelEdit}
                              title="Cancel"
                            >
                              <CloseIcon width={14} height={14} />
                            </button>
                          </div>
                        ) : (
                          <>
                            <div className="pinned-title">
                              {isArray ? (
                                <span className="breadcrumb-path">
                                  {(breadcrumbs as string[]).map((part, i) => (
                                    <span key={i}>
                                      {i > 0 && (
                                        <span className="breadcrumb-sep">›</span>
                                      )}
                                      <span
                                        className={
                                          i === (breadcrumbs as string[]).length - 1
                                            ? "breadcrumb-current"
                                            : "breadcrumb-parent"
                                        }
                                      >
                                        {part}
                                      </span>
                                    </span>
                                  ))}
                                </span>
                              ) : (
                                <span className="breadcrumb-current">
                                  {resource.title}
                                </span>
                              )}
                            </div>
                            {resource.url && (
                              <div className="pinned-url" title={resource.url}>
                                {emailAttachmentMetadata(resource.content) ? "Email" : new URL(resource.url).hostname}
                              </div>
                            )}
                          </>
                        )}
                      </div>

                      {!isEditing && (
                        <div className="pinned-item-actions">
                          {canPreviewPinnedResource(resource.type, resource.url) && (
                            <ActionIconButton label="Preview resource" className="pinned-action-btn"
                              onClick={(event) => {
                                event.stopPropagation();
                                setPreviewResource({ ...resource, resourceType: resource.type });
                              }}
                            ><LuEye /></ActionIconButton>
                          )}
                          {onRename && (
                            <button
                              className="pinned-action-btn"
                              title="Rename"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleStartEdit(resource);
                              }}
                            >
                              <PencilIcon width={14} height={14} />
                            </button>
                          )}
                          {resource.url && (
                            <>
                              <CopyButton
                                ref={(el) => {
                                  copyButtonRefs.current[index] = el;
                                }}
                                text={resource.type === "file" ? () => resolveResourceUrl(resource) : resource.url}
                                className="pinned-action-btn"
                                title="Copy URL (⌘C)"
                                successMessage="URL copied!"
                              />
                              <button
                                className="pinned-action-btn"
                                title="Open in browser (Enter)"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void openResource(resource);
                                }}
                              >
                                <ExternalLinkIcon width={14} height={14} />
                              </button>
                            </>
                          )}
                          <button
                            className="pinned-action-btn remove"
                            onClick={(e) => {
                              e.stopPropagation();
                              onUnpin(resource.id);
                            }}
                            title="Remove (⌫)"
                          >
                            <TrashIcon width={14} height={14} />
                          </button>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
