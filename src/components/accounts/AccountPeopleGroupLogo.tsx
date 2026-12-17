import { useState } from "react";
import { useWorkspaceLogoUrl } from "../../hooks/useWorkspaceLogoUrl";
import { AccountFaviconImage } from "../AccountFaviconImage";
import type { AccountPeopleGroup } from "../../utils/accountPeopleGroups";

export function AccountPeopleGroupLogo({ group }: { group: AccountPeopleGroup }) {
  const logoUrl = useWorkspaceLogoUrl(group.logoUrl);
  const [failedLogoUrl, setFailedLogoUrl] = useState<string | null>(null);
  const imageProps = {
    className: "people-org__logo",
    width: 16,
    height: 16,
    alt: "",
  };

  return logoUrl && logoUrl !== failedLogoUrl ? (
    <img
      {...imageProps}
      src={logoUrl}
      onError={() => setFailedLogoUrl(logoUrl)}
    />
  ) : (
    <AccountFaviconImage {...imageProps} domain={group.domain} requestSize={32} />
  );
}
