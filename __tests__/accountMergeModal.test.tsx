import { afterAll, expect, it, mock } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { Account } from "../src/types";

// Isolate the platform mock from the rest of the Bun suite.
if (process.env.IDA_MERGE_MODAL_TEST !== "1") {
  it("reviews a saved secondary domain before merging accounts", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_MERGE_MODAL_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, out, err] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    if (code) throw new Error(out + err);
  });
} else {
  const dom = new Window();
  Object.assign(globalThis, { window: dom, document: dom.document, CustomEvent: dom.CustomEvent, IS_REACT_ACT_ENVIRONMENT: true });
  const { createRoot } = await import("react-dom/client");
  const target = {
    id: "keep", vault_id: "example", name: "Example Learning",
    domain: "learning.example.org, campus.example.org, gmail.com", updated_at: 10,
  } as Account;
  const accounts = [
    target, { ...target, id: "old", name: "Campus", domain: "https://WWW.CAMPUS.example.org/about" },
    { ...target, id: "other-vault", name: "Another workspace", vault_id: "other" },
    { ...target, id: "freemail", name: "Personal email", domain: "gmail.com" },
  ].map(account => ({ account }));
  const writes: unknown[] = [];
  let fail = false;
  let remotePreview = false;
  mock.module("../src/utils/toastUtils", () => ({ toastError: () => {}, toastSuccess: () => {} }));
  mock.module("../src/lib/platform", () => ({
    isDesktop: () => false,
    invoke: async (command: string, args: unknown) => {
      if (command === "get_all_accounts_with_stats") return accounts;
      if (command === "get_workspace_config") return { active_vaults: [{ vault_id: "example" }] };
      if (command === "get_account_merge_matches") {
        if (remotePreview) return [
          { id: "cloud-only", name: "Cloud Campus", domains: ["campus.example.org"], preview: {
            people: 5, notes: 1, comments: 1, tasks: 0, meetings: 1,
            excerpt_kind: "note", excerpt: "Procurement will confirm the renewal timeline on Friday.",
          } },
          { id: "other-match", name: "Other Campus", domains: ["campus.example.org"], preview: {
            people: 0, notes: 0, comments: 0, tasks: 0, meetings: 0, excerpt_kind: null, excerpt: null,
          } },
        ];
        throw new Error("Offline preview");
      }
      if (command === "merge_accounts") {
        writes.push(args);
        if (fail) throw new Error("The accounts have changed");
      }
      return null;
    },
  }));
  const { AccountModal } = await import("../src/components/AccountModal");
  afterAll(() => { mock.restore(); dom.happyDOM.abort(); });

  it("keeps the edited account, supports backing out, and keeps a failed merge open", async () => {
    const client = new QueryClient();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const close = mock(() => {});
    const save = mock(async () => {});
    const render = () => act(async () => {
      root.render(<QueryClientProvider client={client}>
        <AccountModal account={target} onClose={close} onSave={save} />
      </QueryClientProvider>);
    });
    const submit = () => act(async () => {
      document.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
    });
    const click = (label: string) => act(async () => {
      [...document.querySelectorAll("button")].find(button => button.textContent?.trim() === label)!.click();
    });
    try {
      await render();
      await submit();
      const dialog = document.querySelector('[role="dialog"]')!;
      expect(dialog.querySelector('[aria-label="Account to keep"] h4')?.textContent).toBe(target.name);
      expect(dialog.querySelector(".account-merge-source-name strong")?.textContent).toBe("Campus");
      expect(dialog.querySelector(".account-merge-source-name .account-merge-domain")?.textContent).toBe("campus.example.org");
      expect(dialog.querySelector(".account-merge-counts")).toBeNull();
      expect(dialog.querySelector(".account-merge-excerpt")).toBeNull();
      expect(writes).toHaveLength(0);
      await click("Back");
      expect(save).toHaveBeenCalledTimes(0);
      await submit();
      await click("Keep separate");
      expect(save).toHaveBeenCalledTimes(1);
      expect(writes).toHaveLength(0);
      // The parent owns dismissal after ordinary saves.
      await click("Back");
      await submit();
      fail = true;
      await click("Merge accounts");
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("The accounts have changed");
      expect(close).toHaveBeenCalledTimes(0);
      fail = false;
      await click("Merge accounts");
      expect(writes.at(-1)).toMatchObject({ vaultId: "example", request: {
        target_id: target.id, source_ids: ["old"], domain: target.domain,
      } });
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => root.unmount());
      client.clear();
      host.remove();
    }
  });
  it("reviews a newly entered domain against accounts only the server knows about", async () => {
    remotePreview = true;
    const client = new QueryClient();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const originalWrites = writes.length;
    const saved = mock(async () => {});
    try {
      await act(async () => {
        root.render(<QueryClientProvider client={client}>
          <AccountModal account={{ ...target, domain: "learning.example.org" }} onClose={() => {}} onSave={saved} />
        </QueryClientProvider>);
      });
      await act(async () => {
        const input = document.querySelector<HTMLInputElement>("#account-domain")!;
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, "campus.example.org");
        input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
      });
      await act(async () => {
        document.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event);
      });
      const rows = document.querySelectorAll(".account-merge-sources > li");
      expect(rows.length).toBe(2);
      expect(rows[0].querySelector("strong")?.textContent).toBe("Cloud Campus");
      expect([...rows[0].querySelectorAll(".account-merge-counts li")].map(el => el.textContent))
        .toEqual(["5 people", "1 note", "1 comment", "1 meeting"]);
      expect(rows[0].querySelector(".account-merge-excerpt")?.textContent).toContain("Procurement will confirm");
      expect(rows[1].querySelector(".account-merge-excerpt")).toBeNull();
      expect(saved).toHaveBeenCalledTimes(0);
      expect(writes.length).toBe(originalWrites);
      await act(async () => {
        [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Merge accounts")!.click();
      });
      expect(writes.at(-1)).toMatchObject({ request: { domain: "learning.example.org, campus.example.org", target_id: "keep", source_ids: ["cloud-only", "other-match"] } });
    } finally {
      await act(async () => root.unmount());
      client.clear(); host.remove(); remotePreview = false;
    }
  });

}
