import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { readAdminWorkspaceAccessSession } from "../../lib/adminWorkspaceAccess";
import { invoke } from "../../lib/platform";
import { SettingsGroup, SettingsRow } from "./SettingsPrimitives";

export function WorkspaceCommentEmailSettings({ workspaceId }: { workspaceId: string }) {
  const queryClient = useQueryClient();
  const queryKey = ["settings", "workspace-comment-emails", workspaceId];
  const settings = useQuery({
    queryKey,
    queryFn: () => invoke<{ enabled: boolean }>("get_workspace_comment_emails", { workspaceId }),
  });
  const update = useMutation({
    mutationFn: (enabled: boolean) =>
      invoke<{ enabled: boolean }>("update_workspace_comment_emails", { workspaceId, enabled }),
    onMutate: () => queryClient.cancelQueries({ queryKey }),
    onSuccess: (saved) => queryClient.setQueryData(queryKey, saved),
    onError: () => {
      toast.error("Couldn’t save workspace comment email settings");
      void settings.refetch();
    },
  });

  return (
    <div className="settings-card">
      <SettingsGroup heading="Email notifications">
        <SettingsRow
          className="settings-comment-email-row"
          title="Account comment emails"
          description="Send comments and replies to assignees."
        >
          {settings.data ? (
            <label className="settings-toggle">
              <input
                type="checkbox"
                aria-label="Account comment emails"
                checked={update.isPending ? update.variables : settings.data.enabled}
                disabled={update.isPending || Boolean(readAdminWorkspaceAccessSession())}
                onChange={(event) => update.mutate(event.target.checked)}
              />
              <span className="settings-toggle-slider" />
            </label>
          ) : settings.isError ? (
            <button type="button" className="btn-secondary" onClick={() => void settings.refetch()}>
              Retry loading setting
            </button>
          ) : (
            <span className="settings-help">Loading…</span>
          )}
        </SettingsRow>
      </SettingsGroup>
    </div>
  );
}
