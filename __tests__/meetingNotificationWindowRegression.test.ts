import { describe, expect, it } from "bun:test";

const meetingNotificationsSrc = await Bun.file(
  "src/hooks/useMeetingNotifications.ts",
).text();
const tauriSrc = await Bun.file("src-tauri/src/lib.rs").text();

describe("meeting notification window regression coverage", () => {
  it("shows meeting popups as non-activating panels", () => {
    expect(meetingNotificationsSrc.match(/focusable: false/g)).toHaveLength(2);
    expect(meetingNotificationsSrc.match(/visible: false/g)).toHaveLength(2);
    expect(meetingNotificationsSrc).toContain(
      'invoke("show_notification_window", { label: windowLabel })',
    );
    expect(tauriSrc).toContain("nonactivating_panel()");
    expect(tauriSrc).toContain("panel.show()");
  });

  it("allows auxiliary notification windows to close instead of hiding them", () => {
    expect(tauriSrc).toContain(
      "if should_monitor_main_window_label(window.label())",
    );
    expect(tauriSrc).toContain(".to_window()");
  });
});
