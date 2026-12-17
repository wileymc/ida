import { useState } from "react";
import { useAccountLogoImage } from "../hooks/useAccountLogoImage";
import { AccountIcon } from "./icons";
import "./SessionAccountLogo.css";

const SESSION_ACCOUNT_LOGO_SIZE = 64;

export function SessionAccountLogo({
  name: _name,
  domain,
}: {
  name: string;
  domain: string | null;
}) {
  const {
    logoUrl,
    hasError: logoFailed,
    handleLoad,
    handleError,
  } = useAccountLogoImage(domain, SESSION_ACCOUNT_LOGO_SIZE);
  const [loadedLogoUrl, setLoadedLogoUrl] = useState<string | null>(null);
  const canShowLogo = Boolean(
    logoUrl && !logoFailed && loadedLogoUrl === logoUrl,
  );

  return (
    <span
      className={`session-account-pill__logo ${canShowLogo ? "session-account-pill__logo--loaded" : ""}`}
      aria-hidden="true"
    >
      <AccountIcon width={11} height={11} />
      {logoUrl && !logoFailed && (
        <img
          src={logoUrl}
          alt=""
          className="session-account-pill__logo-image"
          decoding="async"
          onLoad={() => {
            setLoadedLogoUrl(logoUrl);
            handleLoad();
          }}
          onError={() => {
            setLoadedLogoUrl(null);
            handleError();
          }}
        />
      )}
    </span>
  );
}
