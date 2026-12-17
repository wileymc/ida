import { expect, it } from "bun:test";

if (process.env.IDA_TIMER_TEST_WORKER !== "1") {
  it("persists timer controls across account navigation and remounts", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_TIMER_TEST_WORKER: "1" }, stdout: "pipe", stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stdout + stderr);
    expect(code).toBe(0);
  });
} else {
  const { Window } = await import("happy-dom");
  const dom = new Window({ url: "http://localhost" });
  Object.assign(globalThis, {
    window: dom, document: dom.document, localStorage: dom.localStorage,
    navigator: dom.navigator, Event: dom.Event, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { act } = await import("react");
  const { createRoot } = await import("react-dom/client");
  const { AccountTimeTracker } = await import("../src/components/AccountTimeTracker");
  const { accountTimerStorageKey, parseAccountTimer } = await import("../src/utils/accountTimer");

  it("restores the running interval, aggregates on pause, and isolates users", async () => {
    const key = accountTimerStorageKey("me@example.com", "workspace");
    localStorage.setItem(key, JSON.stringify({
      totals: { a: 60000 }, active: { accountId: "a", startedAt: Date.now() - 10000 },
    }));
    const container = document.createElement("div");
    document.body.append(container);
    let root = createRoot(container);
    const render = async (accountId = "a", email = "me@example.com") => {
      await act(async () => root.render(
        <AccountTimeTracker accountId={accountId} email={email} workspaceId="workspace" />,
      ));
    };
    const button = () => container.querySelector("button")!;
    try {
      await render();
      expect(button().getAttribute("aria-pressed")).toBe("true");
      expect(container.textContent).toContain("This month00:10");
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
      expect(document.querySelector('[role="dialog"]')?.textContent).toContain("01:00 of earlier saved time");
      await act(async () => document.querySelector<HTMLButtonElement>('.account-time-popover__period button')!.click());
      expect(container.textContent).toContain("All time01:10");
      await render("b");
      expect(button().getAttribute("aria-pressed")).toBe("false");
      await act(async () => button().click());
      expect(parseAccountTimer(localStorage.getItem(key)).running.b).toBeNumber();
      expect(parseAccountTimer(localStorage.getItem(key)).running.a).toBeNumber();
      expect(parseAccountTimer(localStorage.getItem(key)).totals.a).toBe(60000);
      await act(async () => root.unmount());
      root = createRoot(container);
      await render("b");
      expect(button().getAttribute("aria-pressed")).toBe("true");
      await act(async () => button().click());
      expect(parseAccountTimer(localStorage.getItem(key)).running.b).toBeUndefined();
      expect(parseAccountTimer(localStorage.getItem(key)).running.a).toBeNumber();
      await render("a", "other@example.com");
      expect(container.textContent).toContain("00:00");
      expect(button().getAttribute("aria-pressed")).toBe("false");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("saves manual additions and opt-in meetings, validates inputs and restores focus", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const key = accountTimerStorageKey("manual@example.com", "workspace");
    const sessions = [{ id: "meeting", created_at: Date.now() / 1000 - 3600, ended_at: Date.now() / 1000 - 1800, total_duration: 1800, calendar_event_id: null }] as any;
    const render = async () => act(async () => root.render(
      <AccountTimeTracker accountId="a" email="manual@example.com" workspaceId="workspace" sessions={sessions} />,
    ));
    const details = () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!;
    try {
      await render();
      await act(async () => details().click());
      const dialog = () => document.querySelector('[role="dialog"]')!;
      expect(dialog().textContent).toContain("Meetings · 1");
      expect(dialog().textContent).toContain("30:00 · off");
      const form = dialog().querySelector("form")!;
      await act(async () => form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })));
      expect(dialog().querySelector('[role="alert"]')?.textContent).toContain("positive duration");
      const input = dialog().querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
      // Use the native setter to emulate typing through React's value tracker.
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, "1");
        input.dispatchEvent(new dom.Event("input", { bubbles: true }));
      });
      await act(async () => form.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })));
      expect(parseAccountTimer(localStorage.getItem(key)).manual.a).toBe(3600000);
      expect(container.textContent).toContain("1:00:00");
      const checkbox = dialog().querySelector<HTMLInputElement>('input[type="checkbox"]')!;
      await act(async () => checkbox.click());
      expect(parseAccountTimer(localStorage.getItem(key)).includeMeetings.a).toBe(true);
      expect(container.textContent).toContain("1:30:00");
      await act(async () => dialog().dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(details());
      await render();
      expect(container.textContent).toContain("1:30:00");
      await act(async () => details().click());
      await act(async () => document.body.dispatchEvent(new dom.PointerEvent("pointerdown", { bubbles: true })));
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("edits paused timer time, persists corrections and prevents editing while running", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const { emptyAccountTimer, accountMonthKey } = await import("../src/utils/accountTimer");
    const key = accountTimerStorageKey("edit@example.com", "workspace");
    const month = accountMonthKey(Date.now());
    localStorage.setItem(key, JSON.stringify({ ...emptyAccountTimer(), totals: { a: 7200000 },
      months: { [month]: { totals: { a: 7200000 }, manual: {} } } }));
    const change = async (label: string, value: string) => act(async () => {
      const input = document.querySelector<HTMLInputElement>(`[aria-label="${label}"]`)!;
      Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new dom.Event("input", { bubbles: true }));
    });
    try {
      await act(async () => root.render(<AccountTimeTracker accountId="a" email="edit@example.com" workspaceId="workspace" />));
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
      const edit = () => document.querySelector<HTMLButtonElement>('[aria-label="Edit timer time"]')!;
      await act(async () => edit().click());
      expect(document.querySelector<HTMLInputElement>('[aria-label="Timer hours"]')!.value).toBe("2");
      await change("Timer minutes", "60");
      const submit = async () => act(async () => document.querySelector('.account-time-popover__editor')!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })));
      await submit();
      expect(document.querySelector('[role="alert"]')?.textContent).toContain("between 0 and 59");
      expect(parseAccountTimer(localStorage.getItem(key)).totals.a).toBe(7200000);
      await change("Timer hours", "0");
      await change("Timer minutes", "15");
      await change("Timer seconds", "30");
      await submit();
      expect(parseAccountTimer(localStorage.getItem(key)).months[month].totals.a).toBe(930000);
      expect(parseAccountTimer(localStorage.getItem(key)).totals.a).toBe(930000);
      expect(container.textContent).toContain("15:30");
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-pressed="false"]')!.click());
      expect(edit().disabled).toBe(true);
      expect(document.querySelector('.account-time-popover__editor')).toBeNull();
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

  it("switches months and adds manual time to the selected month", async () => {
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const { addManualAccountTime, emptyAccountTimer } = await import("../src/utils/accountTimer");
    const key = accountTimerStorageKey("months@example.com", "workspace");
    const state = addManualAccountTime(emptyAccountTimer(), "a", 7200000, "2025-01");
    localStorage.setItem(key, JSON.stringify(state));
    try {
      await act(async () => root.render(<AccountTimeTracker accountId="a" email="months@example.com" workspaceId="workspace" />));
      expect(container.textContent).toContain("This month00:00");
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-haspopup="dialog"]')!.click());
      const dialog = document.querySelector('[role="dialog"]')!;
      const input = dialog.querySelector<HTMLInputElement>('input[type="month"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, "2025-01");
        input.dispatchEvent(new dom.Event("input", { bubbles: true }));
      });
      expect(container.textContent).toContain("January 20252:00:00");
      const hours = dialog.querySelector<HTMLInputElement>('input[inputmode="numeric"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(hours, "1");
        hours.dispatchEvent(new dom.Event("input", { bubbles: true }));
      });
      await act(async () => dialog.querySelector("form")!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true })));
      expect(container.textContent).toContain("January 20253:00:00");
      expect(parseAccountTimer(localStorage.getItem(key)).months["2025-01"].manual.a).toBe(10800000);
      await act(async () => dialog.querySelector<HTMLButtonElement>('.account-time-popover__period button')!.click());
      expect(container.textContent).toContain("All time3:00:00");
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });

}
