import type {
  AccountEmailPreview,
  AccountPersonRecord,
  OrgUser,
} from "../types";
import {
  personHasEmail,
  personAvatarSeed,
  readPersonIdentity,
} from "./personIdentity";

function placeholderName(person: AccountPersonRecord): boolean {
  return (
    !person.person_name?.trim() ||
    readPersonIdentity(person).emails.some((item) =>
      isEmailDerivedPersonName(person.person_name, item.email),
    )
  );
}

export const normalizePersonEmail = (email: string) =>
  email.trim().toLowerCase();

export function isEmailDerivedPersonName(
  name: string | null | undefined,
  email: string,
): boolean {
  const value = name?.trim().toLowerCase().replace(/\s+/g, " ") || "";
  const address = normalizePersonEmail(email);
  const local = address.split("@")[0];
  if (!value || value === address || value === local) return true;
  // A readable full name stays authoritative, even when it matches email parts.
  // Only initial-based expansions such as "D Rodrigues" remain placeholders.
  return (
    value === local.replace(/[._-]+/g, " ").trim() &&
    value.split(" ").some((part) => part.replace(/[^\p{L}]/gu, "").length <= 1)
  );
}

function usableSenderName(
  name: string | null | undefined,
  email: string,
): string | null {
  const value = name?.trim().replace(/\s+/g, " ") || "";
  if (value.length > 80 || isEmailDerivedPersonName(value, email)) return null;
  if (
    !/^\p{L}[\p{L}\p{M}'’.-]*(?:[ ]+\p{L}[\p{L}\p{M}'’.-]*){1,5}$/u.test(value)
  )
    return null;
  if (
    /\b(?:team|support|sales|billing|notifications?|newsletter|noreply|inc|llc|ltd)\b/i.test(
      value,
    )
  )
    return null;
  return value;
}

export interface EmailPersonNameSuggestion {
  personId: string;
  email: string;
  currentName: string | null;
  suggestedName: string;
  messageId: string;
}

/** Only From headers and exact addresses are evidence; never bodies or fuzzy name matches. */
export function getEmailPersonNameSuggestions(
  emails: AccountEmailPreview[],
  people: AccountPersonRecord[],
  vaultId: string,
): EmailPersonNameSuggestion[] {
  const latestNames = new Map<
    string,
    { email: AccountEmailPreview; name: string }
  >();
  for (const email of [...emails].sort((a, b) => b.sent_at - a.sent_at)) {
    const address = normalizePersonEmail(email.from_email);
    if (!address.includes("@")) continue;
    const name = usableSenderName(email.from_name, address);
    if (name && !latestNames.has(address))
      latestNames.set(address, { email, name });
  }
  const result = new Map<string, EmailPersonNameSuggestion>();
  for (const person of people) {
    if (person.vault_id !== vaultId || !placeholderName(person)) continue;
    const match = [...latestNames.values()].find((item) =>
      personHasEmail(person, item.email.from_email),
    );
    if (match)
      result.set(person.person_id, {
        personId: person.person_id,
        email: normalizePersonEmail(match.email.from_email),
        currentName: person.person_name,
        suggestedName: match.name,
        messageId: match.email.id,
      });
  }
  return [...result.values()];
}

/** Recheck a fresh record on confirmation, and preserve all non-name person fields. */
export function emailPersonNameUpdate(
  suggestion: EmailPersonNameSuggestion,
  person: AccountPersonRecord,
  vaultId: string,
) {
  if (
    person.vault_id !== vaultId ||
    person.person_id !== suggestion.personId ||
    !personHasEmail(person, suggestion.email) ||
    !placeholderName(person) ||
    usableSenderName(suggestion.suggestedName, suggestion.email) !==
      suggestion.suggestedName
  )
    return null;
  return {
    id: person.person_id,
    vaultId,
    canonicalEmail: person.canonical_email,
    name: suggestion.suggestedName,
    title: person.person_title,
    isInternal: person.is_internal,
    internalUserEmail: person.internal_user_email,
  };
}

export function resolveEmailSender(
  email: AccountEmailPreview,
  currentUserEmail: string,
  people: AccountPersonRecord[] = [],
  orgUsers: OrgUser[] = [],
) {
  const address = normalizePersonEmail(email.from_email);
  const person = address
    ? people.find((person) => personHasEmail(person, address))
    : undefined;
  const orgUser = address
    ? orgUsers.find((user) => normalizePersonEmail(user.email) === address) ||
      (person &&
        orgUsers.find(
          (user) =>
            user.email === person.internal_user_email ||
            personHasEmail(person, user.email),
        ))
    : undefined;
  const personName = person?.person_name?.trim();
  const name =
    personName && person && !placeholderName(person)
      ? personName
      : email.from_name?.trim() ||
        orgUser?.name ||
        personName ||
        address ||
        "Unknown sender";
  return {
    label:
      address && address === normalizePersonEmail(currentUserEmail)
        ? "You"
        : name,
    // Until a suggested name is saved, keep the exact initials shown in People.
    avatarName:
      orgUser?.name ||
      (person
        ? personName ||
          person.canonical_email.split("@")[0].replace(/[._-]+/g, " ")
        : name),
    email: address,
    personId: person?.person_id,
    avatarSeed: person ? personAvatarSeed(person) : address,
    isInternal: Boolean(
      person?.is_internal ||
        orgUser ||
        (address && address === normalizePersonEmail(currentUserEmail)),
    ),
    photo: orgUser?.picture,
  };
}

export function personAvatarIdentity(email: string, name: string) {
  const address = normalizePersonEmail(email);
  return {
    seed: address,
    initials:
      name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part[0]?.toUpperCase() || "")
        .join("") || "?",
    color: `hsl(${[...address].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360}, 42%, 52%)`,
  };
}
