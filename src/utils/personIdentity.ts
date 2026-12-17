export interface PersonEmail {
  email: string;
  retired: boolean;
}
export interface PersonIdentity {
  emails: PersonEmail[];
  merged_ids: string[];
  avatar_seed: string;
}
type IdentityRecord = {
  canonical_email: string;
  person_identity?: string | null;
};
export function hasPersonEmail(person: IdentityRecord): boolean {
  return person.canonical_email.includes("@");
}
export function readPersonIdentity(person: IdentityRecord): PersonIdentity {
  let value: Partial<PersonIdentity> = {};
  try {
    value = JSON.parse(person.person_identity || "{}") || {};
  } catch {
    /* Legacy records have one email. */
  }
  const emails = Array.isArray(value.emails)
    ? value.emails
        .filter((item) => item && typeof item.email === "string")
        .map((item) => ({
          email: item.email.trim().toLowerCase(),
          retired: item.retired === true,
        }))
    : [];
  const primary = person.canonical_email.trim().toLowerCase();
  if (hasPersonEmail(person) && !emails.some((item) => item.email === primary))
    emails.unshift({ email: primary, retired: false });
  return {
    emails,
    merged_ids: Array.isArray(value.merged_ids)
      ? value.merged_ids.filter((id) => typeof id === "string")
      : [],
    avatar_seed:
      typeof value.avatar_seed === "string" && value.avatar_seed
        ? value.avatar_seed
        : primary,
  };
}
export function personHasEmail(person: IdentityRecord, email: string): boolean {
  const normalized = email.trim().toLowerCase();
  // Retired addresses still resolve historical mail/imports, but cannot be selected for sending.
  return (
    Boolean(normalized) &&
    readPersonIdentity(person).emails.some((item) => item.email === normalized)
  );
}
export const personAvatarSeed = (person: IdentityRecord) =>
  readPersonIdentity(person).avatar_seed;
