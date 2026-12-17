import type { SubscriptionStatus } from "../../SubscriptionModal";
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type DragEvent, type FocusEvent, type JSX } from "react";
import { invoke } from "../../../lib/platform";
import {
  getErrorMessage,
  toastError,
  toastSuccess,
} from "../../../utils/toastUtils";
import { getProxyImageUrl } from "../../../utils/mediaProxy";
import { SettingsGroup, SettingsRow } from "../SettingsPrimitives";

interface UserInfo {
  name: string;
  email: string;
  username?: string | null;
  role?: string | null;
  picture: string;
}

interface ProfileSectionProps {
  subscriptionStatus: SubscriptionStatus | null;
  workspaceId: string | null;
  userInfo?: UserInfo | null;
  onSignOut: () => void;
}

const MAX_PROFILE_AVATAR_BYTES = 8 * 1024 * 1024;
const PROFILE_AUTOSAVE_DEBOUNCE_MS = 700;

interface ProfileAutosaveSnapshot {
  fullName: string;
  username: string;
  role: string;
  picture: string;
}

function normalizeUsernameInput(value: string): string {
  return value.trim().replace(/^@+/, "").toLowerCase();
}

function isValidUsername(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,31}$/.test(value);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
        return;
      }
      reject(new Error("Failed to read avatar image"));
    };
    reader.onerror = () => reject(new Error("Failed to read avatar image"));
    reader.readAsDataURL(file);
  });
}

function formatSubscriptionDate(timestamp?: number | null): string | null {
  if (!timestamp) return null;

  return new Date(timestamp * 1000).toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

function getSubscriptionDisplay(status: SubscriptionStatus) {
  const normalizedStatus = status.status.toLowerCase();
  const isBeta = normalizedStatus === "beta" || Boolean(status.is_beta);
  const isTrialing = normalizedStatus === "trialing";
  const isPastDue =
    normalizedStatus === "past_due" || normalizedStatus === "unpaid";
  const hasFullAccess = status.is_active || isBeta;
  const periodEnd = formatSubscriptionDate(status.current_period_end);
  const trialEnd = formatSubscriptionDate(status.trial_end);

  if (isBeta) {
    return {
      planName: "Ida beta access",
      statusLabel: "Full access",
      statusTone: "success",
      detail: "Beta access to every Ida feature.",
      hasFullAccess,
      isPastDue,
    };
  }

  if (isTrialing) {
    return {
      planName: "Ida trial",
      statusLabel: "Trial active",
      statusTone: "success",
      detail: trialEnd
        ? `Full feature access through ${trialEnd}.`
        : "Full feature access during your trial.",
      hasFullAccess,
      isPastDue,
    };
  }

  if (isPastDue) {
    return {
      planName: "Ida",
      statusLabel: "Payment due",
      statusTone: "danger",
      detail: "Update your payment method to keep full feature access.",
      hasFullAccess,
      isPastDue,
    };
  }

  if (normalizedStatus === "active" || status.is_active) {
    return {
      planName: "Ida",
      statusLabel: status.cancel_at_period_end ? "Canceling" : "Active",
      statusTone: status.cancel_at_period_end ? "warning" : "success",
      detail: periodEnd
        ? `${status.cancel_at_period_end ? "Access ends" : "Renews"} ${periodEnd}.`
        : "Full access to every Ida feature.",
      hasFullAccess,
      isPastDue,
    };
  }

  return {
    planName: "Free",
    statusLabel: "Limited access",
    statusTone: "neutral",
    detail: "Subscribe to restore AI access.",
    hasFullAccess,
    isPastDue,
  };
}

export function ProfileSection({ userInfo, onSignOut, subscriptionStatus, workspaceId }: ProfileSectionProps): JSX.Element {
  const [fullNameInput, setFullNameInput] = useState("");
  const [usernameInput, setUsernameInput] = useState("");
  const [roleInput, setRoleInput] = useState("");
  const [avatarInput, setAvatarInput] = useState("");
  const [avatarImageFailed, setAvatarImageFailed] = useState(false);
  const [isAvatarDragActive, setIsAvatarDragActive] = useState(false);
  const [isSavingProfile, setIsSavingProfile] = useState(false);
  const [usernameServerError, setUsernameServerError] = useState<string | null>(null);
  const [subscriptionError, setSubscriptionError] = useState<string | null>(null);
  const [subscriptionAction, setSubscriptionAction] = useState<
    "checkout" | "portal" | null
  >(null);
  const avatarInputRef = useRef<HTMLInputElement | null>(null);
  const profileAutosaveSnapshotRef = useRef<ProfileAutosaveSnapshot | null>(null);
  const hydratedProfileEmailRef = useRef<string | null>(null);
  const profileSaveTimeoutRef = useRef<number | null>(null);

  useEffect(() => {
    const nextEmail = userInfo?.email ?? null;
    if (hydratedProfileEmailRef.current === nextEmail) {
      return;
    }
    hydratedProfileEmailRef.current = nextEmail;

    const nextFullName = (userInfo?.name ?? "").trim();
    const nextUsername = normalizeUsernameInput(userInfo?.username ?? "");
    const nextRole = (userInfo?.role ?? "").trim();
    const nextPicture = (userInfo?.picture ?? "").trim();
    setFullNameInput(nextFullName);
    setUsernameInput(nextUsername);
    setRoleInput(nextRole);
    setAvatarInput(nextPicture);
    setAvatarImageFailed(false);
    setUsernameServerError(null);
    profileAutosaveSnapshotRef.current = {
      fullName: nextFullName,
      username: nextUsername,
      role: nextRole,
      picture: nextPicture,
    };
  }, [userInfo?.email, userInfo?.name, userInfo?.username, userInfo?.role, userInfo?.picture]);

  const normalizedFullName = useMemo(() => fullNameInput.trim(), [fullNameInput]);
  const normalizedUsername = useMemo(() => normalizeUsernameInput(usernameInput), [usernameInput]);

  const usernameValidationError = useMemo(() => {
    if (!usernameInput.trim()) {
      return "Username is required";
    }
    if (!normalizedUsername) {
      return "Username is required";
    }
    if (!isValidUsername(normalizedUsername)) {
      return "Use letters, numbers, periods, underscores, or hyphens (no spaces)";
    }
    return null;
  }, [normalizedUsername, usernameInput]);

  const buildProfileSnapshot = (): ProfileAutosaveSnapshot => ({
    fullName: normalizedFullName,
    username: normalizedUsername,
    role: roleInput.trim(),
    picture: avatarInput,
  });

  const hasProfileChanges = (snapshot: ProfileAutosaveSnapshot): boolean => {
    const previousSnapshot = profileAutosaveSnapshotRef.current;
    if (!previousSnapshot) {
      return true;
    }

    return (
      previousSnapshot.fullName !== snapshot.fullName
      || previousSnapshot.username !== snapshot.username
      || previousSnapshot.role !== snapshot.role
      || previousSnapshot.picture !== snapshot.picture
    );
  };

  useEffect(() => {
    if (!userInfo || isSavingProfile || usernameValidationError || !normalizedFullName) {
      return;
    }

    const nextSnapshot = buildProfileSnapshot();
    if (!hasProfileChanges(nextSnapshot)) {
      return;
    }

    if (profileSaveTimeoutRef.current !== null) {
      window.clearTimeout(profileSaveTimeoutRef.current);
    }

    profileSaveTimeoutRef.current = window.setTimeout(() => {
      profileSaveTimeoutRef.current = null;
      void handleSaveProfile(nextSnapshot, { showSuccessToast: true });
    }, PROFILE_AUTOSAVE_DEBOUNCE_MS);

    return () => {
      if (profileSaveTimeoutRef.current !== null) {
        window.clearTimeout(profileSaveTimeoutRef.current);
        profileSaveTimeoutRef.current = null;
      }
    };
  }, [avatarInput, isSavingProfile, normalizedFullName, normalizedUsername, roleInput, userInfo, usernameValidationError]);

  const applyAvatarFile = async (file: File) => {
    if (!file.type.startsWith("image/")) {
      toastError("Please select an image file");
      return;
    }

    if (file.size > MAX_PROFILE_AVATAR_BYTES) {
      toastError("Avatar image must be 8MB or smaller");
      return;
    }

    try {
      const dataUrl = await readFileAsDataUrl(file);
      setAvatarInput(dataUrl);
    } catch (error) {
      toastError(error instanceof Error ? error.message : "Failed to read avatar image");
    }
  };

  const handleAvatarFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    await applyAvatarFile(file);
  };

  const handleAvatarDragEnter = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (isSavingProfile) return;
    if (!event.dataTransfer.types.includes("Files")) return;
    setIsAvatarDragActive(true);
  };

  const handleAvatarDragOver = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    if (isSavingProfile) return;
    event.dataTransfer.dropEffect = "copy";
    if (!isAvatarDragActive) {
      setIsAvatarDragActive(true);
    }
  };

  const handleAvatarDragLeave = (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const nextTarget = event.relatedTarget as Node | null;
    if (nextTarget && event.currentTarget.contains(nextTarget)) {
      return;
    }
    setIsAvatarDragActive(false);
  };

  const handleAvatarDrop = async (event: DragEvent<HTMLButtonElement>) => {
    event.preventDefault();
    setIsAvatarDragActive(false);
    if (isSavingProfile) return;
    const file = event.dataTransfer.files?.[0];
    if (!file) return;
    await applyAvatarFile(file);
  };

  const handleSaveProfile = async (
    snapshot: ProfileAutosaveSnapshot,
    options?: {
      showSuccessToast?: boolean;
    },
  ) => {
    if (!userInfo) return;

    const nextName = snapshot.fullName;
    if (!nextName) {
      return;
    }

    if (!isValidUsername(snapshot.username)) {
      return;
    }

    setIsSavingProfile(true);
    try {
      setUsernameServerError(null);
      await invoke<UserInfo>("update_user_profile", {
        fullName: nextName,
        username: snapshot.username,
        role: snapshot.role || null,
        picture: snapshot.picture,
      });
      profileAutosaveSnapshotRef.current = snapshot;
      if (options?.showSuccessToast) {
        toastSuccess("Profile saved");
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : "Failed to update profile";
      if (/username/i.test(errorMessage) && /taken/i.test(errorMessage)) {
        setUsernameServerError(errorMessage);
      } else {
        toastError(errorMessage);
      }
    } finally {
      setIsSavingProfile(false);
    }
  };

  const handleFieldBlur = (_event: FocusEvent<HTMLInputElement>) => {
    if (!userInfo || isSavingProfile || usernameValidationError || !normalizedFullName) {
      return;
    }

    const nextSnapshot = buildProfileSnapshot();
    if (!hasProfileChanges(nextSnapshot)) {
      return;
    }

    if (profileSaveTimeoutRef.current !== null) {
      window.clearTimeout(profileSaveTimeoutRef.current);
      profileSaveTimeoutRef.current = null;
    }

    void handleSaveProfile(nextSnapshot, { showSuccessToast: true });
  };

  const handleSubscriptionAction = async (
    action: "checkout" | "portal",
  ) => {
    setSubscriptionAction(action);
    setSubscriptionError(null);
    try {
      await invoke(
        action === "portal"
          ? "open_customer_portal"
          : "open_subscription_checkout",
        { workspaceId },
      );
    } catch (error) {
      const fallbackMessage =
        action === "portal"
          ? "Could not open Stripe billing. Try again."
          : "Could not open checkout. Try again.";
      const message = getErrorMessage(error) || fallbackMessage;
      setSubscriptionError(message);
      toastError(message);
    } finally {
      setSubscriptionAction(null);
    }
  };

  const subscriptionDisplay = subscriptionStatus
    ? getSubscriptionDisplay(subscriptionStatus)
    : null;
  const hasStripeCustomer = Boolean(subscriptionStatus?.customer_id);
  const hasBetaAccess = Boolean(
    subscriptionStatus?.is_beta || subscriptionStatus?.status === "beta",
  );
  const primarySubscriptionAction: "checkout" | "portal" =
    hasStripeCustomer &&
    (Boolean(subscriptionDisplay?.hasFullAccess) ||
      Boolean(subscriptionDisplay?.isPastDue))
      ? "portal"
      : "checkout";
  const subscriptionActionLabel =
    primarySubscriptionAction === "portal"
      ? "Manage billing in Stripe"
      : "Upgrade to Ida Pro";
  const avatarDisplayName = fullNameInput || userInfo?.email || "";
  const avatarPlaceholder = (avatarDisplayName || "?").charAt(0).toUpperCase();
  const avatarDisplaySrc = useMemo(() => {
    if (!avatarInput || avatarImageFailed) {
      return null;
    }
    return getProxyImageUrl(avatarInput) ?? avatarInput;
  }, [avatarImageFailed, avatarInput]);
  const openAvatarPicker = () => avatarInputRef.current?.click();

  return (
    <div className="settings-page">
      <div className="settings-page-header">
        <h1>Account</h1>
        <p>Manage your profile and authentication.</p>
      </div>

      <div className="settings-card">
        {userInfo ? (
          <div className="settings-profile-form" role="group" aria-label="Profile">
            <input
              ref={avatarInputRef}
              type="file"
              accept="image/*"
              className="settings-profile-avatar-file-input"
              onChange={handleAvatarFileChange}
            />

            <SettingsGroup heading="Profile">
              <SettingsRow
                title="Profile photo"
                description="Shown in members, mentions, and account context."
                controlsClassName="settings-profile-avatar-controls"
              >
                <button
                  type="button"
                  className={`settings-profile-avatar-trigger ${isAvatarDragActive ? "is-drag-active" : ""}`.trim()}
                  onClick={openAvatarPicker}
                  onDragEnter={handleAvatarDragEnter}
                  onDragOver={handleAvatarDragOver}
                  onDragLeave={handleAvatarDragLeave}
                  onDrop={(event) => void handleAvatarDrop(event)}
                  disabled={isSavingProfile}
                  aria-label="Change profile avatar"
                >
                  {avatarDisplaySrc ? (
                    <img
                      src={avatarDisplaySrc}
                      alt={avatarDisplayName}
                      className="settings-profile-avatar-image"
                      onError={() => setAvatarImageFailed(true)}
                    />
                  ) : (
                    <span className="settings-profile-avatar-placeholder">{avatarPlaceholder}</span>
                  )}
                </button>
              </SettingsRow>

              <SettingsRow
                title="Full name"
                description="Displayed on your profile and in workspace surfaces."
              >
                <input
                  className="settings-profile-input"
                  value={fullNameInput}
                  onChange={(event) => setFullNameInput(event.target.value)}
                  onBlur={handleFieldBlur}
                  placeholder="Your full name"
                  maxLength={120}
                  autoComplete="name"
                  aria-label="Full name"
                />
              </SettingsRow>

              <SettingsRow
                title="Username"
                description="Used for identity handles and quick mentions."
              >
                <div className="settings-profile-control-stack">
                  <input
                    className="settings-profile-input"
                    value={usernameInput}
                    onChange={(event) => {
                      setUsernameInput(event.target.value);
                      if (usernameServerError) {
                        setUsernameServerError(null);
                      }
                    }}
                    onBlur={handleFieldBlur}
                    placeholder="e.g. alex.smith"
                    maxLength={64}
                    autoComplete="username"
                    aria-label="Username"
                  />
                  {usernameValidationError || usernameServerError ? (
                    <p className="settings-profile-field-error">{usernameValidationError ?? usernameServerError}</p>
                  ) : null}
                </div>
              </SettingsRow>

              <SettingsRow
                title="Role"
                description="What do you do at your organization?"
              >
                <input
                  className="settings-profile-input"
                  value={roleInput}
                  onChange={(event) => setRoleInput(event.target.value)}
                  onBlur={handleFieldBlur}
                  placeholder="e.g. Sales Engineer"
                  maxLength={120}
                  autoComplete="organization-title"
                  aria-label="Role"
                />
              </SettingsRow>
            </SettingsGroup>

            {subscriptionStatus && subscriptionStatus.status !== "sponsored" && (
              <SettingsGroup
                heading="Subscription"
                description="Your plan, billing, and access are tied to this account."
              >
                <SettingsRow
                  title="Current plan"
                  controlsClassName="settings-subscription-plan-controls"
                >
                  {subscriptionDisplay ? (
                    <div className="settings-subscription-plan">
                      <div className="settings-subscription-plan-heading">
                        <strong>{subscriptionDisplay.planName}</strong>
                        <span
                          className={`settings-subscription-status settings-subscription-status--${subscriptionDisplay.statusTone}`}
                        >
                          {subscriptionDisplay.statusLabel}
                        </span>
                      </div>
                      <p>{subscriptionDisplay.detail}</p>
                    </div>
                  ) : (
                    <p className="settings-subscription-unavailable">
                      Subscription details unavailable.
                    </p>
                  )}
                </SettingsRow>

                <SettingsRow
                  title="Billing"
                  description={
                    hasBetaAccess
                      ? "Keep your beta access and support Ida with a paid subscription."
                      : "Update your payment method, view invoices, or cancel through Stripe."
                  }
                  controlsClassName="settings-subscription-action-controls"
                >
                  <div className="settings-subscription-actions">
                    <button
                      type="button"
                      className="settings-menu-button settings-subscription-action"
                      onClick={() =>
                        void handleSubscriptionAction(
                          primarySubscriptionAction,
                        )
                      }
                      disabled={
                        subscriptionAction !== null ||
                        !subscriptionStatus
                      }
                    >
                      {subscriptionAction === primarySubscriptionAction
                        ? "Opening…"
                        : subscriptionActionLabel}
                      {subscriptionAction !== primarySubscriptionAction && (
                        <ExternalLinkIcon />
                      )}
                    </button>
                    {hasStripeCustomer &&
                    primarySubscriptionAction === "checkout" ? (
                      <button
                        type="button"
                        className="settings-subscription-portal-link"
                        onClick={() =>
                          void handleSubscriptionAction("portal")
                        }
                        disabled={subscriptionAction !== null}
                      >
                        {subscriptionAction === "portal"
                          ? "Opening billing…"
                          : "View invoices in Stripe"}
                      </button>
                    ) : null}
                  </div>
                  {subscriptionError ? (
                    <div className="settings-subscription-error" role="alert">
                      <span>{subscriptionError}</span>
                      <button
                        type="button"
                        onClick={() => void handleSubscriptionAction(primarySubscriptionAction)}
                        disabled={subscriptionAction !== null}
                      >
                        Retry
                      </button>
                    </div>
                  ) : null}
                </SettingsRow>
              </SettingsGroup>
            )}

            <SettingsGroup heading="Session">
              <SettingsRow
                title="Sign out"
              >
                <button type="button" className="settings-menu-button" onClick={onSignOut}>
                  Sign Out
                </button>
              </SettingsRow>
            </SettingsGroup>
          </div>
        ) : (
          <div className="settings-empty">
            <p>Not signed in.</p>
            <p className="muted">Sign in from the main app to sync calendar and accounts.</p>
          </div>
        )}
      </div>
    </div>
  );
}

function ExternalLinkIcon(): JSX.Element {
  return (
    <svg
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path
        d="M9 3h4v4M13 3 7.5 8.5M12 9v2.5A1.5 1.5 0 0 1 10.5 13h-6A1.5 1.5 0 0 1 3 11.5v-6A1.5 1.5 0 0 1 4.5 4H7"
        stroke="currentColor"
        strokeWidth="1.35"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
