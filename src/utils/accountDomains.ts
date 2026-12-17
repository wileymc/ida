export function parseAccountDomains(domainField: string | null | undefined): string[] {
  if (!domainField) return [];

  const domains: string[] = [];
  for (const part of domainField.split(/[;,\n]/)) {
    const candidate = part.trim();
    if (!candidate) continue;
    if (!domains.some((existing) => existing.toLowerCase() === candidate.toLowerCase())) {
      domains.push(candidate);
    }
  }

  return domains;
}

export function getPrimaryAccountDomain(domainField: string | null | undefined): string | null {
  const domains = parseAccountDomains(domainField);
  return domains[0] ?? null;
}

export function normalizeDomainForComparison(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/\/.*$/, "");
}

export function accountDomainMatchesPartnerDomains(
  domainField: string | null | undefined,
  partnerDomains: string[],
): boolean {
  const normalizedPartners = partnerDomains
    .map((domain) => normalizeDomainForComparison(domain))
    .filter((domain) => domain.includes("."));
  if (normalizedPartners.length === 0) return false;

  return parseAccountDomains(domainField).some((domain) => {
    const normalized = normalizeDomainForComparison(domain);
    return normalizedPartners.some((partnerDomain) => (
      normalized === partnerDomain || normalized.endsWith(`.${partnerDomain}`)
    ));
  });
}
