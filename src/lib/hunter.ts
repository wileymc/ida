export interface HunterContactSource {
  domain: string;
  uri: string;
  firstSeenOn: string | null;
  lastSeenOn: string | null;
}

export interface HunterContact {
  email: string;
  firstName: string;
  lastName: string;
  name: string;
  position: string;
  department: string;
  seniority: string;
  type: string;
  confidence: number;
  verificationStatus: string;
  linkedinUrl: string;
  sources: HunterContactSource[];
}

export const HUNTER_DEPARTMENTS = [
  ["", "Any department"],
  ["executive", "Executive"],
  ["sales", "Sales"],
  ["marketing", "Marketing"],
  ["it", "Engineering & IT"],
  ["operations", "Operations"],
  ["finance", "Finance"],
  ["management", "Management"],
  ["hr", "People & HR"],
  ["legal", "Legal"],
  ["support", "Support"],
  ["design", "Design"],
] as const;

export const HUNTER_SENIORITIES = [
  ["", "Any seniority"],
  ["executive", "Executive"],
  ["senior", "Senior"],
  ["junior", "Junior"],
] as const;

const asRecord = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : null;

const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

export function normalizeHunterContacts(payload: unknown): HunterContact[] {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  const emails = Array.isArray(data?.emails) ? data.emails : [];
  const seen = new Set<string>();

  return emails.flatMap((candidate) => {
    const record = asRecord(candidate);
    const email = text(record?.value).toLowerCase();
    if (!email.includes("@") || seen.has(email)) return [];
    seen.add(email);

    const firstName = text(record?.first_name);
    const lastName = text(record?.last_name);
    const verification = asRecord(record?.verification);
    const confidence = Math.max(
      0,
      Math.min(100, Number(record?.confidence) || 0),
    );
    const sources = (Array.isArray(record?.sources) ? record.sources : [])
      .flatMap((source) => {
        const sourceRecord = asRecord(source);
        const uri = text(sourceRecord?.uri);
        if (!uri) return [];
        return [
          {
            domain: text(sourceRecord?.domain),
            uri,
            firstSeenOn: text(sourceRecord?.extracted_on) || null,
            lastSeenOn: text(sourceRecord?.last_seen_on) || null,
          },
        ];
      })
      .slice(0, 20);

    return [
      {
        email,
        firstName,
        lastName,
        name: [firstName, lastName].filter(Boolean).join(" ") || email,
        position: text(record?.position),
        department: text(record?.department),
        seniority: text(record?.seniority),
        type: text(record?.type),
        confidence,
        verificationStatus: text(verification?.status),
        linkedinUrl: text(record?.linkedin),
        sources,
      },
    ];
  });
}
