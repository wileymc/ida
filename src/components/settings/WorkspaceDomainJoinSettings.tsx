import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { invoke } from "../../lib/platform";
import { getDefaultWebappBaseUrl } from "../../utils/shareLinks";
import { CopyButton } from "../CopyButton";
import { SettingsGroup, SettingsRow } from "./SettingsPrimitives";

type JoinAccess = "off" | "read" | "write";

interface DomainJoinSettings {
  access: JoinAccess;
  domain: string | null;
  slug: string | null;
}

export function WorkspaceDomainJoinSettings({ workspaceId }: { workspaceId: string }) {
  const client = useQueryClient();
  const queryKey = ["settings", "workspace-domain-join", workspaceId];
  const settings = useQuery({
    queryKey,
    queryFn: () => invoke<DomainJoinSettings>("get_workspace_domain_join", { workspaceId }),
  });
  const save = useMutation({
    mutationFn: (access: JoinAccess) =>
      invoke<DomainJoinSettings>("update_workspace_domain_join", { workspaceId, access }),
    onMutate: () => client.cancelQueries({ queryKey }),
    onSuccess: (saved) => client.setQueryData(queryKey, saved),
    onError: () => {
      toast.error("Couldn’t save domain joining settings");
      void settings.refetch();
    },
  });
  const data = settings.data;
  const url = data?.slug ? `${getDefaultWebappBaseUrl()}/${encodeURIComponent(data.slug)}` : "";

  return (
    <SettingsGroup heading="Join by email domain">
      {data?.domain ? (
        <>
          <SettingsRow
            title="Access for new members"
            description={`Choose the access people with an @${data.domain} address receive when they open the workspace URL. Changes apply to new members.`}
          >
            <select
              className="settings-fiscal-select"
              aria-label="Domain join access"
              value={save.isPending ? save.variables : data.access}
              disabled={save.isPending}
              onChange={(event) => save.mutate(event.target.value as JoinAccess)}
            >
              <option value="off">Off</option>
              <option value="read">Can view</option>
              <option value="write">Can create and edit</option>
            </select>
          </SettingsRow>
          {data.access !== "off" && url && (
            <SettingsRow title="Workspace URL">
              <span className="settings-workspace-id-row">
                <span>{url}</span>
                <CopyButton text={url} title="Copy workspace URL" successMessage="Workspace URL copied" />
              </span>
            </SettingsRow>
          )}
        </>
      ) : (
        <SettingsRow>
          {settings.isError ? (
            <button type="button" className="btn-secondary" onClick={() => void settings.refetch()}>
              Retry loading domain settings
            </button>
          ) : (
            <span className="settings-help">
              {data ? "A company email domain is required for domain joining." : "Loading…"}
            </span>
          )}
        </SettingsRow>
      )}
    </SettingsGroup>
  );
}
