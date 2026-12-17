import { useEffect, useMemo, useState } from "react";
import { invoke } from "../lib/platform";
import { toastError } from "../utils/toastUtils";
import "./ProfileOnboardingSplash.css";

interface UserInfoLike {
  email?: string | null;
  name?: string | null;
  username?: string | null;
  role?: string | null;
  picture?: string | null;
}

interface ProfileOnboardingSplashProps {
  isOpen: boolean;
  userInfo?: UserInfoLike | null;
  onComplete: () => void | Promise<void>;
}

interface UpdatedUserInfo {
  email: string;
  name: string;
  picture: string;
  username?: string | null;
}

function normalizeUsernameInput(value: string): string {
  return value.trim().replace(/^@+/, "").toLowerCase();
}

function isValidUsername(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,31}$/.test(value);
}

function sanitizeUsernameCandidate(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9._-]+/g, ".")
    .replace(/[._-]{2,}/g, ".")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[._-]+$/g, "")
    .slice(0, 32);

  return normalized.replace(/^[^a-z0-9]+/, "");
}

function deriveUsernameCandidate(fullName: string, email?: string | null): string {
  const fullNameCandidate = sanitizeUsernameCandidate(fullName.replace(/\s+/g, "."));
  if (isValidUsername(fullNameCandidate)) {
    return fullNameCandidate;
  }

  const emailLocalPart = email?.split("@")[0] ?? "";
  const emailCandidate = sanitizeUsernameCandidate(emailLocalPart);
  if (isValidUsername(emailCandidate)) {
    return emailCandidate;
  }

  return "user";
}

export function isUserProfileOnboardingRequired(userInfo?: UserInfoLike | null): boolean {
  if (!userInfo) {
    return false;
  }

  const normalizedName = userInfo.name?.trim() ?? "";
  const normalizedUsername = normalizeUsernameInput(userInfo.username ?? "");
  return !normalizedName || !isValidUsername(normalizedUsername);
}

export function ProfileOnboardingSplash({
  isOpen,
  userInfo,
  onComplete,
}: ProfileOnboardingSplashProps) {
  const [fullName, setFullName] = useState("");
  const [username, setUsername] = useState("");
  const [role, setRole] = useState("");
  const [hasEditedUsername, setHasEditedUsername] = useState(false);
  const [hasAttemptedSubmit, setHasAttemptedSubmit] = useState(false);
  const [isSaving, setIsSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) {
      setFullName("");
      setUsername("");
      setHasEditedUsername(false);
      setHasAttemptedSubmit(false);
      setIsSaving(false);
      return;
    }

    const nextFullName = userInfo?.name?.trim() ?? "";
    const nextUsername = normalizeUsernameInput(
      userInfo?.username ?? deriveUsernameCandidate(nextFullName, userInfo?.email),
    );
    const nextRole = userInfo?.role?.trim() ?? "";

    setFullName(nextFullName);
    setUsername(nextUsername);
    setRole(nextRole);
    setHasEditedUsername(Boolean(userInfo?.username));
    setHasAttemptedSubmit(false);
    setIsSaving(false);
  }, [isOpen, userInfo?.name, userInfo?.role, userInfo?.username]);

  useEffect(() => {
    if (!isOpen || hasEditedUsername) {
      return;
    }

    setUsername(deriveUsernameCandidate(fullName, userInfo?.email));
  }, [fullName, hasEditedUsername, isOpen, userInfo?.email]);

  const normalizedFullName = useMemo(() => fullName.trim(), [fullName]);
  const normalizedUsername = useMemo(() => normalizeUsernameInput(username), [username]);

  const fullNameValidationError = useMemo(() => {
    if (!normalizedFullName) {
      return "Full name is required";
    }

    return null;
  }, [normalizedFullName]);

  const usernameValidationError = useMemo(() => {
    if (!username.trim()) {
      return "Username is required";
    }

    if (!normalizedUsername) {
      return "Username is required";
    }

    if (!isValidUsername(normalizedUsername)) {
      return "Use letters, numbers, periods, underscores, or hyphens";
    }

    return null;
  }, [normalizedUsername, username]);

  const handleSubmit = async () => {
    setHasAttemptedSubmit(true);

    if (fullNameValidationError || usernameValidationError || isSaving) {
      return;
    }

    try {
      setIsSaving(true);
      await invoke<UpdatedUserInfo>("update_user_profile", {
        fullName: normalizedFullName,
        username: normalizedUsername,
        role: role.trim() || null,
        picture: userInfo?.picture ?? "",
      });
      await onComplete();
    } catch (error) {
      console.error("Failed to save onboarding profile:", error);
      toastError(error instanceof Error ? error.message : "Failed to save profile");
    } finally {
      setIsSaving(false);
    }
  };

  if (!isOpen) return null;

  return (
    <div className="create-workspace-splash-route profile-onboarding-splash-route error-state-view error-state-view--fullscreen">
      <div className="create-workspace-splash-drag-region" data-tauri-drag-region />
      <div className="create-workspace-splash-shell">
        <div className="create-workspace-splash profile-onboarding-splash">
          <div className="create-workspace-splash-header">
            <h2 className="error-state-title">Set up your profile</h2>
            <p>
              Add the name and username your team will see in mentions, comments,
              and shared workspace activity.
            </p>
          </div>

          <div className="create-workspace-splash-panel create-workspace-splash-panel--form">
            <div className="create-workspace-splash-form">
              <div className="create-workspace-splash-field">
                <label htmlFor="profile-full-name">Full name</label>
                <input
                  id="profile-full-name"
                  value={fullName}
                  onChange={(event) => setFullName(event.target.value)}
                  placeholder="Your full name"
                  autoFocus
                  disabled={isSaving}
                />
                {hasAttemptedSubmit && fullNameValidationError ? (
                  <p className="create-workspace-splash-field-feedback is-error">
                    {fullNameValidationError}
                  </p>
                ) : null}
              </div>

              <div className="create-workspace-splash-field">
                <label htmlFor="profile-username">Username</label>
                <div className="create-workspace-splash-url-shell">
                  <span className="create-workspace-splash-url-prefix">@</span>
                  <input
                    id="profile-username"
                    value={username}
                    onChange={(event) => {
                      setHasEditedUsername(true);
                      setUsername(event.target.value.toLowerCase());
                    }}
                    placeholder="your-name"
                    spellCheck={false}
                    autoCapitalize="none"
                    autoCorrect="off"
                    disabled={isSaving}
                  />
                </div>
                {hasAttemptedSubmit && usernameValidationError ? (
                  <p className="create-workspace-splash-field-feedback is-error">
                    {usernameValidationError}
                  </p>
                ) : null}
              </div>

              <div className="create-workspace-splash-field">
                <label htmlFor="profile-role">Role</label>
                <input
                  id="profile-role"
                  value={role}
                  onChange={(event) => setRole(event.target.value)}
                  placeholder="Sales Engineer"
                  disabled={isSaving}
                />
              </div>

              <div className="create-workspace-splash-panel-actions">
                <button
                  className="create-workspace-splash-btn primary"
                  onClick={() => void handleSubmit()}
                  disabled={Boolean(fullNameValidationError) || Boolean(usernameValidationError) || isSaving}
                >
                  {isSaving ? "Saving..." : "Continue to Ida"}
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}