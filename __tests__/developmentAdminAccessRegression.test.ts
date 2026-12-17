import { describe, expect, it } from "bun:test";

const app = await Bun.file("src/App.tsx").text();
const adminServer = await Bun.file("server/src/admin.rs").text();
const envExample = await Bun.file("server/.env.example").text();

describe("development admin access", () => {
  it("keeps privilege decisions out of the frontend", () => {
    expect(app).not.toContain("DEVELOPMENT_SUPER_ADMIN_EMAIL");
    expect(app).not.toContain("hasDevelopmentAdminAccess");
    expect(app).toContain('invoke<boolean>("check_super_admin")');
  });

  it("uses explicit server-only non-production configuration", () => {
    expect(adminServer).toContain('std::env::var("DEV_SUPER_ADMIN_EMAILS")');
    expect(adminServer).toContain('"dev" | "development" | "local" | "staging" | "test"');
    expect(adminServer).toContain('Some("production")');
    expect(envExample).toContain("DEV_SUPER_ADMIN_EMAILS=admin@example.com");
    expect(envExample).not.toMatch(/^DEV_SUPER_ADMIN_EMAILS=/m);
  });
});
