import { describe, expect, it } from "bun:test";
import { createAccountViewSessionMap } from "../src/components/accounts/accountViewSession";

function storage() {
  const values = new Map<string, string>();
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
  };
}

const parseDraft = (value: unknown) => {
  if (!value || typeof value !== "object" || !("filters" in value) ||
    !Array.isArray(value.filters) || !value.filters.every(item => typeof item === "string")) return null;
  return { filters: value.filters as string[] };
};

describe("account view navigation session", () => {
  it("restores edited filters after leaving and remounting the list", () => {
    const session = storage();
    const list = createAccountViewSessionMap(session, "workspace-a", parseDraft);
    list.set("high-priority", {filters: ["High", "Active"]});
    list.set("assigned-to-me", {filters: ["me"]});

    const returned = createAccountViewSessionMap(session, "workspace-a", parseDraft);
    expect(returned.get("high-priority")).toEqual({filters: ["High", "Active"]});
    returned.set("high-priority", {filters: ["High"]});
    const reopened = createAccountViewSessionMap(session, "workspace-a", parseDraft);
    expect(reopened.get("high-priority")).toEqual({filters: ["High"]});
    expect(reopened.get("assigned-to-me")).toEqual({filters: ["me"]});
    expect(createAccountViewSessionMap(session, "workspace-b", parseDraft).size).toBe(0);
  });

  it("does not resurrect filters after clearing or reverting a draft", () => {
    const session = storage();
    const list = createAccountViewSessionMap(session, "workspace", parseDraft);
    list.set("active", {filters: ["Active"]});
    list.delete("active");
    expect(createAccountViewSessionMap(session, "workspace", parseDraft).has("active")).toBe(false);
    list.set("active", {filters: ["Active"]});
    list.clear();
    expect(createAccountViewSessionMap(session, "workspace", parseDraft).size).toBe(0);
  });

  it("keeps the return view per workspace until explicitly closed", () => {
    const session = storage();
    const parse = (value: unknown) => typeof value === "string" ? value : null;
    const routes = createAccountViewSessionMap(session, "routes", parse);
    routes.set("a", "my-pipeline");
    routes.set("b", "renewals");
    const reopened = createAccountViewSessionMap(session, "routes", parse);
    expect(reopened.get("a")).toBe("my-pipeline");
    reopened.delete("a");
    const returned = createAccountViewSessionMap(session, "routes", parse);
    expect(returned.get("a")).toBeUndefined();
    expect(returned.get("b")).toBe("renewals");
  });

  it("ignores malformed state and isolates an unresolved workspace", () => {
    const session = storage();
    session.setItem("workspace", JSON.stringify([["valid", {filters:["High"]}], ["bad", 3], null]));
    expect([...createAccountViewSessionMap(session, "workspace", parseDraft)])
      .toEqual([["valid", {filters:["High"]}]]);
    session.setItem("broken", "{");
    expect(createAccountViewSessionMap(session, "broken", parseDraft).size).toBe(0);
    createAccountViewSessionMap(session, null, parseDraft).set("draft", {filters:["High"]});
    expect(createAccountViewSessionMap(session, null, parseDraft).size).toBe(0);
  });

  it("still supports navigation when storage writes fail", () => {
    const unavailable = {getItem: () => {throw Error("Unavailable");}, setItem: () => {throw Error("Full");}};
    const list = createAccountViewSessionMap(unavailable, "workspace", parseDraft);
    list.set("draft", {filters:["High"]});
    expect(list.get("draft")).toEqual({filters:["High"]});
    expect(list.delete("draft")).toBe(true);
  });
});
