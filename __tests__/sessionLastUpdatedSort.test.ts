import { describe, expect, it } from "bun:test";

const appSrc = await Bun.file("src/App.tsx").text();
const sessionCardsViewSrc = await Bun.file(
  "src/components/SessionCardsView.tsx",
).text();
const sessionQueryDefaultsSrc = await Bun.file(
  "src/lib/sessionQueryDefaults.ts",
).text();
const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const tauriSessionsSrc = await Bun.file("src-tauri/src/sessions.rs").text();

describe("meeting last-updated sorting", () => {
  it("offers and persists the recently updated sort option", () => {
    expect(sessionCardsViewSrc).toContain('return "Recently Updated"');
    expect(sessionCardsViewSrc).toContain('"updated-desc",');
    expect(sessionQueryDefaultsSrc).toContain('value === "updated-desc"');
  });

  it("sorts before pagination in both desktop and web builds", () => {
    expect(tauriSessionsSrc).toContain(
      "COALESCE(s.updated_at, s.created_at) DESC",
    );
    expect(browserPlatformSrc).toContain('case "updated-desc"');
    expect(browserPlatformSrc).toContain(
      "rightUpdatedAt - leftUpdatedAt",
    );
  });

  it("keeps meeting detail navigation in the same order", () => {
    expect(appSrc).toContain('case "updated-desc"');
    expect(appSrc).toContain("b.updated_at ?? b.created_at");
    expect(browserPlatformSrc).toContain("updated_at: s.updated_at");
  });
});
