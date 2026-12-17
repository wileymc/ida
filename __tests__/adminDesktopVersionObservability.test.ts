import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const readSource = (path: string) =>
  readFileSync(resolve(process.cwd(), path), "utf8");

describe("admin desktop version observability", () => {
  it("derives the latest signed-in desktop client from Tauri telemetry", () => {
    const analytics = readSource("server/src/analytics.rs");

    expect(analytics).toContain("get_latest_desktop_clients");
    expect(analytics).toContain("event_data->>'source' = 'tauri'");
    expect(analytics).toContain("DISTINCT ON (LOWER(TRIM(user_email)))");
  });

  it("includes desktop version and last-seen fields in the admin users response", () => {
    const route = readSource("server/src/analytics_routes.rs");
    const dashboard = readSource("src/components/AdminAnalyticsDashboard.tsx");

    expect(route).toContain('"last_desktop_app_version"');
    expect(route).toContain('"last_desktop_seen_at"');
    expect(dashboard).toContain("user.last_desktop_app_version");
    expect(dashboard).toContain("user.last_desktop_seen_at");
  });

  it("records the desktop version immediately after a successful sign-in", () => {
    const app = readSource("src/App.tsx");
    const telemetry = readSource("src/hooks/useTelemetry.ts");

    expect(telemetry).toContain("desktop_authenticated: { user_email: string }");
    expect(app).toContain('telemetry.trackEvent("desktop_authenticated"');
    expect(app).toContain("user_email: info.email");
  });
});
