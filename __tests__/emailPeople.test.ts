import { describe, expect, it } from "bun:test";
import type {
  AccountEmailPreview,
  AccountPersonRecord,
  OrgUser,
} from "../src/types";
import {
  emailPersonNameUpdate,
  getEmailPersonNameSuggestions,
  isEmailDerivedPersonName,
  personAvatarIdentity,
  resolveEmailSender,
} from "../src/utils/emailPeople";

const person: AccountPersonRecord = {
  id: "account-link",
  person_id: "daniel",
  vault_id: "workspace",
  account_id: "account",
  canonical_email: "drodrigues@customer.test",
  person_name: "Drodrigues",
  person_title: "Security lead",
  is_internal: false,
  internal_user_email: null,
  override_role: "Champion",
  created_at: 1,
  updated_at: 1,
};
const email: AccountEmailPreview = {
  id: "message",
  thread_id: "thread",
  from_email: "drodrigues@customer.test",
  from_name: "Daniel Rodriguez",
  direction: "incoming",
  to_emails: ["rep@ida.test"],
  subject: "Security",
  sent_at: 100,
  body_preview: "Who will own the review?",
  gmail_url: "https://mail.google.com/mail/u/0/#all/message",
};
const suggest = (emails = [email], people = [person]) =>
  getEmailPersonNameSuggestions(emails, people, "workspace");

describe("email-backed People names", () => {
  it("matches Daniel to Drodrigues by exact email, ignoring case and surrounding whitespace", () => {
    const suggestions = suggest([
      { ...email, from_email: " DRODRIGUES@CUSTOMER.TEST " },
    ]);
    expect(suggestions).toEqual([
      {
        personId: "daniel",
        email: "drodrigues@customer.test",
        currentName: "Drodrigues",
        suggestedName: "Daniel Rodriguez",
        messageId: "message",
      },
    ]);
    expect(person.person_name).toBe("Drodrigues");
  });
  it("never fuzzy-matches a name, address, plus alias, domain, or another workspace", () => {
    for (const address of [
      "drodriguez@customer.test",
      "drodrigues+sales@customer.test",
      "drodrigues@other.test",
      "",
    ]) {
      expect(suggest([{ ...email, from_email: address }])).toEqual([]);
    }
    expect(suggest([email], [{ ...person, vault_id: "other" }])).toEqual([]);
    expect(suggest([email], [])).toEqual([]);
  });
  it("only improves blank or email-derived placeholders", () => {
    for (const name of [
      null,
      "",
      "  ",
      "DRODRIGUES",
      "drodrigues@customer.test",
    ]) {
      expect(suggest([email], [{ ...person, person_name: name }])).toHaveLength(
        1,
      );
    }
    expect(
      isEmailDerivedPersonName(
        "Daniel Rodriguez",
        "daniel.rodriguez@customer.test",
      ),
    ).toBe(false);
    expect(
      isEmailDerivedPersonName("D Rodriguez", "d_rodriguez@customer.test"),
    ).toBe(true);
    for (const name of [
      "Dan",
      "Daniel Rodrigues",
      "Daniel Rodriguez",
      "Daniel R.",
    ]) {
      expect(suggest([email], [{ ...person, person_name: name }])).toEqual([]);
    }
    const readable = { ...person, canonical_email: "daniel.rodriguez@customer.test", person_name: "Daniel Rodriguez" };
    expect(suggest([{ ...email, from_email: readable.canonical_email, from_name: "Dan Rodriguez" }], [readable])).toEqual([]);
  });
  it("only trusts credible From display names, never body text, decoration, or addresses", () => {
    for (const name of [
      null,
      "",
      "drodrigues",
      "Daniel",
      "Sales Team",
      "Customer Support",
      "Daniel Rodriguez LLC",
      "<b>Daniel Rodriguez</b>",
      "Daniel https://example.test",
      "Daniel \u202eRodriguez",
    ]) {
      expect(
        suggest([
          {
            ...email,
            from_name: name,
            body_preview: "My name is Daniel Rodriguez.",
          },
        ]),
      ).toEqual([]);
    }
    expect(
      suggest([{ ...email, from_name: "María José O’Neill" }])[0].suggestedName,
    ).toBe("María José O’Neill");
    expect(
      suggest(
        [{ ...email, from_email: "", from_name: "Daniel Rodriguez" }],
        [{ ...person, canonical_email: "", person_name: null }],
      ),
    ).toEqual([]);
  });
  it("uses the newest credible header and deduplicates existing canonical people", () => {
    const emails = [
      { ...email, id: "latest", from_name: "drodrigues", sent_at: 300 },
      { ...email, id: "newer", from_name: "Daniel Rodrigues", sent_at: 200 },
      email,
    ];
    expect(suggest(emails, [person, { ...person, id: "second-link" }])).toEqual(
      [
        {
          personId: "daniel",
          email: person.canonical_email,
          currentName: person.person_name,
          suggestedName: "Daniel Rodrigues",
          messageId: "newer",
        },
      ],
    );
    expect(emails[0].id).toBe("latest");
  });
  it("preserves metadata when approving a name on a fresh record", () => {
    const fresh = {
      ...person,
      person_title: "VP Security",
      is_internal: true,
      internal_user_email: person.canonical_email,
    };
    const update = emailPersonNameUpdate(suggest()[0], fresh, "workspace");
    expect(update).toEqual({
      id: "daniel",
      vaultId: "workspace",
      canonicalEmail: person.canonical_email,
      name: "Daniel Rodriguez",
      title: "VP Security",
      isInternal: true,
      internalUserEmail: person.canonical_email,
    });
    expect(fresh.override_role).toBe("Champion");
    expect(fresh.person_name).toBe("Drodrigues");
  });
  it("rejects stale suggestions after a manual name change or a changed identity", () => {
    const suggestion = suggest()[0];
    for (const fresh of [
      { ...person, person_name: "Dan R." },
      { ...person, person_id: "someone-else" },
      { ...person, canonical_email: "different@customer.test" },
      { ...person, vault_id: "other" },
    ]) {
      expect(emailPersonNameUpdate(suggestion, fresh, "workspace")).toBeNull();
    }
    expect(
      emailPersonNameUpdate(
        { ...suggestion, suggestedName: "Support Team" },
        person,
        "workspace",
      ),
    ).toBeNull();
  });
});

describe("shared sender identity", () => {
  it("shows the header name but shares People initials until a suggestion is saved", () => {
    const sender = resolveEmailSender(email, "rep@ida.test", [person]);
    expect(sender.label).toBe("Daniel Rodriguez");
    expect(personAvatarIdentity(sender.email, sender.avatarName)).toEqual(
      personAvatarIdentity(person.canonical_email, person.person_name!),
    );
    expect(personAvatarIdentity(sender.email, sender.avatarName).initials).toBe(
      "D",
    );
    const updated = { ...person, person_name: "Daniel Rodriguez" };
    const after = resolveEmailSender(email, "rep@ida.test", [updated]);
    expect(personAvatarIdentity(after.email, after.avatarName)).toEqual(
      personAvatarIdentity(updated.canonical_email, updated.person_name),
    );
    expect(personAvatarIdentity(after.email, after.avatarName).initials).toBe(
      "DR",
    );
    expect(personAvatarIdentity(after.email, after.avatarName).color).toBe(
      personAvatarIdentity(sender.email, sender.avatarName).color,
    );
  });
  it("prefers a curated People name without changing original headers", () => {
    expect(
      resolveEmailSender(email, "rep@ida.test", [
        { ...person, person_name: "Dan Rodrigues" },
      ]).label,
    ).toBe("Dan Rodrigues");
    expect(email.from_name).toBe("Daniel Rodriguez");
  });
  it("uses the org photo and same avatar name while labeling only the signed-in sender You", () => {
    const orgUser: OrgUser = {
      email: person.canonical_email,
      name: "Daniel Rodriguez",
      picture: "https://example.test/photo",
      can_read: true,
      can_write: true,
      can_admin: false,
    };
    const sender = resolveEmailSender(
      email,
      ` ${person.canonical_email.toUpperCase()} `,
      [person],
      [orgUser],
    );
    expect(sender).toMatchObject({
      label: "You",
      avatarName: orgUser.name,
      isInternal: true,
      photo: orgUser.picture,
    });
    expect(
      resolveEmailSender(email, "rep@ida.test", [person], [orgUser]).label,
    ).toBe("Daniel Rodriguez");
    expect(
      resolveEmailSender({ ...email, from_email: "", from_name: null }, ""),
    ).toMatchObject({ label: "Unknown sender", isInternal: false });
  });
  it("keeps avatar colors email-seeded and provides safe initials fallbacks", () => {
    expect(
      personAvatarIdentity(" DANIEL@CUSTOMER.TEST ", "Daniel Rodriguez"),
    ).toEqual(personAvatarIdentity("daniel@customer.test", "Daniel Rodriguez"));
    expect(personAvatarIdentity("", "").initials).toBe("?");
    expect(
      personAvatarIdentity("x@customer.test", " María   José ").initials,
    ).toBe("MJ");
  });
  it("wires the shared avatars and explicit People mutation without adding email refetches", async () => {
    const overview = await Bun.file(
      new URL("../src/components/AccountOverview.tsx", import.meta.url),
    ).text();
    const reader = await Bun.file(
      new URL("../src/components/AccountEmailSection.tsx", import.meta.url),
    ).text();
    expect(overview).toContain("<PersonAvatar");
    expect(reader.match(/<PersonAvatar/g)).toHaveLength(2);
    expect(overview).toContain("people={accountPeopleData}");
    expect(overview).toContain(
      "onNameSuggestions={handleEmailNameSuggestions}",
    );
    expect(/invoke<AccountPersonRecord\[\]>\(\s*"get_account_people"/.test(overview)).toBe(true);
    expect(overview).toContain(
      "emailPersonNameUpdate(suggestion, person, vaultId)",
    );
    expect(overview).toContain("upsertPersonMutation.mutateAsync(update)");
    expect(overview).toContain("overrideRole: person.override_role ?? null");
    expect(reader).not.toContain("upsert_person");
    expect(reader).not.toContain("useAccountPeopleQuery");
  });
});
