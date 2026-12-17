import { describe, expect, it } from "bun:test";
import {
  personHasEmail,
  personAvatarSeed,
  readPersonIdentity,
} from "../src/utils/personIdentity";
import {
  emailPersonNameUpdate,
  getEmailPersonNameSuggestions,
  resolveEmailSender,
} from "../src/utils/emailPeople";
import type { AccountPersonRecord, AccountEmailPreview } from "../src/types";

const person: AccountPersonRecord = {
  id: "link",
  person_id: "daniel",
  vault_id: "workspace",
  account_id: "account",
  canonical_email: "daniel.rodriguez@customer.test",
  person_name: "Drodriguez",
  person_title: null,
  is_internal: false,
  internal_user_email: null,
  override_role: null,
  created_at: 1,
  updated_at: 1,
  person_identity: JSON.stringify({
    emails: [
      { email: "drodriguez@customer.test", retired: true },
      { email: "daniel.rodriguez@customer.test", retired: false },
    ],
    avatar_seed: "drodriguez@customer.test",
    merged_ids: ["duplicate"],
  }),
};
const email: AccountEmailPreview = {
  id: "email",
  thread_id: "thread",
  from_email: person.canonical_email,
  from_name: "Daniel Rodriguez",
  direction: "incoming",
  to_emails: ["rep@ida.test"],
  subject: "Review",
  sent_at: 10,
  body_preview: "Who owns the security review?",
  gmail_url: "https://mail.google.com/mail/u/0/#all/email",
};

describe("one person with multiple email addresses", () => {
  it("keeps legacy single-address records working and tolerates malformed metadata", () => {
    for (const identity of [null, "", "bad json", "null", "[]"]) {
      const legacy = {
        canonical_email: " NAME@CUSTOMER.TEST ",
        person_identity: identity,
      };
      expect(personHasEmail(legacy, "name@customer.test")).toBe(true);
      expect(readPersonIdentity(legacy).emails).toEqual([
        { email: "name@customer.test", retired: false },
      ]);
    }
  });
  it("matches active and retired aliases exactly, without guessing names or stripping plus tags", () => {
    expect(personHasEmail(person, " DRODRIGUEZ@CUSTOMER.TEST ")).toBe(true);
    expect(personHasEmail(person, person.canonical_email)).toBe(true);
    expect(personHasEmail(person, "daniel.rodriguez+sales@customer.test")).toBe(
      false,
    );
    expect(personHasEmail(person, "drodriquez@customer.test")).toBe(false);
    expect(personHasEmail(person, "")).toBe(false);
  });
  it("uses the same card and avatar seed for every address and primary-address change", () => {
    for (const address of [
      person.canonical_email,
      "drodriguez@customer.test",
    ]) {
      const sender = resolveEmailSender(
        { ...email, from_email: address },
        "rep@ida.test",
        [person],
      );
      expect(sender.personId).toBe("daniel");
      expect(sender.avatarSeed).toBe("drodriguez@customer.test");
    }
    expect(
      personAvatarSeed({ ...person, canonical_email: "new@customer.test" }),
    ).toBe("drodriguez@customer.test");
    expect(
      resolveEmailSender(email, "rep@ida.test", []).personId,
    ).toBeUndefined();
  });
  it("can improve a name from an explicitly linked alias without changing the primary email", () => {
    const suggestion = getEmailPersonNameSuggestions(
      [email],
      [person],
      "workspace",
    )[0];
    expect(suggestion.suggestedName).toBe("Daniel Rodriguez");
    expect(
      emailPersonNameUpdate(suggestion, person, "workspace")?.canonicalEmail,
    ).toBe(person.canonical_email);
    expect(
      getEmailPersonNameSuggestions(
        [email],
        [{ ...person, person_name: "Dan R." }],
        "workspace",
      ),
    ).toEqual([]);
  });
});
