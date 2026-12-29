import { expect, it, mock } from "bun:test";

// Bun's module mocks are process-wide. Keep the fixture out of other UI tests.
if (process.env.IDA_PROSPECT_FLOW_TEST !== "1") {
  it("covers prospect tracking, workspace visibility, and legacy company links", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_PROSPECT_FLOW_TEST: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stdout + stderr);
  });
} else {
  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "http://localhost/workspace/prospects" });
  Object.assign(globalThis, {
    window: dom, document: dom.document, localStorage: dom.localStorage, navigator: dom.navigator,
    HTMLElement: dom.HTMLElement, Element: dom.Element, ResizeObserver: dom.ResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { buildProspectPage, isProspectAccount, isQualifiedAccount, getAccountProperty } = await import("../src/lib/prospects");
  const account = {
    id: "acme-id", name: "Acme", domain: "acme.com;acme.org", vault_id: "workspace",
    stage: "Closed Won" as string | null, custom_properties: '{"Region":"West"}',
  };
  let clipboard = "";
  let writes = 0;
  let conflict = true;
  let newCompany: typeof account | undefined;
  const summaries = () => [account, ...(newCompany ? [newCompany] : [])].map(company => ({
    account: { ...company },
  })) as Parameters<typeof buildProspectPage>[0];
  const platform = await import("../src/lib/platform");
  mock.module("../src/lib/platform", () => ({
    ...platform,
    writeClipboardText: async (text: string) => { clipboard = text; },
    isDesktop: () => false, listen: async () => () => {}, askDialog: async () => true,
    normalizeId: String, saveDialog: async () => null,
    invoke: async (command: string, args: Record<string, string>) => {
      switch (command) {
        case "get_workspace_config": return { active_vaults: [{ vault_id: "workspace" }] };
        case "get_all_accounts_with_stats": return summaries();
        case "get_prospects_page": return buildProspectPage(summaries(), args);
        case "create_account":
          expect(newCompany).toBeUndefined();
          newCompany = { ...account, name: args.name, stage: args.stage, domain: args.domain,
            id: "new-id", custom_properties: args.customProperties };
          return newCompany.id;
        case "get_account": return { ...(args.accountId === newCompany?.id ? newCompany : account) };
        case "update_account":
          const company = args.accountId === newCompany?.id ? newCompany! : account;
          expect(args.accountId).toBe(company.id);
          if (conflict) {
            conflict = false;
            account.custom_properties = '{"Region":"East"}';
            throw new Error("Account properties changed");
          }
          expect(args.expectedCustomProperties).toBe(company.custom_properties);
          company.custom_properties = args.customProperties;
          writes++;
          return;
        default: throw new Error(`Unexpected command: ${command}`);
      }
    },
  }));
  const { ProspectsView } = await import("../src/components/prospects/ProspectsView");
  const { updateProspectTracking } = await import("../src/lib/prospectTracking");
  const { createMemoryHistory } = await import("@tanstack/react-router");
  mock.module("../src/App", () => ({ default: () => null }));
  const { router } = await import("../src/router");

  it("only shows account tracking actions in a Prospects-enabled workspace", async () => {
    const { AccountOverview } = await import("../src/components/AccountOverview");
    const { queryKeys } = await import("../src/lib/queryClient");
    const { renderToStaticMarkup } = await import("react-dom/server");
    const client = new QueryClient();
    client.setQueryData(queryKeys.workspaceConfig.all, {
      active_vaults: [{ vault_id: account.vault_id }],
    });
    const noop = () => {};
    const host = document.createElement("div");
    for (const customProperties of [null, '{"Prospect tracking":"true"}', '{"Lifecycle":"Prospect"}']) {
      client.setQueryData([...queryKeys.accounts.detail(account.id), account.vault_id], {
        ...account, custom_properties: customProperties,
      });
      for (const enabled of [false, true]) {
        host.innerHTML = renderToStaticMarkup(
          <QueryClientProvider client={client}>
            <AccountOverview accountId={account.id} prospectsEnabled={enabled}
              assigneeAvatarStyle="google" onClose={noop} onSessionSelect={noop}
              onEditAccount={noop} onNewSession={noop} onOpenNotes={noop}
              onNavigateToSessions={noop} onOpenTaskDetail={noop} />
          </QueryClientProvider>,
        );
        const hasAction = (name: string) => Array.from(host.querySelectorAll("button")).some(
          (button) => (button.getAttribute("aria-label") ?? button.textContent.trim()) === name,
        );
        expect(hasAction("Edit account")).toBe(true);
        expect(hasAction("Track in Prospects")).toBe(enabled && !customProperties);
        expect(hasAction("Stop tracking")).toBe(enabled && !!customProperties);
        expect(Boolean(host.querySelector('[aria-label="Prospecting"]'))).toBe(enabled && !!customProperties);
      }
    }
    client.clear();
  });

  it("copies the filtered Prospects view from an icon-only toolbar button", async () => {
    const client = new QueryClient();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const hash = "#q=A%2BB+%26+C&statuses=New&statuses=Ready&sources=R%26D&industries=Retail&enrichment=Complete&minScore=70&missingDomain=1&sort=name&dir=asc";
    window.location.hash = hash;
    try {
      await act(async () => root.render(
        <QueryClientProvider client={client}><ProspectsView /></QueryClientProvider>,
      ));
      const copy = host.querySelector<HTMLButtonElement>('header button[aria-label="Copy prospects link"]')!;
      expect(copy.textContent).toBe("");
      await act(async () => copy.click());
      expect(new URL(clipboard).pathname).toBe("/workspace/prospects");
      expect(new URL(clipboard).hash).toBe(hash);
      const clear = host.querySelector<HTMLButtonElement>(".prospects-clear-filters")!;
      await act(async () => clear.click());
      await act(async () => copy.click());
      expect(new URL(clipboard).hash).toBe("#q=A%2BB+%26+C&sort=name&dir=asc");
    } finally {
      await act(async () => root.unmount());
      window.location.hash = "";
      host.remove();
      client.clear();
    }
  });

  it("tracks the matched account and opens an already tracked match without writing again", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    const opened: Array<string | number> = [];
    const enterDomain = async (domain = "https://www.acme.org/about") => {
      const add = Array.from(host.querySelectorAll("button")).find(button => button.textContent === "Add prospect")!;
      await act(async () => add.click());
      const input = document.querySelector<HTMLInputElement>("#prospect-domain")!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, domain);
        input.dispatchEvent(new dom.Event("input", { bubbles: true }));
      });
      return document.querySelector<HTMLButtonElement>('[role="dialog"] button[type="submit"]')!;
    };
    try {
      await act(async () => root.render(
        <QueryClientProvider client={client}><ProspectsView onViewAccount={(id) => opened.push(id)} /></QueryClientProvider>,
      ));
      await act(async () => { await Bun.sleep(20); });
      let submit = await enterDomain();
      expect(submit.textContent).toBe("Track in Prospects");
      await act(async () => submit.click());
      expect(opened).toEqual([account.id]);
      expect(writes).toBe(1);
      expect(getAccountProperty(account, "Region")).toBe("East");
      expect(isProspectAccount(account)).toBe(true);
      expect(account.stage).toBe("Closed Won");
      submit = await enterDomain();
      expect(submit.textContent).toBe("View prospect");
      await act(async () => submit.click());
      expect(opened).toEqual([account.id, account.id]);
      expect(writes).toBe(1);
      await updateProspectTracking(account.id, "stop");
      expect(buildProspectPage(summaries()).total_count).toBe(0);
      await updateProspectTracking(account.id, "track");
      expect(getAccountProperty(account, "Region")).toBe("East");
      expect(buildProspectPage(summaries()).total_count).toBe(1);

      submit = await enterDomain("starter.example");
      expect(submit.textContent).toBe("Add Prospect");
      await act(async () => submit.click());
      expect(opened.at(-1)).toBe("new-id");
      expect(writes).toBe(3); // Creating a prospect uses one insert, without a follow-up edit.
      expect(isProspectAccount(newCompany!)).toBe(true);
      expect(isQualifiedAccount(newCompany!)).toBe(false);
      await updateProspectTracking(newCompany!.id, "qualify");
      expect(isQualifiedAccount(newCompany!)).toBe(true);
      expect(isProspectAccount(newCompany!)).toBe(true);
      await updateProspectTracking(newCompany!.id, "stop");
      expect(isProspectAccount(newCompany!)).toBe(false);
      expect(isQualifiedAccount(newCompany!)).toBe(true);
    } finally {
      await act(async () => root.unmount());
      client.clear();
      host.remove();
    }
  });

  it("replaces legacy detail and notes links and preserves the originating tab", async () => {
    for (const suffix of ["", "/notes"]) {
      const history = createMemoryHistory({ initialEntries: ["/workspace/prospects"] });
      router.update({ history });
      await router.load();
      await router.navigate({ href: `/workspace/prospects/acme${suffix}?ref=email#item` });
      expect(router.state.location.href).toBe(`/workspace/accounts/acme${suffix}?ref=email#item`);
      expect(router.state.location.state.fromProspects).toBe(true);
      history.back();
      await router.load();
      expect(router.state.location.pathname).toBe("/workspace/prospects");
    }
  });
}
