import type { Person, AccountPerson, SessionPerson } from "../types";
import * as db from "./sqlitedb";
export interface IdentityDetail {
  person: Person;
  source: Person | null;
  revision: string;
  conflicts: { key: string; label: string; target: string; source: string }[];
  account_people: AccountPerson[];
  session_people: SessionPerson[];
}
export interface IdentitySnapshot {
  people: Person[];
  account_people: AccountPerson[];
  session_people: SessionPerson[];
  deleted_person_ids: string[];
  deleted_account_person_ids: string[];
  deleted_session_person_ids: string[];
}
/** Apply only the server-confirmed result; identity changes are never optimistic/offline writes. */
export async function applyPeopleIdentitySnapshot(snapshot: IdentitySnapshot) {
  for (const id of snapshot.deleted_session_person_ids)
    await db.del(db.STORE_SESSION_PEOPLE, id);
  for (const id of snapshot.deleted_account_person_ids)
    await db.del(db.STORE_ACCOUNT_PEOPLE, id);
  for (const id of snapshot.deleted_person_ids)
    await db.del(db.STORE_PEOPLE, id);
  await db.putMany(
    db.STORE_PEOPLE,
    snapshot.people.map((person) => ({
      ...person,
      is_internal: person.is_internal ? 1 : 0,
      deleted: 0,
    })),
  );
  await db.putMany(
    db.STORE_ACCOUNT_PEOPLE,
    snapshot.account_people.map((link) => ({ ...link, deleted: 0 })),
  );
  await db.putMany(
    db.STORE_SESSION_PEOPLE,
    snapshot.session_people.map((link) => ({
      ...link,
      is_self: link.is_self ? 1 : 0,
      attendees_omitted: link.attendees_omitted ? 1 : 0,
      deleted: 0,
    })),
  );
  window.dispatchEvent(new CustomEvent("ida:data-saved", { detail: {} }));
}
