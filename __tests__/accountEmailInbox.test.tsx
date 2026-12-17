import { expect, it, spyOn } from "bun:test";
import { ACCOUNT_EMAIL_CONTEXT_EVENT } from "../src/utils/accountEmailThreads";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { AccountEmailInbox } from "../src/components/AccountEmailSection";
import type { AccountEmailPreview } from "../src/types";

const customerLine =
  "Please let us know if you have any questions or feedback.";
const sentLine = "I shared the proposal with our team.";
const customerMessage: AccountEmailPreview = {
  id: "customer-message",
  thread_id: "proposal",
  subject: "Proposal",
  direction: "incoming",
  from_name: "Alex Rivera",
  from_email: "alex@customer.test",
  to_emails: ["rep@ida.test"],
  sent_at: 100,
  attachments: ["Proposal.pdf"],
  body_preview: customerLine,
  body_text: customerLine,
  gmail_url: "https://mail.google.com/mail/u/0/#all/customer-message",
};
const sentReply: AccountEmailPreview = {
  ...customerMessage,
  id: "sent-reply",
  direction: "outgoing",
  from_name: "Rep",
  from_email: "rep@ida.test",
  to_emails: ["alex@customer.test"],
  sent_at: 200,
  attachments: [],
  body_preview: sentLine,
  body_text: `${sentLine}\n\nOn Monday, Alex Rivera wrote:\n> ${customerLine}`,
  gmail_url: "https://mail.google.com/mail/u/0/#all/sent-reply",
};

async function withInbox(check: (container: HTMLDivElement) => Promise<void>) {
  const dom = new Window();
  const globals = {
    window: dom,
    document: dom.document,
    localStorage: dom.localStorage,
    CustomEvent: dom.CustomEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previousGlobals = Object.keys(globals).map(
    (key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const,
  );
  Object.assign(globalThis, globals);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <AccountEmailInbox
          vaultId="test-vault"
          accountId="test-account"
          accountIdentifier="test-account"
          accountName="Customer"
          accountDomain="customer.test"
          currentUserEmail="rep@ida.test"
          hasDomain
          emails={[customerMessage, sentReply]}
          tasks={[]}
          onFollowUp={() => {}}
        />,
      );
    });

    await check(container);
  } finally {
    await act(async () => root.unmount());
    await dom.happyDOM.abort();
    for (const [key, descriptor] of previousGlobals) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

it("shows the sent reply alongside its sender and timestamp during review", async () => {
  await withInbox(async (container) => {
    expect(container.textContent).toContain("Review sent reply");
    expect(
      container.querySelector(".email-inbox__sender-name")?.textContent,
    ).toBe("You");
    expect(container.querySelector("time")?.dateTime).toBe(
      new Date(sentReply.sent_at * 1000).toISOString(),
    );
    expect(container.querySelector(".email-inbox__scan")?.textContent).toBe(
      sentLine,
    );
  });
});

it("completes each menu action when a pointer click blurs the focused option in WebKit", async () => {
  await withInbox(async (container) => {
    const more = container.querySelector<HTMLButtonElement>('[aria-label="More thread options"]')!;
    const choose = async (label: string) => {
      await act(async () => more.click());
      const panel = container.querySelector<HTMLElement>("[data-thread-options]")!;
      const option = [...panel.querySelectorAll("button")].find((button) => button.textContent === label)!;
      expect(panel.contains(document.activeElement)).toBe(true);
      await act(async () => {
        option.dispatchEvent(new window.PointerEvent("pointerdown", { bubbles: true }));
        (document.activeElement as HTMLElement).blur();
      });
      expect(option.isConnected).toBe(true);
      await act(async () => option.click());
      expect(more.getAttribute("aria-expanded")).toBe("false");
    };

    const open = spyOn(window, "open").mockReturnValue(null);
    try {
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Reply in Gmail"]')!.click());
      expect(open).toHaveBeenLastCalledWith("https://mail.google.com/mail/?authuser=rep%40ida.test#all/proposal", "_blank", "noopener,noreferrer");

      await choose("Thread details & attachments");
      const dialog = document.querySelector("dialog")!;
      expect(dialog.open).toBe(true);
      const select = dialog.querySelector("select")!;
      expect(select.value).toBe(sentReply.id);
      await act(async () => {
        select.value = customerMessage.id;
        select.dispatchEvent(new window.Event("change", { bubbles: true }));
      });
      await act(async () => dialog.querySelector<HTMLButtonElement>(".email-thread-details__attachment")!.click());
      expect(open).toHaveBeenLastCalledWith("https://mail.google.com/mail/?authuser=rep%40ida.test#all/customer-message", "_blank", "noopener,noreferrer");
      await act(async () => dialog.querySelector<HTMLButtonElement>('[aria-label="Close thread details"]')!.click());
      expect(document.activeElement).toBe(more);

      let context = "";
      window.addEventListener(ACCOUNT_EMAIL_CONTEXT_EVENT, (event) => {
        context = (event as CustomEvent<{ text: string }>).detail.text;
      }, { once: true });
      await choose("Use in Ida");
      expect(context).toContain(sentLine);
      expect(context).toContain("authuser=rep%40ida.test#all/sent-reply");

      await choose("Mark reviewed");
      expect(container.textContent).toContain("Waiting on customer");
      await choose("Mark for review");
      expect(container.textContent).toContain("Review sent reply");
    } finally {
      open.mockRestore();
    }
  });
});
