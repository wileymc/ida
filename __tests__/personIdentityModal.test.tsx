import { afterAll, expect, it, mock } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fixtureRecords, identityFixturePeople } from "./fixtures/peopleIdentityFixture";
import type { IdentityDetail } from "../src/lib/peopleIdentity";

// Keep the platform mock and DOM globals out of other test files.
if (process.env.IDA_PERSON_MODAL_TEST_WORKER !== "1") {
  it("renders person data before a slow response and retains it across reopening", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_PERSON_MODAL_TEST_WORKER: "1" },
      stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stdout + stderr);
    expect(code).toBe(0);
  });
} else {
  const dom = new Window();
  Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
  // happy-dom doesn't implement the native dialog lifecycle.
  Object.assign(dom.HTMLDialogElement.prototype, { showModal() {}, close() {} });
  const { createRoot } = await import("react-dom/client");
  let resolveRequest: (detail: IdentityDetail) => void;
  let requests = 0;
  mock.module("../src/lib/platform", () => ({
    invoke: () => {
      requests++;
      return new Promise<IdentityDetail>((resolve) => { resolveRequest = resolve; });
    },
  }));
  const { PersonIdentityModal } = await import("../src/components/PersonIdentityModal");
  afterAll(() => { mock.restore(); dom.happyDOM.abort(); });

  it("paints local fields immediately, requires a server revision, and revalidates cached details", async () => {
    const client = new QueryClient();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const people = fixtureRecords();
    const record = people[0];
    const detail: IdentityDetail = {
      person: { ...identityFixturePeople[0], title: "Updated title from server" },
      source: null, revision: "revision-1", conflicts: [], account_people: [], session_people: [],
    };
    const render = async (open: boolean) => act(async () => {
      root.render(<QueryClientProvider client={client}>{open && <PersonIdentityModal
        vaultId={record.vault_id} people={people} initialPersonId={record.person_id} onClose={() => {}}
      />}</QueryClientProvider>);
    });
    const edit = () => [...document.querySelectorAll("button")].find((button) => button.textContent === "Edit details")!;
    try {
      await render(true);
      expect(document.querySelector("dl")?.textContent).toContain(record.person_title!);
      expect(document.querySelector("ul")?.textContent).toContain(record.canonical_email);
      expect(document.body.textContent).not.toContain("Loading person details");
      expect(edit().disabled).toBe(true);
      expect(requests).toBe(1);
      await act(async () => { resolveRequest!(detail); await new Promise((resolve) => setTimeout(resolve, 10)); });
      expect(document.querySelector("dl")?.textContent).toContain("Updated title from server");
      expect(edit().disabled).toBe(false);
      await render(false);
      await render(true);
      expect(document.querySelector("dl")?.textContent).toContain("Updated title from server");
      expect(requests).toBe(2);
      expect(edit().disabled).toBe(true);
      await act(async () => { resolveRequest!(detail); await new Promise((resolve) => setTimeout(resolve, 10)); });
      await act(async () => edit().click());
      expect(document.querySelector('input')?.value).toBe(detail.person.name!);
    } finally {
      await act(async () => root.unmount());
      client.clear(); host.remove();
    }
  });
}
