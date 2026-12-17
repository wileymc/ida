import { describe, expect, it } from "bun:test";
import {
  getAdminUserAccessLabel,
  getAdminUserStatusLabel,
  hasAdminAccessOverride,
  matchesAdminUserSearch,
  sortAdminUsers,
  type AdminUserTableRow,
} from "../src/utils/adminUsersTable";

const makeUser = (
  overrides: Partial<AdminUserTableRow> & Pick<AdminUserTableRow, "email">,
): AdminUserTableRow => ({
  id: overrides.email,
  email: overrides.email,
  auth_provider: "google",
  access_status: "active",
  access_source: "paid",
  access_expires_at: null,
  trial_started_at: null,
  converted_to_paid_at: null,
  beta_invite_sent_at: null,
  blocked: false,
  is_super_admin: false,
  created_at: 1,
  last_login_at: null,
  last_desktop_app_version: null,
  last_desktop_seen_at: null,
  ...overrides,
});

describe("admin users table", () => {
  const now = 2_000_000;
  const users = [
    makeUser({
      email: "beta@example.com",
      access_source: "beta",
      access_status: "inactive",
      last_desktop_app_version: "0.2.9",
      last_desktop_seen_at: now - 100,
    }),
    makeUser({
      email: "admin@example.com",
      blocked: true,
      is_super_admin: true,
      access_expires_at: now - 10,
      last_login_at: now - 20,
      last_desktop_app_version: "0.2.10",
      last_desktop_seen_at: now - 5,
    }),
    makeUser({
      email: "trial@example.com",
      access_source: "trial",
      access_status: "trialing",
      access_expires_at: now + 86_400,
      last_login_at: now - 10,
    }),
  ];

  it("searches visible labels and combines multiple search terms", () => {
    expect(users.filter((user) => matchesAdminUserSearch(user, "beta 0.2.9", now)))
      .toHaveLength(1);
    expect(users.filter((user) => matchesAdminUserSearch(user, "blocked admin", now)))
      .toEqual([users[1]]);
    expect(users.filter((user) => matchesAdminUserSearch(user, "trial", now)))
      .toEqual([users[2]]);
  });

  it("sorts text naturally in either direction", () => {
    expect(sortAdminUsers(users, "email", "asc").map((user) => user.email)).toEqual([
      "admin@example.com",
      "beta@example.com",
      "trial@example.com",
    ]);
    expect(sortAdminUsers(users, "desktop", "desc").map((user) => user.email)).toEqual([
      "admin@example.com",
      "beta@example.com",
      "trial@example.com",
    ]);
  });

  it("keeps missing dates at the bottom for both date directions", () => {
    expect(sortAdminUsers(users, "lastLogin", "asc").at(-1)?.email).toBe(
      "beta@example.com",
    );
    expect(sortAdminUsers(users, "lastLogin", "desc").at(-1)?.email).toBe(
      "beta@example.com",
    );
  });

  it("uses the email badge as the sole access indicator for admin-only accounts", () => {
    const admin = makeUser({
      email: "admin-only@example.com",
      is_super_admin: true,
      access_source: "none",
      access_status: "inactive",
    });

    expect(hasAdminAccessOverride(admin)).toBe(true);
    expect(getAdminUserAccessLabel(admin)).toBe("—");
    expect(getAdminUserStatusLabel(admin)).toBe("—");
  });
});
