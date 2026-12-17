// Synthetic UI-only server. PostgreSQL behavior is tested separately in server/tests/people_identity.rs.
import type { Person } from "../../src/types";
import { readPersonIdentity } from "../../src/utils/personIdentity";
export const identityFixturePeople: Person[] = [
  {
    id: "person-daniel",
    vault_id: "qa",
    canonical_email: "drodrigues@customer.test",
    name: "Drodrigues",
    title: "Security lead",
    is_internal: false,
    internal_user_email: null,
    created_at: 1,
    updated_at: 1,
  },
  {
    id: "person-alex",
    vault_id: "qa",
    canonical_email: "alex@customer.test",
    name: "Alex Rivera",
    title: "VP, Revenue Operations",
    is_internal: false,
    internal_user_email: null,
    created_at: 1,
    updated_at: 1,
  },
  {
    id: "person-duplicate",
    vault_id: "qa",
    canonical_email: "daniel.personal@customer.test",
    name: "Daniel Rodriguez",
    title: "VP Security",
    is_internal: false,
    internal_user_email: null,
    created_at: 1,
    updated_at: 1,
  },
];
export const fixtureRecords = () =>
  identityFixturePeople.map((person) => ({
    ...person,
    id: "link-" + person.id,
    person_id: person.id,
    account_id: "qa",
    person_name: person.name,
    person_title: person.title,
    override_role: null,
  }));
export function createIdentityFixtureApi() {
  let people = structuredClone(identityFixturePeople);
  let revision = 1;
  return (request: Record<string, unknown>, write: boolean) => {
    const person = people.find((item) => item.id === request.person_id);
    const source =
      people.find((item) => item.id === request.source_person_id) || null;
    if (!person)
      return {
        status: 404,
        body: { message: "Person no longer exists. Refresh." },
      };
    const conflicts = source
      ? (["name", "title"] as const)
          .filter(
            (key) => person[key] && source[key] && person[key] !== source[key],
          )
          .map((key) => ({
            key,
            label: key,
            target: person[key],
            source: source[key],
          }))
      : [];
    if (!write)
      return {
        status: 200,
        body: {
          person,
          source,
          conflicts,
          revision: String(revision),
          account_people: [],
          session_people: [],
        },
      };
    if (request.expected_revision !== String(revision))
      return {
        status: 409,
        body: { message: "People changed. Refresh details." },
      };
    const identity = readPersonIdentity(person);
    const address = String(request.email || "")
      .trim()
      .toLowerCase();
    const item = identity.emails.find((email) => email.email === address);
    const deleted: string[] = [];
    if (request.action === "update_profile") {
      for (const key of ["name", "title"] as const) {
        if (typeof request[key] === "string")
          person[key] = request[key].trim() || null;
      }
    } else if (
      request.action === "add_email" ||
      request.action === "edit_email"
    ) {
      const previous = String(request.previous_email || "")
        .trim()
        .toLowerCase();
      if (
        request.action === "edit_email" &&
        (!identity.emails.some((entry) => entry.email === previous) || item)
      )
        return {
          status: 400,
          body: { message: "Choose a new address that is not already linked." },
        };
      if (
        people.some(
          (p) =>
            p.id !== person.id &&
            readPersonIdentity(p).emails.some((e) => e.email === address),
        )
      )
        return {
          status: 409,
          body: {
            message:
              "Address already belongs to another person. Merge the records.",
          },
        };
      if (item) item.retired = false;
      else identity.emails.push({ email: address, retired: false });
      if (request.action === "edit_email") {
        identity.emails.find((entry) => entry.email === previous)!.retired =
          true;
        if (person.canonical_email === previous)
          person.canonical_email = address;
      }
    } else if (request.action === "set_primary" && item && !item.retired)
      person.canonical_email = address;
    else if (
      request.action === "retire_email" &&
      item &&
      address !== person.canonical_email
    )
      item.retired = true;
    else if (request.action === "merge" && source) {
      const choices = request.resolutions as Record<string, string>;
      if (conflicts.some((item) => !choices[item.key]))
        return { status: 400, body: { message: "Choose each conflict." } };
      for (const key of ["name", "title"] as const)
        if (choices[key] === "source") person[key] = source[key];
      identity.emails.push(...readPersonIdentity(source).emails);
      identity.merged_ids.push(source.id);
      people = people.filter((item) => item.id !== source.id);
      deleted.push(source.id);
    }
    person.person_identity = JSON.stringify(identity);
    person.updated_at = ++revision;
    return {
      status: 200,
      body: {
        people: [person],
        account_people: [],
        session_people: [],
        deleted_person_ids: deleted,
        deleted_account_person_ids: [],
        deleted_session_person_ids: [],
      },
    };
  };
}
