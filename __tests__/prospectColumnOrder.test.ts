import { describe, expect, test } from "bun:test";
import {
  moveProspectColumn,
  prospectColumnOrderStorageKey,
  reconcileProspectColumnOrder,
} from "../src/lib/prospectColumnOrder";

const prospectsViewSource = await Bun.file(
  "src/components/prospects/ProspectsView.tsx",
).text();
const prospectsCssSource = await Bun.file(
  "src/components/prospects/ProspectsView.css",
).text();

describe("prospect column ordering", () => {
  test("keeps saved columns while inserting newly available columns naturally", () => {
    expect(
      reconcileProspectColumnOrder(
        ["score", "company", "updated", "removed"],
        ["company", "status", "score", "custom:region", "updated"],
      ),
    ).toEqual(["status", "score", "company", "custom:region", "updated"]);
  });

  test("removes unknown and duplicate saved columns", () => {
    expect(
      reconcileProspectColumnOrder(
        ["source", "source", "missing", "company"],
        ["company", "status", "source"],
      ),
    ).toEqual(["status", "source", "company"]);
  });

  test("moves a column to either side of the drop target", () => {
    const order = ["company", "status", "score", "industry"];
    expect(moveProspectColumn(order, "industry", "status", "before")).toEqual([
      "company",
      "industry",
      "status",
      "score",
    ]);
    expect(moveProspectColumn(order, "company", "score", "after")).toEqual([
      "status",
      "score",
      "company",
      "industry",
    ]);
  });

  test("scopes persisted order to its workspace", () => {
    expect(prospectColumnOrderStorageKey("vault-7")).toBe(
      "ida.prospects.column-order.v1:vault-7",
    );
  });

  test("connects drag, keyboard, persistence, and insertion feedback to headers", () => {
    expect(prospectsViewSource).toContain("orderedProspectColumns.map");
    expect(prospectsViewSource).toContain("prospects-column-drag-handle");
    expect(prospectsViewSource).toContain('event.key === "ArrowLeft"');
    expect(prospectsViewSource).toContain("window.localStorage.setItem");
    expect(prospectsCssSource).toContain(
      ".prospects-column-header.is-drop-before::before",
    );
  });
});
