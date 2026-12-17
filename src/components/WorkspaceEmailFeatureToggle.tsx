import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { invoke } from "../lib/platform";
import { queryKeys } from "../lib/queryClient";
import {
  isAccountEmailEnabled,
  workspaceFeaturesKey,
  type WorkspaceFeatures,
} from "../lib/workspaceFeatures";
import { toastError } from "../utils/toastUtils";
import "./WorkspaceEmailFeatureToggle.css";

export function WorkspaceEmailFeatureToggle({
  workspaceId,
}: {
  workspaceId: string;
}) {
  const client = useQueryClient();
  const adminKey = ["admin-workspace-features", workspaceId];
  const query = useQuery({
    queryKey: adminKey,
    queryFn: () =>
      invoke<WorkspaceFeatures>("get_admin_workspace_features", {
        workspaceId,
      }),
    staleTime: 0,
    retry: false,
  });
  const mutation = useMutation({
    mutationFn: (enabled: boolean) =>
      invoke<WorkspaceFeatures>("update_admin_workspace_features", {
        workspaceId,
        config: { account_email_enabled: enabled },
      }),
    onSuccess: async (features) => {
      // Cancel older reads before applying the newly saved capability.
      await client.cancelQueries({ queryKey: adminKey });
      await client.cancelQueries({
        queryKey: workspaceFeaturesKey(workspaceId),
      });
      client.setQueryData(adminKey, features);
      client.setQueriesData(
        { queryKey: workspaceFeaturesKey(workspaceId) },
        features,
      );
      if (!isAccountEmailEnabled(features)) {
        const key = [...queryKeys.accounts.emailAll, workspaceId];
        await client.cancelQueries({ queryKey: key });
        client.removeQueries({ queryKey: key });
      }
      toast.success(
        isAccountEmailEnabled(features)
          ? "Account email enabled"
          : "Account email disabled",
      );
    },
    onError: (error) => {
      toastError(`Couldn’t save email setting: ${String(error)}`);
      void query.refetch();
    },
  });
  return (
    <section
      className="workspace-email-feature"
      aria-label="Workspace email feature"
    >
      <label>
        <span>
          <strong>Account email</strong>
          <span>
            Read Gmail conversations and track follow-ups on accounts. Off by
            default; each member must connect Gmail.
          </span>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-label="Enable account email for this workspace"
          checked={isAccountEmailEnabled(query.data)}
          disabled={query.isPending || query.isError || mutation.isPending}
          onChange={(event) => mutation.mutate(event.target.checked)}
        />
      </label>
      {query.isError ? (
        <p role="status">
          Couldn’t load the email setting.{" "}
          <button type="button" onClick={() => void query.refetch()}>
            Retry
          </button>
        </p>
      ) : (
        <p role="status">
          {query.isPending
            ? "Loading email setting…"
            : mutation.isPending
              ? "Saving…"
              : "This switch saves immediately. Server rollout settings still apply."}
        </p>
      )}
    </section>
  );
}
