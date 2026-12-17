import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const readSource = (path: string) => readFileSync(join(root, path), "utf8");

describe("application settings update control", () => {
  it("reuses the left-nav update card and installs the available update", () => {
    const app = readSource("src/App.tsx");
    const settings = readSource("src/components/settings/SettingsView.tsx");
    const application = readSource(
      "src/components/settings/sections/ApplicationSection.tsx",
    );
    const leftNav = readSource("src/components/layout/LeftNav.tsx");

    expect(application).toContain('import { AppUpdateCard } from "../../AppUpdateCard"');
    expect(application).toContain("onInstallUpdate={onInstallUpdate}");
    expect(application).toContain("progress={updateProgress}");
    expect(leftNav).toContain("<AppUpdateCard");
    expect(settings).toContain("onInstallUpdate={onInstallUpdate}");
    expect(app).toContain("onInstallUpdate={installUpdate}");
  });
});
