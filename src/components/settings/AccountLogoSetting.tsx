import { setRemoteFaviconsEnabled, useRemoteFaviconsEnabled } from "../../lib/faviconPreferences";
import { toastError } from "../../utils/toastUtils";

export function AccountLogoSetting() {
  const enabled = useRemoteFaviconsEnabled();
  return (
    <div className="settings-item">
      <div>
        <div className="settings-item-title">Look up account logos</div>
        <p className="settings-item-description" id="account-logo-description">
          Send website domains to Google’s favicon service for missing logos.
          Cached logos stay visible when this is off.
        </p>
      </div>
      <label className="settings-toggle">
        <input
          type="checkbox"
          aria-label="Look up account logos"
          aria-describedby="account-logo-description"
          checked={enabled}
          onChange={(event) => {
            try {
              setRemoteFaviconsEnabled(event.target.checked);
            } catch {
              toastError("Could not save the logo setting on this device.");
            }
          }}
        />
        <span className="settings-toggle-slider" />
      </label>
    </div>
  );
}
