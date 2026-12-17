import { describe, expect, test } from "bun:test";
import { normalizeHunterContacts } from "../src/lib/hunter";

const prospectsViewSource = await Bun.file(
  "src/components/prospects/ProspectsView.tsx",
).text();
const accountOverviewSource = await Bun.file(
  "src/components/AccountOverview.tsx",
).text();
const findPeopleModalSource = await Bun.file(
  "src/components/FindPeopleModal.tsx",
).text();
const serverProxySource = await Bun.file("server/src/proxy.rs").text();
const tauriSource = await Bun.file("src-tauri/src/lib.rs").text();

describe("Hunter contact normalization", () => {
  test("normalizes, deduplicates, and preserves review evidence", () => {
    const contacts = normalizeHunterContacts({
      data: {
        emails: [
          {
            value: "Ada@Example.com",
            first_name: "Ada",
            last_name: "Lovelace",
            position: "VP Engineering",
            department: "it",
            seniority: "executive",
            confidence: 94,
            verification: { status: "valid" },
            linkedin: "https://www.linkedin.com/in/ada",
            sources: [
              {
                domain: "example.com",
                uri: "https://example.com/team/ada",
                extracted_on: "2025-01-01",
                last_seen_on: "2026-01-01",
              },
            ],
          },
          { value: "ada@example.com" },
          { value: "not-an-email" },
        ],
      },
    });

    expect(contacts).toHaveLength(1);
    expect(contacts[0]).toMatchObject({
      email: "ada@example.com",
      name: "Ada Lovelace",
      position: "VP Engineering",
      confidence: 94,
      verificationStatus: "valid",
    });
    expect(contacts[0].sources[0]?.uri).toBe(
      "https://example.com/team/ada",
    );
  });

  test("returns an empty list for malformed responses", () => {
    expect(normalizeHunterContacts(null)).toEqual([]);
    expect(normalizeHunterContacts({ data: { emails: "nope" } })).toEqual([]);
  });

  test("keeps Hunter credentials server-side and reviews contacts before saving", () => {
    expect(serverProxySource).toContain("HUNTER_API_KEY");
    expect(serverProxySource).toContain("https://api.hunter.io/v2/domain-search");
    expect(tauriSource).toContain("find_hunter_contacts");
    expect(tauriSource).toContain("response_body.trim()");
    expect(prospectsViewSource).toContain("Find people");
    expect(prospectsViewSource).toContain("FindPeopleModal");
    expect(accountOverviewSource).toContain('label="Find people"');
    expect(findPeopleModalSource).toContain("selectedEmails");
    expect(findPeopleModalSource).toContain("toastError(contactSearchErrorMessage(error))");
    expect(findPeopleModalSource).not.toContain("find-people-error");
    expect(prospectsViewSource).not.toContain("may consume Hunter credits");
    expect(prospectsViewSource).not.toContain(
      "void searchHunterContacts(account);",
    );
    expect(findPeopleModalSource).not.toContain("api.hunter.io");
  });
});
