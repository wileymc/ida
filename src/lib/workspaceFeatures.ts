import { useEffect } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "./platform";
import { queryKeys } from "./queryClient";

export interface WorkspaceFeatures {
  account_email_enabled: boolean;
}

export const workspaceFeaturesKey = (workspaceId: string) =>
  ["workspace-features", workspaceId] as const;

export function isAccountEmailEnabled(features: unknown): boolean {
  return (
    !!features &&
    typeof features === "object" &&
    (features as WorkspaceFeatures).account_email_enabled === true
  );
}

export function useWorkspaceAccountEmailState(
  workspaceId: string,
  profile: string,
) {
  const client = useQueryClient();
  const query = useQuery({
    queryKey: [...workspaceFeaturesKey(workspaceId), profile],
    queryFn: () =>
      invoke<WorkspaceFeatures>("get_workspace_features", { workspaceId }),
    enabled: !!workspaceId && !!profile,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
    refetchInterval: 30_000,
    retry: false,
  });
  const enabled = !query.isError && isAccountEmailEnabled(query.data);
  useEffect(() => {
    if (!workspaceId || (!query.isError && !query.isSuccess) || enabled) return;
    const key = [...queryKeys.accounts.emailAll, workspaceId];
    void client.cancelQueries({ queryKey: key }).then(() => {
      client.removeQueries({ queryKey: key });
    });
  }, [client, workspaceId, enabled, query.isError, query.isSuccess]);
  return {
    enabled,
    isPending: Boolean(workspaceId && profile) && query.isPending,
  };
}

export function useWorkspaceAccountEmail(workspaceId: string, profile: string) {
  return useWorkspaceAccountEmailState(workspaceId, profile).enabled;
}
