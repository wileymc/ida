export type AdminUserTableRow = {
  id: string;
  email: string;
  auth_provider: string;
  access_status: "inactive" | "trialing" | "active" | "expired" | "canceled";
  access_source: "none" | "trial" | "beta" | "paid";
  access_expires_at: number | null;
  trial_started_at: number | null;
  converted_to_paid_at: number | null;
  beta_invite_sent_at: number | null;
  blocked: boolean;
  is_super_admin: boolean;
  created_at: number;
  last_login_at: number | null;
  last_desktop_app_version: string | null;
  last_desktop_seen_at: number | null;
};

export type AdminUserSortKey =
  | "email"
  | "access"
  | "status"
  | "expires"
  | "lastLogin"
  | "desktop";

export type AdminUserSortDirection = "asc" | "desc";

const userTableCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});

const capitalize = (value: string) =>
  value ? value.charAt(0).toUpperCase() + value.slice(1) : value;

export const getAdminUserAccessLabel = (user: AdminUserTableRow): string => {
  if (hasAdminAccessOverride(user)) return "—";
  if (user.access_source === "none") return "No access";
  if (
    user.access_source === "trial" ||
    (user.access_source === "paid" && user.access_status === "trialing")
  ) {
    return "Trial";
  }
  return capitalize(user.access_source);
};

export const hasAdminAccessOverride = (user: AdminUserTableRow): boolean =>
  user.is_super_admin && user.access_source === "none";

export const getAdminUserStatusLabel = (user: AdminUserTableRow): string => {
  if (hasAdminAccessOverride(user)) return "—";
  return user.blocked ? "Blocked" : capitalize(user.access_status);
};

const timestampSearchText = (timestamp: number | null): string => {
  if (!timestamp) return "never";
  const date = new Date(timestamp * 1000);
  return `${date.toLocaleDateString()} ${date.toLocaleString()} ${date
    .toISOString()
    .slice(0, 10)}`;
};

export const matchesAdminUserSearch = (
  user: AdminUserTableRow,
  search: string,
  nowSeconds = Date.now() / 1000,
): boolean => {
  const queryTokens = search.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
  if (queryTokens.length === 0) return true;

  const expirationText = !user.access_expires_at
    ? "never no expiration"
    : user.access_expires_at < nowSeconds
      ? `expired ${timestampSearchText(user.access_expires_at)}`
      : `${Math.ceil((user.access_expires_at - nowSeconds) / 86_400)}d ${timestampSearchText(user.access_expires_at)}`;
  const desktopText = user.last_desktop_app_version
    ? `v${user.last_desktop_app_version} ${user.last_desktop_app_version} ${timestampSearchText(user.last_desktop_seen_at)}`
    : "not seen no desktop";
  const searchableText = [
    user.email,
    user.auth_provider,
    user.access_source,
    getAdminUserAccessLabel(user),
    user.access_status,
    getAdminUserStatusLabel(user),
    expirationText,
    timestampSearchText(user.last_login_at),
    desktopText,
    user.is_super_admin ? "admin super admin" : "",
  ]
    .join(" ")
    .toLocaleLowerCase();

  return queryTokens.every((token) => searchableText.includes(token));
};

const compareNullableNumbers = (
  left: number | null,
  right: number | null,
  direction: AdminUserSortDirection,
): number => {
  if (left === null && right === null) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return (left - right) * (direction === "asc" ? 1 : -1);
};

export const sortAdminUsers = (
  users: AdminUserTableRow[],
  key: AdminUserSortKey,
  direction: AdminUserSortDirection,
): AdminUserTableRow[] => {
  const multiplier = direction === "asc" ? 1 : -1;

  return [...users].sort((left, right) => {
    let comparison = 0;
    switch (key) {
      case "email":
        comparison = userTableCollator.compare(left.email, right.email) * multiplier;
        break;
      case "access":
        comparison =
          userTableCollator.compare(
            getAdminUserAccessLabel(left),
            getAdminUserAccessLabel(right),
          ) * multiplier;
        break;
      case "status":
        comparison =
          userTableCollator.compare(
            getAdminUserStatusLabel(left),
            getAdminUserStatusLabel(right),
          ) * multiplier;
        break;
      case "expires":
        comparison = compareNullableNumbers(
          left.access_expires_at,
          right.access_expires_at,
          direction,
        );
        break;
      case "lastLogin":
        comparison = compareNullableNumbers(
          left.last_login_at,
          right.last_login_at,
          direction,
        );
        break;
      case "desktop": {
        if (!left.last_desktop_app_version && !right.last_desktop_app_version) {
          comparison = 0;
        } else if (!left.last_desktop_app_version) {
          comparison = 1;
        } else if (!right.last_desktop_app_version) {
          comparison = -1;
        } else {
          comparison =
            userTableCollator.compare(
              left.last_desktop_app_version,
              right.last_desktop_app_version,
            ) * multiplier;
        }
        break;
      }
    }

    return comparison || userTableCollator.compare(left.email, right.email);
  });
};
