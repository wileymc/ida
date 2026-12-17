import { describe, expect, it } from "bun:test";

const serverDbSrc = await Bun.file("server/src/db.rs").text();
const accountCardsViewSrc = await Bun.file("src/components/AccountCardsView.tsx").text();
const browserPlatformSrc = await Bun.file("src/lib/platform.ts").text();
const tauriLibSrc = await Bun.file("src-tauri/src/lib.rs").text();
const serverOauthSrc = await Bun.file("server/src/oauth.rs").text();
const accountResearchSrc = await Bun.file("server/src/account_research.rs").text();

describe("workspace account visibility", () => {
  it("syncs workspace accounts while keeping sessions owner- or share-scoped", () => {
    const accountStart = serverDbSrc.indexOf("let visible_account_ids");
    const accountEnd = serverDbSrc.indexOf("let visible_session_ids", accountStart);
    const accountVisibility = serverDbSrc.slice(accountStart, accountEnd);

    expect(accountVisibility).toContain("WHERE a.vault_id = ANY($1)");
    expect(accountVisibility).toContain("AND a.deleted = false");
    expect(accountVisibility).not.toContain("LOWER(a.owner_email)");
    expect(accountVisibility).not.toContain("account_shares");
    expect(accountVisibility).toContain(".bind(&accessible_vault_ids)");

    const sessionStart = serverDbSrc.indexOf("let visible_session_ids", accountEnd);
    const sessionEnd = serverDbSrc.indexOf("// Get accounts updated since timestamp", sessionStart);
    const sessionVisibility = serverDbSrc.slice(sessionStart, sessionEnd);

    expect(sessionVisibility).toContain("LOWER(s.owner_email) = LOWER($2)");
    expect(sessionVisibility).toContain("FROM session_shares ss");
    expect(sessionVisibility).toContain("WHERE s.vault_id = ANY($1)");
    expect(sessionVisibility).not.toContain("linked_account.assignees");
  });

  it("defaults the Accounts UI to an assignee-based Mine lens", () => {
    expect(accountCardsViewSrc).toContain("type AccountScope,");
    expect(accountCardsViewSrc).toContain('return "mine";');
    expect(accountCardsViewSrc).toContain("const accountAssignedToUser");
    expect(accountCardsViewSrc).toContain('accountScope === "mine" && currentUserEmail');
    expect(accountCardsViewSrc).toContain('key: "scope", label: "Scope"');
    expect(accountCardsViewSrc).toContain('activeFilterCategory === "scope"');
    expect(accountCardsViewSrc).not.toContain('className="accounts-scope-toggle"');
    expect(accountCardsViewSrc).toContain("No assigned accounts");
  });

  it("assigns manually created accounts to the current user by default", () => {
    const browserCreateStart = browserPlatformSrc.indexOf('case "create_account"');
    const browserCreateEnd = browserPlatformSrc.indexOf('case "update_account"', browserCreateStart);
    const browserCreate = browserPlatformSrc.slice(browserCreateStart, browserCreateEnd);

    expect(browserCreate).toContain("defaultAssigneeEmail");
    expect(browserCreate).toContain("fetchBrowserUserInfoFromApi()");
    expect(browserCreate).toContain("assignees: defaultAssigneeEmail ? [defaultAssigneeEmail] : []");

    const tauriCreateStart = tauriLibSrc.indexOf("async fn create_account(");
    const tauriCreateEnd = tauriLibSrc.indexOf("#[tauri::command]", tauriCreateStart + 1);
    const tauriCreate = tauriLibSrc.slice(tauriCreateStart, tauriCreateEnd);

    expect(tauriCreate).toContain("let default_assignees = get_active_profile_email(&app_handle)");
    expect(tauriCreate).toContain("db.set_account_assignees(&account.id, default_assignees)");
  });

  it("assigns calendar-created or calendar-linked accounts to the calendar owner", () => {
    const createStart = serverOauthSrc.indexOf("async fn get_or_create_account_for_domain");
    const createEnd = serverOauthSrc.indexOf("async fn run_server_calendar_sync", createStart);
    const calendarCreate = serverOauthSrc.slice(createStart, createEnd);

    expect(calendarCreate).toMatch(/create_calendar_account\(\s*state\.db\.get_pool\(\),\s*&user\.email,/);
    const insertStart = accountResearchSrc.indexOf("async fn create_calendar_account");
    const insertEnd = accountResearchSrc.indexOf("Ok(())", insertStart);
    const calendarInsert = accountResearchSrc.slice(insertStart, insertEnd);
    expect(calendarInsert).toContain("domain,assignees,created_at");
    expect(calendarInsert).toContain(".bind(domain).bind(json!([actor.trim().to_ascii_lowercase()]).to_string())");

    const seedStart = serverOauthSrc.indexOf("async fn seed_account_assignees_from_attendees");
    const seedEnd = serverOauthSrc.indexOf("async fn broadcast_pending_calendar_people_mutations", seedStart);
    const calendarAssigneeSeed = serverOauthSrc.slice(seedStart, seedEnd);

    expect(calendarAssigneeSeed).toContain(
      "let calendar_owner_email = user.email.trim().to_ascii_lowercase();",
    );
    expect(calendarAssigneeSeed).toContain("calendar_assignee_emails.push(calendar_owner_email);");
    expect(calendarAssigneeSeed).toContain("if !vault_member_emails.contains(&email)");
    expect(calendarAssigneeSeed).not.toContain("if vault_member_emails.is_empty()");
  });
});
