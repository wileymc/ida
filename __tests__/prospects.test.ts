import { describe, expect, test } from "bun:test";
import { buildProspectViewLink, parseProspectViewHash } from "../src/lib/prospectViewLink";
import {
  PROSPECT_PROPERTY_KEYS,
  PROSPECT_STATUSES,
  PROSPECT_STATUS_CONFIGS,
  buildProspectPage,
  findDuplicateAccount,
  getAccountProperty,
  getAccountPropertyType,
  inferProspectAttributeDisplayType,
  inferProspectNameFromDomain,
  isProspectAccount,
  isQualifiedAccount,
  prospectTrackingProperties,
  normalizeProspectDomain,
  normalizeProspectIndustry,
  parseProspectCsv,
  prospectCustomPropertiesFromCsvRow,
  prospectCustomAttributeKeys,
  prospectNeedsAiEnhancement,
  restoreBlankPersistedPropertyNames,
  serializeProspectsCsv,
  serializeAccountCustomProperties,
  setAccountProperties,
  setAccountPropertyType,
  splitProspectListValue,
} from "../src/lib/prospects";
import type { Account, AccountSummary } from "../src/types";
import { isProspectResearchToolEvent } from "../src/lib/prospectResearch";

const prospectsViewSource = await Bun.file(
  "src/components/prospects/ProspectsView.tsx",
).text();
const prospectsCssSource = await Bun.file(
  "src/components/prospects/ProspectsView.css",
).text();
const filterMenuSource = await Bun.file(
  "packages/ui/src/FilterMenu.tsx",
).text();
const filterMenuCssSource = await Bun.file(
  "packages/ui/src/FilterMenu.css",
).text();
const accountCardsViewSource = await Bun.file(
  "src/components/AccountCardsView.tsx",
).text();
const prospectStatusCellSource = await Bun.file(
  "src/components/prospects/ProspectStatusCell.tsx",
).text();
const accountOverviewSource = await Bun.file(
  "src/components/AccountOverview.tsx",
).text();
const accountOverviewCssSource = await Bun.file(
  "src/components/AccountOverview.css",
).text();
const browserPlatformSource = await Bun.file("src/lib/platform.ts").text();
const nativeProspectResearchSource = await Bun.file(
  "src-tauri/src/chat.rs",
).text();
const proxySource = await Bun.file("server/src/proxy.rs").text();

function account(
  overrides: Partial<Account> & Pick<Account, "id" | "name">,
): Account {
  return {
    id: overrides.id,
    name: overrides.name,
    slug: null,
    domain: null,
    industry: null,
    stage: null,
    stage_entered_at: null,
    disqualified_reason: null,
    estimated_deal_size: null,
    priority: null,
    people_overrides: null,
    custom_properties: null,
    vault_id: "vault-1",
    assignees: [],
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function summary(value: Account): AccountSummary {
  return {
    account: value,
    session_count: 0,
    total_duration: 0,
    last_session_at: null,
    next_session_at: null,
  };
}

describe("prospect lifecycle metadata", () => {
  test("normalizes industry aliases to the canonical prospect taxonomy", () => {
    expect(normalizeProspectIndustry("Media")).toBe("Media & Publishing");
    expect(normalizeProspectIndustry("Media and News")).toBe(
      "Media & Publishing",
    );
    expect(normalizeProspectIndustry("SaaS")).toBe("Software");
    expect(normalizeProspectIndustry("made up vertical")).toBeNull();
  });

  test("only queues prospects that AI enhancement can improve", () => {
    expect(
      prospectNeedsAiEnhancement({
        domain: "acme.com",
        industry: "Software",
      }),
    ).toBe(false);
    expect(
      prospectNeedsAiEnhancement({ domain: null, industry: "Software" }),
    ).toBe(true);
    expect(
      prospectNeedsAiEnhancement({ domain: "acme.com", industry: null }),
    ).toBe(true);
    expect(
      prospectNeedsAiEnhancement({
        domain: "acme.com",
        industry: "SaaS",
      }),
    ).toBe(true);
    expect(
      prospectNeedsAiEnhancement({
        domain: "acme.com",
        industry: "made up vertical",
      }),
    ).toBe(true);
  });

  test("provides an icon and color for every prospect status", () => {
    expect(PROSPECT_STATUS_CONFIGS.map((config) => config.name)).toEqual(
      PROSPECT_STATUSES,
    );
    expect(
      PROSPECT_STATUS_CONFIGS.every((config) => config.color && config.icon),
    ).toBe(true);
  });

  test("stores lifecycle and custom attributes without losing existing account properties", () => {
    const original = account({ id: "p-1", name: "Acme" });
    original.custom_properties = setAccountProperties(original, {
      Territory: "West",
    });

    const promoted = setAccountProperties(original, {
      [PROSPECT_PROPERTY_KEYS.lifecycle]: "Prospect",
      [PROSPECT_PROPERTY_KEYS.status]: "Ready",
    });
    const next = { ...original, custom_properties: promoted };

    expect(isProspectAccount(next)).toBe(true);
    expect(getAccountProperty(next, "Territory")).toBe("West");
    expect(getAccountProperty(next, PROSPECT_PROPERTY_KEYS.status)).toBe(
      "Ready",
    );
    expect(prospectCustomAttributeKeys([next])).toEqual(["Territory"]);
  });

  test("removes a custom attribute without deleting prospect lifecycle data", () => {
    const prospect = account({ id: "p-2", name: "Globex" });
    prospect.custom_properties = setAccountProperties(prospect, {
      [PROSPECT_PROPERTY_KEYS.lifecycle]: "Prospect",
      [PROSPECT_PROPERTY_KEYS.status]: "Ready",
      Intent: "3",
    });
    const next: Account = {
      ...prospect,
      custom_properties: setAccountProperties(prospect, { Intent: null }),
    };

    expect(getAccountProperty(next, "Intent")).toBe("");
    expect(getAccountProperty(next, PROSPECT_PROPERTY_KEYS.status)).toBe(
      "Ready",
    );
    expect(isProspectAccount(next)).toBe(true);
    expect(prospectCustomAttributeKeys([next])).toEqual([]);
  });

  test("promotion changes lifecycle in place instead of copying the account", () => {
    const prospect = account({ id: "stable-id", name: "Acme" });
    prospect.custom_properties = setAccountProperties(prospect, {
      [PROSPECT_PROPERTY_KEYS.lifecycle]: "Prospect",
      [PROSPECT_PROPERTY_KEYS.source]: "Referral",
    });
    const promoted: Account = {
      ...prospect,
      custom_properties: setAccountProperties(prospect, {
        [PROSPECT_PROPERTY_KEYS.lifecycle]: "Account",
        [PROSPECT_PROPERTY_KEYS.convertedAt]: "2026-08-16T12:00:00.000Z",
      }),
    };

    expect(promoted.id).toBe("stable-id");
    expect(isProspectAccount(promoted)).toBe(false);
    expect(getAccountProperty(promoted, PROSPECT_PROPERTY_KEYS.source)).toBe(
      "Referral",
    );
  });
});

describe("prospect sourcing", () => {
  test("normalizes company URLs and infers a useful display name", () => {
    expect(normalizeProspectDomain("https://www.acme-cloud.com/pricing")).toBe(
      "acme-cloud.com",
    );
    expect(inferProspectNameFromDomain("acme-cloud.com")).toBe("Acme Cloud");
  });

  test("parses common CSV headers, quoted values, and custom columns", () => {
    const rows = parseProspectCsv(
      'Company,Website,Vertical,Lead Source,ICP Score,Territory\n"Acme, Inc.",https://www.acme.com,Software,Event,82,West',
    );

    expect(rows).toEqual([
      {
        name: "Acme, Inc.",
        domain: "acme.com",
        industry: "Software",
        source: "Event",
        score: "82",
        attributes: { Territory: "West" },
      },
    ]);
  });

  test("round-trips every exported prospect field, including multiline custom values", () => {
    const original = account({
      id: "p-round-trip",
      name: 'Acme, "International"',
      domain: "acme.example",
      industry: "A custom industry",
    });
    original.custom_properties = setAccountProperties(original, {
      [PROSPECT_PROPERTY_KEYS.lifecycle]: "Prospect",
      [PROSPECT_PROPERTY_KEYS.status]: "Contacted",
      [PROSPECT_PROPERTY_KEYS.score]: "87",
      [PROSPECT_PROPERTY_KEYS.source]: "Conference, 2026",
      [PROSPECT_PROPERTY_KEYS.enrichment]: "Complete",
      Notes: 'First line\nSecond line with "quotes"',
    });

    const csv = serializeProspectsCsv([original], ["Notes"]);

    const importedRows = parseProspectCsv(csv);
    expect(importedRows).toEqual([
      {
        name: 'Acme, "International"',
        domain: "acme.example",
        industry: "A custom industry",
        source: "Conference, 2026",
        score: "87",
        status: "Contacted",
        enrichment: "Complete",
        attributes: { Notes: 'First line\nSecond line with "quotes"' },
      },
    ]);

    const importedProperties = prospectCustomPropertiesFromCsvRow(
      importedRows[0],
      "2026-08-18T12:00:00.000Z",
    );
    const imported = { custom_properties: importedProperties };
    expect(getAccountProperty(imported, PROSPECT_PROPERTY_KEYS.status)).toBe(
      "Contacted",
    );
    expect(getAccountProperty(imported, PROSPECT_PROPERTY_KEYS.score)).toBe(
      "87",
    );
    expect(getAccountProperty(imported, PROSPECT_PROPERTY_KEYS.source)).toBe(
      "Conference, 2026",
    );
    expect(
      getAccountProperty(imported, PROSPECT_PROPERTY_KEYS.enrichment),
    ).toBe("Complete");
    expect(getAccountProperty(imported, "Notes")).toBe(
      'First line\nSecond line with "quotes"',
    );
  });

  test("exports custom attributes found on any prospect, not only the first page", () => {
    const first = account({ id: "p-first", name: "First" });
    const later = account({ id: "p-later", name: "Later" });
    later.custom_properties = setAccountProperties(later, {
      [PROSPECT_PROPERTY_KEYS.lifecycle]: "Prospect",
      "Later-page attribute": "Preserved",
    });

    const csv = serializeProspectsCsv([first, later]);
    const importedRows = parseProspectCsv(csv);

    expect(importedRows[0]?.attributes).toEqual({});
    expect(importedRows[1]?.attributes).toEqual({
      "Later-page attribute": "Preserved",
    });
  });

  test("uses reliable desktop and browser downloads with export feedback", () => {
    expect(prospectsViewSource).toContain("Preparing prospects CSV...");
    expect(prospectsViewSource).toContain("await saveDialog({");
    expect(prospectsViewSource).toContain("document.body.appendChild(link)");
    expect(prospectsViewSource).toContain("window.setTimeout(() => URL.revokeObjectURL(url)");
    expect(prospectsViewSource).toContain("Exported ${exportProspects.length} prospect");
    expect(prospectsViewSource).toContain(
      "serializeProspectsCsv(\n        exportProspects.map(({ account }) => account),\n      )",
    );
  });

  test("stopping and resuming tracking preserves qualification, research, and identity", () => {
    for (const lifecycle of ["Prospect", "Account"]) {
      const acme = account({ id: "stable-id", name: "Acme" });
      acme.custom_properties = setAccountProperties(acme, {
        Lifecycle: lifecycle, "Prospect status": "Contacted", "Lead source": "Referral",
        Territory: "West", "Research rationale": "Opened a regional office",
      });
      const qualified = lifecycle === "Account";
      expect(isProspectAccount(acme)).toBe(!qualified);
      for (const track of [true, false, true]) {
        acme.custom_properties = prospectTrackingProperties(acme, track);
        expect(isProspectAccount(acme)).toBe(track);
        expect(isQualifiedAccount(acme)).toBe(qualified);
        expect(buildProspectPage([summary(acme)]).prospects.map(({ account }) => account.id))
          .toEqual(track ? ["stable-id"] : []);
        expect(getAccountProperty(acme, "Prospect status")).toBe("Contacted");
        expect(getAccountProperty(acme, "Lead source")).toBe("Referral");
        expect(getAccountProperty(acme, "Research rationale")).toBe("Opened a regional office");
        expect(getAccountProperty(acme, "Territory")).toBe("West");
      }
    }
    expect(prospectsViewSource).not.toContain('invoke("delete_account"');
  });

  test("deduplicates by normalized domain before account promotion", () => {
    const accounts = [
      summary(
        account({
          id: "a-1",
          name: "Existing Acme",
          domain: "www.acme.com",
        }),
      ),
    ];

    expect(
      findDuplicateAccount(accounts, {
        name: "Acme",
        domain: "https://acme.com/about",
      })?.account.id,
    ).toBe("a-1");
  });
});

describe("prospect pagination", () => {
  const makeProspect = (
    id: string,
    name: string,
    score: number,
    source: string,
  ) => {
    const value = account({ id, name, domain: `${id}.com` });
    value.custom_properties = setAccountProperties(value, {
      [PROSPECT_PROPERTY_KEYS.lifecycle]: "Prospect",
      [PROSPECT_PROPERTY_KEYS.status]: score >= 80 ? "Ready" : "New",
      [PROSPECT_PROPERTY_KEYS.score]: String(score),
      [PROSPECT_PROPERTY_KEYS.source]: source,
    });
    return summary(value);
  };

  test("returns stable, non-overlapping server-style pages", () => {
    const accounts = [
      makeProspect("p-1", "Alpha", 92, "Referral"),
      makeProspect("p-2", "Beta", 84, "Event"),
      makeProspect("p-3", "Gamma", 76, "Manual"),
      makeProspect("p-4", "Delta", 68, "Manual"),
      summary(account({ id: "a-1", name: "Qualified account" })),
    ];

    const first = buildProspectPage(accounts, { limit: 2, offset: 0 });
    const second = buildProspectPage(accounts, { limit: 2, offset: 2 });

    expect(first.prospects.map(({ account }) => account.id)).toEqual([
      "p-1",
      "p-2",
    ]);
    expect(second.prospects.map(({ account }) => account.id)).toEqual([
      "p-3",
      "p-4",
    ]);
    expect(first.total_count).toBe(4);
    expect(first.unfiltered_count).toBe(4);
    expect(first.has_more).toBe(true);
    expect(second.has_more).toBe(false);
  });

  test("applies search and filters before calculating page boundaries", () => {
    const accounts = [
      makeProspect("p-1", "Alpha Cloud", 92, "Referral"),
      makeProspect("p-2", "Beta Cloud", 84, "Event"),
      makeProspect("p-3", "Gamma Labs", 76, "Referral"),
    ];

    const page = buildProspectPage(accounts, {
      searchQuery: "cloud",
      statuses: ["Ready"],
      sources: ["Referral"],
      limit: 100,
    });

    expect(page.prospects.map(({ account }) => account.id)).toEqual(["p-1"]);
    expect(page.total_count).toBe(1);
    expect(page.unfiltered_count).toBe(3);
    expect(page.has_more).toBe(false);
  });

  test("sorts numeric custom fields by value and keeps blanks last", () => {
    const makeCustomProspect = (id: string, name: string, value: string) => {
      const prospect = makeProspect(id, name, 50, "Manual");
      prospect.account.custom_properties = setAccountProperties(
        prospect.account,
        { "Employee count": value },
      );
      return prospect;
    };
    const accounts = [
      makeCustomProspect("p-blank", "Blank", ""),
      makeCustomProspect("p-100", "Hundred", "100"),
      makeCustomProspect("p-2", "Two", "2"),
      makeCustomProspect("p-10", "Ten", "10"),
    ];

    const ascending = buildProspectPage(accounts, {
      sortField: "custom",
      sortCustomField: "Employee count",
      sortCustomFieldType: "number",
      sortDirection: "asc",
    });
    const descending = buildProspectPage(accounts, {
      sortField: "custom",
      sortCustomField: "employee COUNT",
      sortCustomFieldType: "number",
      sortDirection: "desc",
    });

    expect(ascending.prospects.map(({ account }) => account.id)).toEqual([
      "p-2",
      "p-10",
      "p-100",
      "p-blank",
    ]);
    expect(descending.prospects.map(({ account }) => account.id)).toEqual([
      "p-100",
      "p-10",
      "p-2",
      "p-blank",
    ]);
  });

  test("uses date and boolean semantics for typed custom fields", () => {
    const makeCustomProspect = (
      id: string,
      name: string,
      values: Record<string, string>,
    ) => {
      const prospect = makeProspect(id, name, 50, "Manual");
      prospect.account.custom_properties = setAccountProperties(
        prospect.account,
        values,
      );
      return prospect;
    };
    const accounts = [
      makeCustomProspect("p-later", "Later", {
        "Renewal date": "2026-10-01",
        "Is hiring": "No",
      }),
      makeCustomProspect("p-sooner", "Sooner", {
        "Renewal date": "2026-02-15",
        "Is hiring": "Yes",
      }),
    ];

    expect(
      buildProspectPage(accounts, {
        sortField: "custom",
        sortCustomField: "Renewal date",
        sortCustomFieldType: "date",
        sortDirection: "asc",
      }).prospects.map(({ account }) => account.id),
    ).toEqual(["p-sooner", "p-later"]);
    expect(
      buildProspectPage(accounts, {
        sortField: "custom",
        sortCustomField: "Is hiring",
        sortCustomFieldType: "boolean",
        sortDirection: "desc",
      }).prospects.map(({ account }) => account.id),
    ).toEqual(["p-sooner", "p-later"]);
  });
});

describe("prospect attribute display inference", () => {
  test("recognizes common structured CSV columns without changing their values", () => {
    expect(
      inferProspectAttributeDisplayType("Employee count", ["1,250", "84"]),
    ).toBe("number");
    expect(
      inferProspectAttributeDisplayType("ARR", ["$1,250,000", "$840,000"]),
    ).toBe("currency");
    expect(
      inferProspectAttributeDisplayType("Conversion rate", ["42%", "18%"]),
    ).toBe("percentage");
    expect(inferProspectAttributeDisplayType("Is hiring", ["Yes", "No"])).toBe(
      "boolean",
    );
    expect(
      inferProspectAttributeDisplayType("Website URL", [
        "https://acme.com/about",
        "notion.so",
      ]),
    ).toBe("url");
    expect(
      inferProspectAttributeDisplayType("Founded date", [
        "2021-05-04",
        "2019-02-18",
      ]),
    ).toBe("date");
  });

  test("keeps narrative fields as text and detects explicitly list-like columns", () => {
    expect(
      inferProspectAttributeDisplayType("Research notes", [
        "This company recently launched a new enterprise product and is expanding into Europe.",
      ]),
    ).toBe("text");
    expect(
      inferProspectAttributeDisplayType("Tech stack", [
        "Salesforce; Marketo; Snowflake",
        "HubSpot; Segment",
      ]),
    ).toBe("list");
    expect(
      splitProspectListValue("Salesforce; Marketo; Snowflake", "Tech stack"),
    ).toEqual(["Salesforce", "Marketo", "Snowflake"]);
  });
});

describe("prospect attribute editing", () => {
  test("does not delete a persisted attribute while its name is temporarily blank", () => {
    const persisted = [
      { id: "attribute-1", key: "Prospect status", value: "" },
    ];
    const drafts = [{ id: "attribute-1", key: "", value: "Researching" }];

    const restored = restoreBlankPersistedPropertyNames(drafts, persisted);

    expect(restored).toEqual([
      {
        id: "attribute-1",
        key: "Prospect status",
        value: "Researching",
      },
    ]);
    expect(JSON.parse(serializeAccountCustomProperties(restored))).toHaveLength(
      1,
    );
  });

  test("preserves an intentional non-empty attribute rename", () => {
    const persisted = [
      { id: "attribute-1", key: "Old attribute", value: "Example" },
    ];
    const drafts = [
      { id: "attribute-1", key: "New attribute", value: "Example" },
    ];

    expect(restoreBlankPersistedPropertyNames(drafts, persisted)).toEqual(
      drafts,
    );
  });

  test("persists an explicit attribute type and can return to inference", () => {
    const prospect = account({ id: "p-typed", name: "Typed prospect" });
    prospect.custom_properties = setAccountProperties(prospect, {
      "Buying signal": "42",
    });

    prospect.custom_properties = setAccountPropertyType(
      prospect,
      "Buying signal",
      "percentage",
    );
    expect(getAccountPropertyType(prospect, "Buying signal")).toBe(
      "percentage",
    );
    expect(getAccountProperty(prospect, "Buying signal")).toBe("42");

    prospect.custom_properties = setAccountPropertyType(
      prospect,
      "Buying signal",
      null,
    );
    expect(getAccountPropertyType(prospect, "Buying signal")).toBeUndefined();
    expect(getAccountProperty(prospect, "Buying signal")).toBe("42");
  });
});

describe("prospect research activity", () => {
  test("keeps the live searching event instead of waiting for completion", () => {
    expect(isProspectResearchToolEvent("search_started")).toBe(true);
    expect(isProspectResearchToolEvent("searching")).toBe(true);
    expect(isProspectResearchToolEvent("search_completed")).toBe(true);
    expect(isProspectResearchToolEvent("started")).toBe(false);
  });

  test("streams real Responses API web-search lifecycle events", () => {
    expect(nativeProspectResearchSource).toContain('"stream": true');
    expect(nativeProspectResearchSource).toContain(
      '"response.web_search_call.searching"',
    );
    expect(nativeProspectResearchSource).toContain(
      '"response.web_search_call.completed"',
    );
    expect(browserPlatformSource).toContain("readProspectResponsesStream");
    expect(browserPlatformSource).toContain(
      'emitBrowserEvent("prospect-discovery-progress"',
    );
    expect(proxySource).toContain(
      '.header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")',
    );
    expect(proxySource).toContain(
      'header::CACHE_CONTROL, "no-cache, no-transform"',
    );
    expect(proxySource).toContain('.header("x-accel-buffering", "no")');
  });

  test("renders only real tool-call rows without the staged glow treatment", () => {
    expect(prospectsViewSource).toContain("ProspectResearchActivity");
    expect(prospectsViewSource).toContain('"web.search"');
    expect(prospectsViewSource).toContain("search.domains");
    expect(prospectsViewSource).not.toContain(
      "Waiting for the first tool call",
    );
    expect(prospectsViewSource).not.toContain("Researching the web…");
    expect(prospectsViewSource).not.toContain("Understanding your criteria");
    expect(prospectsViewSource).not.toContain("Ranking the strongest matches");
    expect(prospectsCssSource).not.toContain(".prospects-research-glimmer");
    expect(prospectsCssSource).toContain("prefers-reduced-motion");
  });

  test("uses a virtual loading row backed by real paged prospect queries", () => {
    expect(prospectsViewSource).toContain('"get_prospects_page"');
    expect(prospectsViewSource).toContain("useInfiniteQuery");
    expect(prospectsViewSource).toContain("useVirtualizer");
    expect(prospectsViewSource).toContain("hasNextProspectsPage ? 1 : 0");
    expect(prospectsViewSource).toContain("fetchNextProspectsPage");
    expect(prospectsViewSource).toContain("prospects-page-loader");
  });

  test("supports keyboard navigation and activation for prospect rows", () => {
    expect(prospectsViewSource).toContain("handleProspectRowKeyDown");
    expect(prospectsViewSource).toContain('"ArrowDown"');
    expect(prospectsViewSource).toContain('"ArrowUp"');
    expect(prospectsViewSource).toContain('"Home"');
    expect(prospectsViewSource).toContain('"End"');
    expect(prospectsViewSource).toContain('"Enter"');
    expect(prospectsViewSource).toContain('"Escape"');
    expect(prospectsViewSource).toContain("data-prospect-index");
    expect(prospectsViewSource).toContain("tabIndex={0}");
    expect(prospectsViewSource).toContain(
      "prospectRowVirtualizer.scrollToIndex",
    );
  });

  test("keeps row checkboxes compact and hides them outside interaction states", () => {
    expect(prospectsCssSource).toContain(
      ".prospects-table tbody tr:focus-visible .prospects-select-column input",
    );
    expect(prospectsCssSource).not.toContain(
      ".prospects-table tbody tr:focus-within .prospects-select-column input",
    );
    expect(prospectsCssSource).toContain(
      ".prospects-row--selected .prospects-select-column input",
    );
    expect(prospectsCssSource).toContain("width: 14px");
    expect(prospectsCssSource).not.toContain(
      ':root[data-runtime="web"] .prospects-select-column',
    );
  });

  test("portals row actions above the sticky table and closes them with Escape", () => {
    expect(prospectsViewSource).toContain("rowMenuPosition");
    expect(prospectsViewSource).toContain("rowMenuRef");
    expect(prospectsViewSource).toContain("createPortal(");
    expect(prospectsViewSource).toContain(
      'className="accounts-dropdown__menu accounts-dropdown__menu--portal prospects-row-menu"',
    );
    expect(prospectsViewSource).toContain('event.key !== "Escape"');
  });

  test("uses Space for row selection and Enter for prospect details", () => {
    const handlerStart = prospectsViewSource.indexOf(
      "const handleProspectRowKeyDown",
    );
    const handlerEnd = prospectsViewSource.indexOf(
      'window.addEventListener("keydown"',
      handlerStart,
    );
    const handler = prospectsViewSource.slice(handlerStart, handlerEnd);

    const spaceHandlerStart = handler.indexOf('event.key === " "');
    const enterHandlerStart = handler.indexOf('event.key === "Enter"');
    const spaceHandler = handler.slice(spaceHandlerStart, enterHandlerStart);
    const enterHandler = handler.slice(enterHandlerStart);

    expect(spaceHandler).toContain("setSelectedIds");
    expect(spaceHandler).not.toContain("onViewAccount");
    expect(enterHandler).toContain("onViewAccount?.(summary.account.id)");
  });

  test("edits prospect names inline without replacing row navigation", () => {
    expect(prospectsViewSource).toContain("function ProspectNameCell");
    expect(prospectsViewSource).toContain(
      'className="prospects-company__input"',
    );
    expect(prospectsViewSource).toContain("onBlur={() => void commitName()}");
    expect(prospectsViewSource).toContain('event.key === "Escape"');
    expect(prospectsViewSource).toContain('event.key === "Enter"');
    expect(prospectsViewSource).toMatch(
      /onCommit=\{\(name\) =>\s*updateAccount\(account, \{ name \}\)\s*\}/,
    );
    expect(prospectsCssSource).toContain(".prospects-company__input:focus");
  });

  test("uses the accounts multi-level filter menu styles and ergonomics", () => {
    expect(prospectsViewSource).toContain("<FilterMenu");
    expect(accountCardsViewSource).toContain("<FilterMenu");
    expect(filterMenuSource).toContain("export function FilterMenu");
    expect(filterMenuSource).toContain("createPortal(");
    expect(filterMenuSource).toContain("getSubmenuPosition(");
    expect(filterMenuSource).toContain("hideSubmenu");
    expect(filterMenuSource).toContain("closeOnOutsidePress");
    expect(filterMenuSource).toContain('event.key !== "Escape"');
    expect(filterMenuCssSource).toContain(".filter-menu__dropdown");
    expect(filterMenuCssSource).toContain(".filter-menu__submenu");
    expect(filterMenuSource).toContain("<SearchIcon width={12} height={12} />");
    expect(filterMenuCssSource).toContain(".filter-menu__search input");
    expect(prospectsViewSource).toContain(
      'className="filter-menu__submenu-search"',
    );
    expect(prospectsViewSource).toContain('role="menuitemcheckbox"');
    expect(prospectsViewSource).toContain("PROSPECT_STATUS_CONFIGS");
    expect(prospectsViewSource).not.toContain("ProspectFilterSection");
    expect(prospectsCssSource).toContain(".prospects-filter-option--green");
    expect(prospectsCssSource).toContain("font-size: 12px");
  });

  test("renders an interactive detail status between compact metadata dividers", () => {
    expect(accountOverviewSource).toContain("ProspectStatusCell");
    expect(accountOverviewSource).toContain(
      'className="account-panel__meta-item account-panel__prospect-status"',
    );
    expect(accountOverviewSource).toContain(
      "onChange={handleProspectStatusChange}",
    );
    expect(accountOverviewSource).toContain("account-panel__prospect-meta");
    expect(accountOverviewSource).toContain("<BarChartIcon />");
    expect(accountOverviewSource).toContain("<InboxIcon />");
    expect(accountOverviewSource).toContain("<ClockIcon />");
    expect(accountOverviewCssSource).toContain(
      ".account-panel__prospect-meta-field",
    );
    expect(accountOverviewCssSource).toContain(
      '.account-panel__stage-trigger[aria-expanded="true"]',
    );
    expect(accountOverviewSource).toContain('variant="detail"');
    expect(prospectStatusCellSource).toContain('"account-panel__stage--empty"');
    expect(prospectStatusCellSource).toContain("<StageIcon");
    expect(prospectStatusCellSource).toContain(
      'className="inline-stage-dropdown__shortcut"',
    );
    expect(prospectStatusCellSource).toContain("/^[1-9]$/.test(event.key)");
    expect(accountOverviewCssSource).not.toContain(
      ".account-panel__prospect-badge {",
    );
  });

  test("enhances blank baseline and workspace-defined prospect attributes", () => {
    expect(prospectsViewSource).toContain("DEFAULT_AI_ENRICHMENT_ATTRIBUTES");
    expect(prospectsViewSource).toContain('key: "Company description"');
    expect(prospectsViewSource).toContain('key: "LinkedIn URL"');
    expect(prospectsViewSource).toContain(
      "customAttributeDisplayTypes.get(key)",
    );
    expect(prospectsViewSource).toContain("suggestion?.attributes ?? []");
    expect(prospectsViewSource).toContain("confidence < 0.7");
    expect(nativeProspectResearchSource).toContain(
      "ProspectEnhancementAttributeSuggestion",
    );
    expect(nativeProspectResearchSource).toContain(
      "parse_prospect_enhancement_content",
    );
    expect(browserPlatformSource).toContain("blankAttributesByKey");
    expect(browserPlatformSource).toContain('responseFormat: "json_object"');
  });
});

describe("prospect view links", () => {
  test("preserves custom sorting and special characters", () => {
    const view = {
      ...parseProspectViewHash(""),
      search: "50% + café #1",
      sortField: "custom" as const,
      sortCustomField: "Sales & marketing",
      sortCustomFieldType: "currency" as const,
    };
    const url = new URL(buildProspectViewLink(view, "/team-1/prospects"));
    expect(url.pathname).toBe("/team-1/prospects");
    expect(parseProspectViewHash(url.hash)).toEqual(view);
  });

  test("ignores invalid filters and incomplete custom sorts", () => {
    const view = parseProspectViewHash("#statuses=bad&minScore=NaN&sort=custom");
    expect(view).toEqual(parseProspectViewHash(""));
    expect(new URL(buildProspectViewLink(view, "/team/prospects")).hash).toBe("");
  });
});
