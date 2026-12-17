import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";

const read = (path: string) => readFileSync(path, "utf8");
const retiredServerRolloutFlag = ["GMAIL", "INTEGRATION", "ENABLED"].join("_");
const retiredFrontendRolloutFlag = [
  "VITE",
  "ENABLE",
  "GMAIL",
  "ACCOUNT",
  "EMAILS",
].join("_");

describe("read-only Gmail account email integration", () => {
  it("uses the shared account empty state and hides empty pagination counts", () => {
    const reader = read("src/components/AccountEmailSection.tsx");
    expect(reader).toContain('from "./AnimatedSplashLogo"');
    expect(reader).toContain(
      "emails.length === 0 && (query.isPending || query.isFetching)",
    );
    expect(reader).toContain('aria-label="Loading email conversations"');
    expect(reader).toContain("<AnimatedSplashLogo");
    expect(reader).not.toContain("Checking conversations…");
    expect(reader).toContain(
      '<div className="account-panel__empty-inline account-panel__empty-inline--compact account-panel__empty-inline--short">',
    );
    expect(reader).toContain("<p>No conversations with this account yet.</p>");
    expect(reader).toContain("conversationCount > visibleConversationCount || query.hasNextPage");
    expect(reader).not.toContain(
      "{(emails.length > 0 || query.hasNextPage) && (",
    );
  });

  it("routes the default desktop dev command to the local server", () => {
    const packageJson = JSON.parse(read("package.json")) as {
      scripts: Record<string, string>;
    };

    expect(packageJson.scripts["tauri:dev"]).toBe("bun run tauri:dev:local");
    expect(packageJson.scripts["tauri:dev:local"]).toContain(
      "IDA_SERVER_URL=http://localhost:3000",
    );
    expect(packageJson.scripts["tauri:dev:staging"]).toBeUndefined();
  });

  it("uses the workspace feature as the only account-email rollout boundary", () => {
    const server = read("server/src/oauth.rs");
    const desktop = read("src-tauri/src/oauth.rs");
    const desktopBuild = read("src-tauri/build.rs");
    const desktopConfig = read("src-tauri/tauri.conf.json");
    const overview = read("src/components/AccountOverview.tsx");
    const webappConfig = read("vite.config.webapp.ts");
    const packageJson = read("package.json");

    expect(server).toContain("https://www.googleapis.com/auth/gmail.readonly");
    expect(server).toContain("account_email_enabled(vault_id)");
    expect(desktop).toContain("https://www.googleapis.com/auth/gmail.readonly");
    expect(overview).toContain("{workspaceAccountEmailEnabled && (");
    for (const source of [
      server,
      desktop,
      desktopBuild,
      desktopConfig,
      overview,
      webappConfig,
      packageJson,
    ]) {
      expect(source).not.toContain(retiredServerRolloutFlag);
      expect(source).not.toContain(retiredFrontendRolloutFlag);
    }
  });

  it("wires the server route through both runtime surfaces", () => {
    const server = read("server/src/oauth.rs");
    const tauriOauth = read("src-tauri/src/oauth.rs");
    const tauriHandler = read("src-tauri/src/lib.rs");
    const platform = read("src/lib/platform.ts");

    expect(server).toContain(
      '.routes(routes!(gmail_account_emails))',
    );
    expect(tauriOauth).toContain("pub async fn get_account_emails(");
    expect(tauriHandler).toContain("oauth::get_account_emails");
    expect(platform).toContain('case "get_account_emails"');
    expect(platform).toContain(
      'buildBrowserApiUrl("/api/auth/gmail/account-emails")',
    );
    expect(platform).toContain('credentials: "include"');
    expect(server).toContain(".routes(routes!(gmail_account_email_page))");
    expect(tauriOauth).toContain("pub async fn get_account_email_page(");
    expect(tauriHandler).toContain("oauth::get_account_email_page");
    expect(platform).toContain('case "get_account_email_page"');
    expect(server).toContain('header::CACHE_CONTROL, "no-store"');
  });

  it("imports pasted CID images through the private workspace image pipeline", () => {
    const reader = read("src/components/AccountEmailSection.tsx");
    const types = read("src/types/index.ts");
    const server = read("server/src/oauth.rs");
    const desktop = read("src-tauri/src/oauth.rs");
    const desktopCommands = read("src-tauri/src/lib.rs");
    const platform = read("src/lib/platform.ts");

    expect(types).toContain("AccountEmailInlineImage");
    expect(server).toContain("html_inline_image_references");
    expect(server).toContain("gmail_account_email_inline_image");
    expect(server).toContain("requested_inline_image");
    expect(server).toContain('.push(&image.attachment_id)');
    expect(server).toContain('split_once(\':\')');
    expect(server).not.toContain('src.starts_with("http").then');
    expect(desktop).toContain("get_account_email_inline_image");
    expect(desktopCommands).toContain("oauth::get_account_email_inline_image");
    expect(platform).toContain('case "get_account_email_inline_image"');
    expect(reader).toContain('"get_account_email_inline_image"');
    expect(reader).toContain("contentId: image.content_id");
    expect(desktop).toContain('.append_pair("content_id", &content_id)');
    expect(platform).toContain(
      'url.searchParams.set("content_id", String(args?.contentId ?? ""))',
    );
    expect(reader).toContain('"upload_note_image"');
    expect(reader).toContain('"resolve_note_image"');
    expect(reader).toContain("email.inline_images");
  });

  it("keeps email reading text-only, caches pages in memory, and explicitly opts in for AI", () => {
    const reader = read("src/components/AccountEmailSection.tsx");
    const panel = read("src/components/panels/AgentChatPanel.tsx");
    expect(reader).not.toContain("dangerouslySetInnerHTML");
    expect(reader).toContain("...ACCOUNT_EMAIL_CACHE_POLICY");
    expect(reader).not.toContain("gcTime: 0");
    expect(reader).toContain("formatEmailThreadContext");
    expect(reader).toContain("useInfiniteQuery");
    expect(reader).toContain("getNextPageParam");
    expect(reader).toContain("useCreateAccountTaskMutation");
    expect(reader).toContain('title="Set follow-up"');
    expect(reader).not.toContain("LuInfo");
    expect(panel).toContain("ACCOUNT_EMAIL_CONTEXT_EVENT");
    expect(panel).toContain('context.origin !== "email"');
  });

  it("includes sent and received mail while suppressing calendar scheduling messages", () => {
    const server = read("server/src/oauth.rs");
    const overview = read("src/components/AccountOverview.tsx");

    expect(server).not.toContain('.append_pair("labelIds", "INBOX")');
    expect(server).toContain('format!("from:(@{})", domain)');
    expect(server).toContain('format!("to:(@{})", domain)');
    expect(server).toContain("is_calendar_scheduling_message(&message)");
  });

  it("keeps compact status alongside sender and explicit last-sent time", () => {
    const reader = read("src/components/AccountEmailSection.tsx");
    expect(reader).toContain('className="email-inbox__metadata"');
    expect(reader).toContain("emailActivityLabel(source)");
    expect(reader).toContain('label = "Waiting on customer"');
    expect(reader).toContain('label = "Reply needed"');
    expect(reader).toContain('label = "Review sent reply"');
    expect(reader).not.toContain("Check questions");
    expect(reader).not.toContain("No customer reply since");
    expect(reader).not.toContain("shortAge(");
  });

  it("keeps recipients and attachments in one opt-in thread inspection surface", () => {
    const reader = read("src/components/AccountEmailSection.tsx");
    expect(reader).toContain("function EmailThreadDetails");
    expect(reader).toContain("Thread details & attachments");
    expect(reader).toContain("Originals open in Gmail.");
    expect(reader).toContain("Files are saved to Pinned Resources");
    expect(reader).toContain("emailBodyParagraphs(text)");
    expect(reader).not.toContain("EmailMessageExtras");
    expect(reader).not.toContain("email-inbox__message-tools");
    const message = reader
      .split("function EmailMessage(")[1]
      .split("function EmailThreadDetails(")[0];
    expect(message).not.toContain("<button");
    expect(message).not.toContain("attachments");
    expect(message).not.toContain("<details");
    expect(message).not.toContain("<summary");
  });

  it("uses a focused chronological reader with metadata actions and no original-email view", () => {
    const reader = read("src/components/AccountEmailSection.tsx");
    const css = read("src/components/AccountEmailSection.css");
    expect(reader).not.toContain("Original email");
    expect(reader).not.toContain("email.original_text");
    expect(reader).not.toContain("<details");
    expect(reader).not.toContain("initialOpen");
    expect(reader).toContain("reading.messages.map");
    expect(reader).toContain("emailReadingWindow");
    expect(reader).toContain("EmailThreadAccordionItem");
    expect(reader).toContain("aria-expanded={expanded}");
    expect(reader).not.toContain('label="Conversations"');
    expect(reader.match(/aria-label="Conversation actions"/g)).toHaveLength(1);
    expect(reader).toContain("More thread options");
    expect(reader).toContain("Show ");
    expect(css).not.toContain("position: sticky;");
    expect(css).not.toContain("backdrop-filter");
    expect(reader).not.toContain("email-inbox__filters");
    expect(css).not.toContain("email-inbox__message-tools");
    const row = reader
      .split("function EmailThreadRow(")[1]
      .split("function EmailThreadReader(")[0];
    expect(row).toContain("EmailThreadActions");
    expect(row).toContain("onFollowUp");
    expect(reader).not.toContain('className="email-reader__toolbar"');
  });

  it("preserves Gmail list metadata for searches with no matching messages", () => {
    const server = read("server/src/oauth.rs");
    expect(server).not.toContain('.append_pair("fields", "messages(id)")');
    const gmailRequest = server
      .split("async fn request_google_gmail_json(")[1]
      .split("fn normalize_account_domains(")[0];
    expect(gmailRequest).not.toContain(".text().await.unwrap_or_default()");
    expect(gmailRequest).toContain("body.trim().is_empty()");
  });
});
