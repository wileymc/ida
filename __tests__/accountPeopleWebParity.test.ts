import { describe, expect, it } from "bun:test";

const platformSrc = await Bun.file("src/lib/platform.ts").text();

function getBrowserAccountPeopleHandler(): string {
  const start = platformSrc.indexOf('case "get_account_people"');
  const end = platformSrc.indexOf('case "get_session_people"', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return platformSrc.slice(start, end);
}

describe("web account people parity", () => {
  it("reads account people by canonical account id only", () => {
    const handler = getBrowserAccountPeopleHandler();

    expect(handler).toContain("const canonicalAccountId = account?.id ?? accountIdOrSlug");
    expect(handler).toContain(`localdb.getAllByIndex(
          localdb.STORE_ACCOUNT_PEOPLE,
          "by_account_id",
          canonicalAccountId,`);
    expect(handler).not.toContain("account?.slug ?? null");
    expect(handler).not.toContain("lookupIds");
  });

  it("does not use unresolved slugs as account_people ids", () => {
    const handler = getBrowserAccountPeopleHandler();

    expect(handler).toContain("if (!account && !canUseRawAccountId)");
    expect(handler).toContain("return [] as T");
  });

  it("matches Tauri by excluding account links without a live person row", () => {
    const handler = getBrowserAccountPeopleHandler();

    expect(handler).toContain("const person = personMap.get(ap.person_id)");
    expect(handler).toContain("if (!person) return []");
  });
});
