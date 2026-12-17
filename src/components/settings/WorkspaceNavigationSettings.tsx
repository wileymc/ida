import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { invoke } from "../../lib/platform";
import { queryKeys } from "../../lib/queryClient";
import {
  DEFAULT_WORKSPACE_NAVIGATION_CONFIG,
  cacheWorkspaceNavigationConfig,
  normalizeWorkspaceNavigationConfig,
  type WorkspaceNavigationConfig,
} from "../../lib/workspaceNavigation";
import { toastError } from "../../utils/toastUtils";
import { WorkspaceNavigationEditor } from "../WorkspaceNavigationEditor";

interface WorkspaceNavigationResponse {
  workspace_id: string;
  config: WorkspaceNavigationConfig;
  updated_at: number | null;
}

export function WorkspaceNavigationSettings({
  workspaceId,
}: {
  workspaceId: string;
}) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(DEFAULT_WORKSPACE_NAVIGATION_CONFIG);
  const [isSaving, setIsSaving] = useState(false);
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: queryKeys.workspaceConfig.navigation(workspaceId),
    queryFn: async () => {
      const response = await invoke<WorkspaceNavigationResponse>(
        "get_workspace_navigation_config",
        { workspaceId },
      );
      return normalizeWorkspaceNavigationConfig(response.config);
    },
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
  });

  useEffect(() => {
    setDraft(normalizeWorkspaceNavigationConfig(data));
  }, [data, workspaceId]);

  const hasChanges =
    JSON.stringify(draft.enabled_tabs) !==
    JSON.stringify(normalizeWorkspaceNavigationConfig(data).enabled_tabs);

  const save = async () => {
    if (!hasChanges || isSaving) return;
    setIsSaving(true);
    try {
      const response = await invoke<WorkspaceNavigationResponse>(
        "update_workspace_navigation_config",
        { workspaceId, config: draft },
      );
      const normalized = normalizeWorkspaceNavigationConfig(response.config);
      setDraft(normalized);
      cacheWorkspaceNavigationConfig(workspaceId, normalized);
      queryClient.setQueryData(
        queryKeys.workspaceConfig.navigation(workspaceId),
        normalized,
      );
      toast.success("Workspace tabs updated");
    } catch (saveError) {
      toastError(`Couldn’t update workspace tabs: ${String(saveError)}`);
    } finally {
      setIsSaving(false);
    }
  };

  if (isLoading) return <p className="settings-help">Loading workspace tabs…</p>;
  if (error) {
    return (
      <div className="settings-profile-control-stack">
        <p className="settings-help">Couldn’t load workspace tabs.</p>
        <button
          type="button"
          className="btn-secondary"
          onClick={() => void refetch()}
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <>
      <WorkspaceNavigationEditor
        config={draft}
        onChange={setDraft}
        disabled={isSaving}
      />
      <div className="settings-workspace-tabs-actions">
        <button
          type="button"
          className="btn-secondary"
          onClick={() => setDraft(normalizeWorkspaceNavigationConfig(data))}
          disabled={!hasChanges || isSaving}
        >
          Reset changes
        </button>
        <button
          type="button"
          className="btn-primary"
          onClick={() => void save()}
          disabled={!hasChanges || isSaving}
        >
          {isSaving ? "Saving…" : "Save changes"}
        </button>
      </div>
    </>
  );
}
