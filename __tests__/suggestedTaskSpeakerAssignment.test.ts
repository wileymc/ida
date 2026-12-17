import { describe, expect, it } from "bun:test";

const gongSrc = await Bun.file("server/src/gong.rs").text();
const tauriChatSrc = await Bun.file("src-tauri/src/chat.rs").text();
const tauriLibSrc = await Bun.file("src-tauri/src/lib.rs").text();
const platformSrc = await Bun.file("src/lib/platform.ts").text();

describe("suggested task speaker assignment", () => {
  it("preserves Gong party names on imported transcript turns", () => {
    expect(gongSrc).toContain("let speakers = speaker_names(call)");
    expect(gongSrc).toContain(".get(&monologue.speaker_id)");
    expect(gongSrc).toContain("transcript_speakers.push(speaker)");
    expect(gongSrc).toContain(".bind(&transcript_speakers)");
  });

  it("uses linked-account assignees as the desktop assignment allowlist", () => {
    const start = tauriLibSrc.indexOf("async fn suggest_session_tasks(");
    const end = tauriLibSrc.indexOf(
      "// =============================================================================",
      start,
    );
    const handler = tauriLibSrc.slice(start, end);

    expect(handler).toContain(".get_session(&session_id)");
    expect(handler).toContain(".get_account(&account_id)");
    expect(handler).toContain("account_assignee_emails");
    expect(handler).toContain("allowed_emails_by_lower");
  });

  it("tells the model about verified speaker-to-assignee matches", () => {
    expect(tauriChatSrc).toContain("Verified transcript speaker matches:");
    expect(tauriChatSrc).toContain(
      "Use a verified transcript-speaker match when that speaker explicitly commits to or owns the task.",
    );
    expect(tauriChatSrc).toContain(
      "A person speaking is not enough by itself",
    );
  });

  it("keeps the browser fallback scoped to linked-account assignees", () => {
    const start = platformSrc.indexOf('case "suggest_session_tasks"');
    const end = platformSrc.indexOf(
      'case "get_session_pinned_resources"',
      start,
    );
    const handler = platformSrc.slice(start, end);

    expect(handler).toContain("linkedAccount?.assignees");
    expect(handler).toContain("accountAssigneeSet");
    expect(handler).toContain("speakerMatches.length === 1");
  });
});
