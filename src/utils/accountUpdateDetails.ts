import { parseAccountCustomProperties } from "../lib/prospects";

const accountFieldLabels = {
  name: "Name",
  domain: "Domain",
  industry: "Industry",
  stage: "Stage",
  disqualified_reason: "Disqualification reason",
  estimated_deal_size: "Estimated deal size",
  priority: "Priority",
  people_overrides: "Contact details",
  custom_properties: "Custom properties",
};

type AccountField = keyof typeof accountFieldLabels;
type AccountFieldValue = string | number | null;
type AccountFieldChange = { before: AccountFieldValue; after: AccountFieldValue };

export type AccountUpdate = {
  id: string;
  updated_at: number;
  changes: Partial<Record<AccountField | "assignees", AccountFieldChange>>;
};

export type AccountUpdateHistory = {
  updated_at: number | null;
  updates: AccountUpdate[];
};

export type AccountUpdateDetail = {
  label: string;
  before: string | null;
  after: string | null;
};

const dealSizeFormat = new Intl.NumberFormat("en-US", {
  style: "currency",
  currency: "USD",
  maximumFractionDigits: 0,
});

function parseJson(value: AccountFieldValue): unknown {
  if (typeof value !== "string") return null;
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

const nameList = new Intl.ListFormat("en", { type: "conjunction" });

function assigneeEmails(value: AccountFieldValue): Set<string> {
  const parsed = parseJson(value);
  if (!Array.isArray(parsed)) return new Set();
  const emails = parsed.filter((email): email is string => typeof email === "string")
    .map((email) => email.trim().toLowerCase()).filter(Boolean);
  return new Set(emails);
}

export function formatAssigneeChange(change: AccountFieldChange, getName: (email: string) => string): string {
  const before = assigneeEmails(change.before);
  const after = assigneeEmails(change.after);
  const added = [...after].filter((email) => !before.has(email)).map(getName);
  const removed = [...before].filter((email) => !after.has(email)).map(getName);
  return [
    added.length ? `Added ${nameList.format(added)}` : "",
    removed.length ? `Removed ${nameList.format(removed)}` : "",
  ].filter(Boolean).join(" · ");
}

function contactOverrides(value: AccountFieldValue): Map<string, { name: string | null; role: string | null }> {
  const parsed = parseJson(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
  return new Map(Object.entries(parsed).map(([email, contact]) => [email, {
    name: typeof contact?.name === "string" ? contact.name.trim() || null : null,
    role: typeof contact?.role === "string" ? contact.role.trim() || null : null,
  }]));
}

function formatContactChanges({ before, after }: AccountFieldChange): AccountUpdateDetail[] {
  const previous = contactOverrides(before);
  const current = contactOverrides(after);
  return [...new Set([...previous.keys(), ...current.keys()])].sort().flatMap((email) =>
    (["name", "role"] as const).flatMap((field) => {
      const before = previous.get(email)?.[field] ?? null;
      const after = current.get(email)?.[field] ?? null;
      if (before === after) return [];
      return [{ label: `Contact ${field} (${email})`, before, after }];
    }),
  );
}

function formatPropertyChanges({ before, after }: AccountFieldChange): AccountUpdateDetail[] {
  const properties = (value: AccountFieldValue) => parseAccountCustomProperties(
    typeof value === "string" ? value : null,
  );
  const oldProperties = properties(before);
  const newProperties = properties(after);
  // Older properties have generated IDs based on array position. Match those
  // by name so reordering or deleting a property does not misidentify edits.
  const propertyId = ({ id, key }: { id: string; key: string }) =>
    /^property-\d+$/.test(id) ? `key:${key}` : id;
  const previous = new Map(oldProperties.map((property) => [propertyId(property), property]));
  const current = new Map(newProperties.map((property) => [propertyId(property), property]));
  return [...new Set([...previous.keys(), ...current.keys()])].flatMap((id) => {
    const oldProperty = previous.get(id);
    const newProperty = current.get(id);
    const label = newProperty?.key || oldProperty?.key || "Custom property";
    const details: AccountUpdateDetail[] = [];
    if (oldProperty && newProperty && oldProperty.key !== newProperty.key) {
      details.push({ label: "Custom property name", before: oldProperty.key, after: newProperty.key });
    }
    if (!oldProperty || !newProperty || oldProperty.value !== newProperty.value) {
      details.push({ label, before: oldProperty?.value ?? null, after: newProperty?.value ?? null });
    }
    if (oldProperty && newProperty && oldProperty.type !== newProperty.type) {
      details.push({ label: `${label} type`, before: oldProperty.type ?? null, after: newProperty.type ?? null });
    }
    return details;
  });
}

export function formatAccountUpdateDetails(
  changes: AccountUpdate["changes"],
  hasStageEvent: boolean,
): AccountUpdateDetail[] {
  return (Object.keys(accountFieldLabels) as AccountField[]).flatMap((field) => {
    const change = changes[field];
    if (!change || (field === "stage" && hasStageEvent)) return [];
    if (field === "custom_properties") return formatPropertyChanges(change);
    if (field === "people_overrides") return formatContactChanges(change);

    const formatValue = (value: AccountFieldValue) => {
      if (field === "estimated_deal_size" && typeof value === "number") return dealSizeFormat.format(value);
      return value == null ? null : String(value).trim() || null;
    };
    const before = formatValue(change.before);
    const after = formatValue(change.after);
    return before === after ? [] : [{ label: accountFieldLabels[field], before, after }];
  });
}
