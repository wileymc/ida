import { describe, expect, it } from "bun:test";
import { rankAccountSearchResults } from "../src/lib/search";
import type { SearchResult } from "../src/types";

function account(
  id: number,
  title: string,
  subtitle = "",
): SearchResult {
  return {
    result_type: "account",
    id,
    title,
    subtitle,
    content_preview: title,
    timestamp: id,
    account_id: id,
  };
}

describe("global search account selection", () => {
  it("ranks an exact account-name match ahead of newer substring matches", () => {
    const results = [
      account(3, "Acme Partner Network"),
      account(2, "North Acme Holdings"),
      account(1, "Acme"),
    ];

    expect(rankAccountSearchResults(results, "acme").map(({ id }) => id)).toEqual([
      1,
      3,
      2,
    ]);
  });

  it("ranks account-name matches ahead of domain or industry matches", () => {
    const results = [
      account(2, "Example Industries", "acme.com • Manufacturing"),
      account(1, "Acme Corporation", "example.com • Software"),
    ];

    expect(rankAccountSearchResults(results, "acme")[0]?.id).toBe(1);
  });

  it("preserves backend ordering when matches are equally relevant", () => {
    const results = [account(2, "Acme Two"), account(1, "Acme One")];

    expect(rankAccountSearchResults(results, "acme")).toEqual(results);
  });
});
