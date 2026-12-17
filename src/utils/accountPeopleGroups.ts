import type { Account, AccountPersonRecord } from "../types";
import { normalizeDomainForComparison, parseAccountDomains } from "./accountDomains";

export interface AccountPeopleGroup {
  key: string;
  name: string;
  domain: string | null;
  logoUrl?: string | null;
  people: AccountPersonRecord[];
}

export interface PeopleWorkspaceOrganization {
  id: string;
  name: string;
  domain?: string | null;
  internalDomains: string[];
  logoUrl?: string | null;
}

export function groupAccountPeople(
  people: AccountPersonRecord[],
  accounts: Account[],
  currentAccount?: Account | null,
  workspace?: PeopleWorkspaceOrganization | null,
): AccountPeopleGroup[] {
  const workspaceName = workspace?.name.trim();
  const internalDomains = [
    ...parseAccountDomains(workspace?.domain),
    ...(workspace?.internalDomains ?? []),
  ].map(normalizeDomainForComparison).filter((domain) => domain.includes("."));
  // Prefer the open account when multiple records share the same domain.
  const candidates = [
    ...(currentAccount ? [currentAccount] : []),
    ...accounts.filter((account) =>
      String(account.id) !== String(currentAccount?.id) &&
      (!currentAccount?.vault_id || account.vault_id === currentAccount.vault_id),
    ),
  ].flatMap((account) =>
    parseAccountDomains(account.domain).map((domain) => ({
      account,
      domain: normalizeDomainForComparison(domain),
    })),
  ).filter(({ domain }) => domain.includes("."));
  // Exact and more specific domains take priority over parent domains.
  candidates.sort((a, b) => b.domain.length - a.domain.length);

  const groups = new Map<string, AccountPeopleGroup>();
  for (const person of people) {
    const domain = person.canonical_email.split("@")[1]?.trim().toLowerCase() || null;
    const isWorkspacePerson = Boolean(
      workspaceName &&
      (!currentAccount?.vault_id || currentAccount.vault_id === workspace?.id) &&
      domain && internalDomains.some((internalDomain) =>
        domain === internalDomain || domain.endsWith(`.${internalDomain}`),
      ),
    );
    const match = domain ? candidates.find((candidate) =>
      domain === candidate.domain || domain.endsWith(`.${candidate.domain}`),
    ) : undefined;
    const key = isWorkspacePerson
      ? `workspace:${workspace!.id}`
      : match ? `account:${match.account.id}` : `domain:${domain ?? "other"}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        name: isWorkspacePerson ? workspaceName! : match?.account.name.trim() || domain || "Other",
        domain: isWorkspacePerson ? internalDomains[0] : match?.account.domain || domain,
        logoUrl: isWorkspacePerson ? workspace?.logoUrl : null,
        people: [],
      };
      groups.set(key, group);
    }
    group.people.push(person);
  }

  return [...groups.values()].sort((a, b) => {
    const aIsInternal = a.key.startsWith("workspace:") || a.people.some((person) => person.is_internal);
    const bIsInternal = b.key.startsWith("workspace:") || b.people.some((person) => person.is_internal);
    if (aIsInternal !== bIsInternal) return aIsInternal ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
}
