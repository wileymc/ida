import { useEffect, useMemo, useState } from "react";
import { useVaultsListQuery, useWorkspaceConfigQuery } from "../hooks/queries/useVaultsQuery";
import { getPrimaryAccountDomain } from "../utils/accountDomains";
import { AccountFaviconImage } from "./AccountFaviconImage";
import { useWorkspaceLogoUrl } from "../hooks/useWorkspaceLogoUrl";
import type { Vault } from "../types";
import "./SessionInternalBadge.css";

export interface SessionInternalWorkspace {
  name: string;
  logoUrl?: string | null;
  logoVersion?: string | number | null;
  domain?: string | null;
}

function toWorkspaceIdentity(vault: Vault | null | undefined): SessionInternalWorkspace {
  return {
    name: vault?.name?.trim() || "Workspace",
    logoUrl: vault?.logo_url ?? null,
    logoVersion: vault?.updated_at ?? null,
    domain: vault?.creator_domain ?? null,
  };
}

export function useActiveWorkspaceBadgeIdentity(
  preferredVaultId?: string | null,
): SessionInternalWorkspace {
  const { data: workspaceConfig } = useWorkspaceConfigQuery();
  const { data: vaults = [] } = useVaultsListQuery();
  const activeVaultId =
    preferredVaultId ?? workspaceConfig?.active_vaults?.[0]?.vault_id ?? null;

  return useMemo(() => {
    const activeVault = activeVaultId
      ? vaults.find((vault) => String(vault.id) === String(activeVaultId))
      : null;
    return toWorkspaceIdentity(activeVault);
  }, [activeVaultId, vaults]);
}

function WorkspaceBadgeLogo({ workspace }: { workspace: SessionInternalWorkspace }) {
  const primaryDomain = getPrimaryAccountDomain(workspace.domain ?? null);
  const cacheBustedCustomLogoUrl = useWorkspaceLogoUrl(
    workspace.logoUrl,
    workspace.logoVersion,
  );
  const [customLogoFailed, setCustomLogoFailed] = useState(false);

  useEffect(() => {
    setCustomLogoFailed(false);
  }, [cacheBustedCustomLogoUrl]);

  const usingCustomLogo = Boolean(cacheBustedCustomLogoUrl && !customLogoFailed);

  return (
    <span className="session-internal-badge__logo" aria-hidden="true">
      {usingCustomLogo ? (
        <img
          src={cacheBustedCustomLogoUrl!}
          alt=""
          className="session-internal-badge__logo-image"
          onError={() => setCustomLogoFailed(true)}
        />
      ) : (
        <AccountFaviconImage
          domain={primaryDomain}
          requestSize={32}
          alt=""
          className="session-internal-badge__logo-image"
          fallback={
            <span className="session-internal-badge__logo-fallback">
              {(workspace.name.trim()[0] ?? "W").toUpperCase()}
            </span>
          }
        />
      )}
    </span>
  );
}

export function SessionInternalBadge({
  workspace,
  variant = "pill",
  className,
}: {
  workspace: SessionInternalWorkspace;
  variant?: "pill" | "header";
  className?: string;
}) {
  const classes = [
    "session-internal-badge",
    `session-internal-badge--${variant}`,
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <span className={classes} title="Internal session">
      <WorkspaceBadgeLogo workspace={workspace} />
      <span className="session-internal-badge__text">Internal</span>
    </span>
  );
}
