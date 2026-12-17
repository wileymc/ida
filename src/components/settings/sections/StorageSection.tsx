import { useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { askDialog, invoke, isDesktop } from "../../../lib/platform";
import type { DocChatThread } from "../../../types";
import { getErrorMessage, toastError, toastSuccess } from "../../../utils/toastUtils";
import { SettingsGroup, SettingsRow } from "../SettingsPrimitives";
import "./StorageSection.css";

interface StorageFolder {
  kind: "app_data" | "cache";
  path: string;
  bytes: number;
}

interface StorageUsage {
  workspace_bytes: number;
  profile_bytes: number;
  cache_bytes: number;
  other_bytes: number;
  cached_account_icon_bytes: number;
  folders: StorageFolder[];
  incomplete: boolean;
}

const categories = [
  { field: "workspace_bytes", label: "Workspace data", color: "workspace" },
  { field: "profile_bytes", label: "Profiles", color: "profiles" },
  { field: "cache_bytes", label: "Cache", color: "cache" },
  { field: "other_bytes", label: "Other", color: "other" },
] as const;

const folderLabels = { app_data: "App data folder", cache: "Cache folder" };
const storageQueryKey = ["local-storage-usage"] as const;
const chatQueryKey = ["storage-research-chats"] as const;
const numberFormatter = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });
const dateFormatter = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

function formatStorageSize(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  const unit = bytes === 0 ? 0 : Math.min(Math.floor(Math.log10(bytes) / 3), units.length - 1);
  return `${numberFormatter.format(bytes / 1000 ** unit)} ${units[unit]}`;
}

interface StorageSectionProps {
  onResearchChatDeleted?: (threadId: number) => void;
}

function ResearchChatStorage({ onResearchChatDeleted }: StorageSectionProps) {
  const [open, setOpen] = useState(false);
  const listId = useId();
  const queryClient = useQueryClient();
  const chats = useQuery({
    queryKey: chatQueryKey,
    queryFn: async () => {
      const threads = await invoke<DocChatThread[]>("get_doc_chat_threads");
      return threads.sort((a, b) => a.updated_at - b.updated_at);
    },
    enabled: open,
    gcTime: 0,
    staleTime: 0,
    networkMode: "always",
    retry: false,
  });
  const deletion = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async (thread: DocChatThread) => {
      const confirmed = await askDialog(
        `Permanently delete “${thread.title || "Untitled chat"}” and its messages from this device?`,
        { title: "Delete research chat", kind: "warning", okLabel: "Delete" },
      );
      if (!confirmed) return;
      await invoke("delete_doc_chat_thread", { threadId: thread.id });
      return thread.id;
    },
    onSuccess: (threadId) => {
      if (threadId === undefined) return;
      queryClient.setQueryData<DocChatThread[]>(chatQueryKey, (threads) =>
        threads?.filter((thread) => thread.id !== threadId),
      );
      onResearchChatDeleted?.(threadId);
      void queryClient.invalidateQueries({ queryKey: chatQueryKey });
      void queryClient.invalidateQueries({ queryKey: storageQueryKey });
      toastSuccess("Research chat deleted");
    },
    onError: (error) => toastError(`Couldn’t delete the chat. ${getErrorMessage(error)}`),
  });

  return (
    <>
      <SettingsRow
        title="Research chats"
        description="Review and delete research chats stored on this device."
        className="storage-row"
      >
        <button
          type="button"
          className="settings-menu-button"
          aria-controls={listId}
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          {open ? "Hide" : "Review"}
        </button>
      </SettingsRow>
      <div id={listId} hidden={!open} className="storage-chat-list">
        {open && (
          <>
            {chats.isPending && <p role="status">Loading research chats…</p>}
            {chats.isError && (
              <div className="storage-actions">
                <p role="alert">Couldn’t load research chats.</p>
                <button type="button" className="settings-menu-button" onClick={() => void chats.refetch()}>
                  Retry
                </button>
              </div>
            )}
            {chats.isSuccess && chats.data.length === 0 && <p>No research chats on this device.</p>}
            {chats.data && chats.data.length > 0 && (
              <>
                <p>Oldest activity first. Ida can reuse database space from deleted chats.</p>
                <ul>
                  {chats.data.map((thread) => {
                    const title = thread.title || "Untitled chat";
                    return (
                      <li key={thread.id} className="storage-chat">
                        <div>
                          <strong>{title}</strong>
                          <span>Last active {dateFormatter.format(thread.updated_at * 1000)}</span>
                        </div>
                        <button
                          type="button"
                          className="settings-menu-button settings-menu-button--danger"
                          aria-label={`Delete ${title}`}
                          disabled={deletion.isPending}
                          onClick={() => deletion.mutate(thread)}
                        >
                          Delete
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </>
        )}
      </div>
    </>
  );
}

export function StorageSection({ onResearchChatDeleted }: StorageSectionProps) {
  const desktop = isDesktop();
  const queryClient = useQueryClient();
  const usage = useQuery({
    queryKey: storageQueryKey,
    queryFn: () => invoke<StorageUsage>("get_local_storage_usage"),
    enabled: desktop,
    networkMode: "always",
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  const clearIcons = useMutation({
    networkMode: "always",
    retry: false,
    mutationFn: async () => {
      const confirmed = await askDialog(
        "Clear downloaded account icons from this device? Ida downloads them again as needed.",
        { title: "Clear account icon cache", kind: "warning", okLabel: "Clear cache" },
      );
      if (!confirmed) return;
      return invoke<number>("clear_cached_account_icons");
    },
    onSuccess: async (bytes) => {
      if (bytes === undefined) return;
      await queryClient.invalidateQueries({ queryKey: storageQueryKey });
      toastSuccess(bytes > 0 ? `Cleared ${formatStorageSize(bytes)} of cached icons` : "Account icon cache is empty");
    },
    onError: async (error) => {
      toastError(`Couldn’t clear the icon cache. ${getErrorMessage(error)}`);
      await queryClient.invalidateQueries({ queryKey: storageQueryKey });
    },
  });

  async function browse(kind: StorageFolder["kind"]) {
    try {
      await invoke("open_local_storage_folder", { kind });
    } catch (error) {
      toastError(`Couldn’t open the folder. ${getErrorMessage(error)}`);
    }
  }

  const storage = usage.data;
  const total = storage ? categories.reduce((bytes, { field }) => bytes + storage[field], 0) : 0;

  return (
    <div className="settings-page storage-page">
      <header className="settings-page-header">
        <h1>Storage</h1>
        {!desktop && <p>Open the Ida desktop app to manage storage on this device.</p>}
      </header>

      {desktop && (
        <>
          <section aria-labelledby="storage-device-heading" className="storage-summary">
            <div>
              <h2 id="storage-device-heading" className="settings-standard-group-heading">This device</h2>
              <p className="settings-standard-group-description">
                Manage the data stored in Ida’s local folders.
              </p>
            </div>
            <div className="storage-summary-header">
              <strong aria-live="polite">
                {storage
                  ? `${formatStorageSize(total)} used by Ida`
                  : usage.isFetching ? "Calculating storage…" : "Storage usage unavailable"}
              </strong>
              <button
                type="button"
                className="settings-menu-button"
                onClick={() => void usage.refetch()}
                disabled={usage.isFetching || clearIcons.isPending}
              >
                {usage.isFetching ? "Refreshing…" : "Refresh"}
              </button>
            </div>
            {usage.isError && (
              <p className="storage-status" role="alert">
                {storage ? "Couldn’t refresh storage. Showing the last scan." : "Couldn’t read storage usage. Try refreshing."}
              </p>
            )}
            {storage && (
              <>
                <div className="storage-bar" aria-hidden="true">
                  {total > 0 && categories.filter(({ field }) => storage[field] > 0).map(({ field, color }) => (
                    <div key={field} className={`storage-color--${color}`} style={{ flexGrow: storage[field] / total }} />
                  ))}
                </div>
                <dl className="storage-legend">
                  {categories.map(({ field, label, color }) => (
                    <div key={field}>
                      <dt><span className={`storage-dot storage-color--${color}`} />{label}</dt>
                      <dd>{formatStorageSize(storage[field])}</dd>
                    </div>
                  ))}
                </dl>
                {storage.incomplete && (
                  <p className="storage-status" role="status">Some files were unavailable. The total may be lower than actual usage.</p>
                )}
              </>
            )}
          </section>

          {storage && (
            <SettingsGroup heading="Storage by folder">
              {storage.folders.map(({ kind, path, bytes }) => (
                <SettingsRow
                  key={kind}
                  title={folderLabels[kind]}
                  description={path}
                  className="storage-row"
                >
                  <span className="storage-size">{formatStorageSize(bytes)}</span>
                  <button
                    type="button"
                    className="settings-menu-button"
                    aria-label={`Browse ${folderLabels[kind].toLowerCase()}`}
                    onClick={() => void browse(kind)}
                  >
                    Browse
                  </button>
                </SettingsRow>
              ))}
            </SettingsGroup>
          )}

          <SettingsGroup heading="Manage storage">
            <ResearchChatStorage onResearchChatDeleted={onResearchChatDeleted} />
            <SettingsRow
              title="Account icon cache"
              description="Remove downloaded account icons. Ida downloads them again as needed."
              className="storage-row"
            >
              {storage && <span className="storage-size">{formatStorageSize(storage.cached_account_icon_bytes)}</span>}
              <button
                type="button"
                className="settings-menu-button"
                disabled={!storage?.cached_account_icon_bytes || clearIcons.isPending}
                onClick={() => clearIcons.mutate()}
              >
                {clearIcons.isPending ? "Clearing…" : "Clear cache"}
              </button>
            </SettingsRow>
          </SettingsGroup>
        </>
      )}
    </div>
  );
}
