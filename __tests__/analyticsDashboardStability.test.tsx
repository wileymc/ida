import { expect, it, mock } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AccountSummary, WorkspaceConfig } from "../src/types";

// Platform mocks and browser globals must not leak into other UI tests.
if (process.env.IDA_ANALYTICS_STABILITY_WORKER !== "1") {
  it("keeps analytics charts mounted through background sync and workspace changes", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_ANALYTICS_STABILITY_WORKER: "1" },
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
  Object.assign(globalThis, {
    window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
    cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  });
  const { createRoot } = await import("react-dom/client");
  const { queryKeys } = await import("../src/lib/queryClient");
  let resolveAccounts: (value: AccountSummary[]) => void;
  let rejectAccounts: (reason: Error) => void;
  let accountReads = 0;
  mock.module("../src/lib/platform", () => ({
    invoke: (command: string) => {
      if (command === "get_all_sessions") return Promise.resolve([]);
      if (command === "get_all_accounts_with_stats") {
        accountReads += 1;
        return new Promise<AccountSummary[]>((resolve, reject) => {
          resolveAccounts = resolve;
          rejectAccounts = reject;
        });
      }
      throw new Error(`Unexpected command: ${command}`);
    },
    isDesktop: () => false,
  }));
  const { default: Dashboard } = await import("../src/components/UserInsightsDashboard");
  const settle = () => new Promise((resolve) => setTimeout(resolve, 15));
  const summary = (stage: string) => ({
    account: { id: "account-1", name: "Example", domain: null, stage,
      created_at: Date.now() / 1000, updated_at: Date.now() / 1000 },
  }) as AccountSummary;

  it("waits for the initial read, then retains the graph through refresh, failure, and vault switching", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    const config = (vaultId: string) => ({ active_vaults: [{ vault_id: vaultId }] }) as WorkspaceConfig;
    client.setQueryData(queryKeys.workspaceConfig.all, config("vault-a"));
    const keyA = [...queryKeys.accounts.analyticsList(), "vault-a"];
    // A cache from an earlier visit still needs one fresh read on entry.
    client.setQueryData(keyA, [summary("Discovery")]);
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const render = () => root.render(<QueryClientProvider client={client}><Dashboard /></QueryClientProvider>);
    const stageChart = () => host.querySelector(".stack-chart");
    const sync = async () => {
      await act(async () => {
        window.dispatchEvent(new dom.CustomEvent("ida:sync-data-changed", { detail: { domains: ["accounts"] } }) as unknown as Event);
        await settle();
      });
    };
    try {
      await act(async () => { render(); await settle(); });
      expect(accountReads).toBe(1);
      expect(stageChart()).toBeNull();
      expect(host.textContent).toContain("Loading account stages...");

      await act(async () => { resolveAccounts([summary("Discovery")]); await settle(); });
      const chart = stageChart();
      expect(chart).not.toBeNull();
      const content = host.querySelector<HTMLDivElement>(".user-analytics-content")!;
      content.scrollTop = 420;
      await sync();
      expect(accountReads).toBe(2);
      expect(stageChart() === chart).toBe(true);
      expect(host.textContent).not.toContain("Loading account stages...");
      expect(content.scrollTop).toBe(420);

      await act(async () => { resolveAccounts([summary("Demo")]); await settle(); });
      expect(stageChart() === chart).toBe(true);
      expect(chart!.textContent).toContain("Demo");
      expect(chart!.textContent).not.toContain("Discovery");

      await sync();
      await act(async () => { rejectAccounts(new Error("Temporarily offline")); await settle(); });
      expect(stageChart() === chart).toBe(true);
      expect(chart!.textContent).toContain("Demo");
      // Unrelated parent renders must not restart reads or replace charts.
      await act(async () => { render(); await settle(); });
      expect(accountReads).toBe(3);
      expect(stageChart() === chart).toBe(true);

      await act(async () => { client.setQueryData(queryKeys.workspaceConfig.all, config("vault-b")); await settle(); });
      expect(accountReads).toBe(4);
      expect(stageChart()).toBeNull();
      expect(host.textContent).toContain("Loading account stages...");
      await act(async () => { resolveAccounts([summary("Negotiation")]); await settle(); });
      expect(stageChart()!.textContent).toContain("Negotiation");
      expect(stageChart()!.textContent).not.toContain("Demo");
    } finally {
      await act(async () => root.unmount());
      host.remove();
      client.clear();
      mock.restore();
      await dom.happyDOM.abort();
    }
  });
}
