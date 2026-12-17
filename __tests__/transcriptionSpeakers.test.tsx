import { expect, it, mock } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Window } from "happy-dom";
import React, { act } from "react";

if (process.env.IDA_SPEAKER_UI_TEST_WORKER !== "1") {
  it("edits and restores speaker assignments from the live transcript", async () => {
    const worker = Bun.spawn([process.execPath, "test", new URL(import.meta.url).pathname], {
      env: { ...process.env, IDA_SPEAKER_UI_TEST_WORKER: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [code, stdout, stderr] = await Promise.all([
      worker.exited, new Response(worker.stdout).text(), new Response(worker.stderr).text(),
    ]);
    if (code !== 0) throw new Error(stdout + stderr);
  });
} else {
  it("uses the workspace picker for repeated and streaming labels", async () => {
    const dom = new Window();
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { createRoot } = await import("react-dom/client");
    const users = [
      { email: "taylor@example.com", name: "Taylor Lee", can_read: true },
      { email: "riley@example.com", name: "Riley Chen", can_read: true },
    ];
    const contacts = [
      { person_id: "account-contact", canonical_email: "alex@example.net", person_name: "Alex Jordan" },
    ];
    const saved = new Map<string, { speakerLabel: string; userEmail: string; userName: string; personId?: string }>();
    const platform = await import("../src/lib/platform");
    mock.module("../src/lib/platform", () => ({
      ...platform,
      isDesktop: () => true,
      writeClipboardText: async () => {},
      invoke: async (command: string, args: {
        sessionId?: string; vaultId?: string; accountId?: string; speakerLabel?: string;
        personId?: string; userEmail?: string; userName?: string;
        newPerson?: { id: string; name: string; email: string | null };
      }) => {
        if (command === "get_vault_users") return users;
        if (command === "get_account_people") {
          expect(args.accountId).toBe("account-123");
          return [...contacts];
        }
        expect(args.sessionId).toBe("meeting-123");
        expect(args.vaultId).toBe("workspace-123");
        if (command === "refresh_transcript_speakers") {
          throw new Error("The configured server does not have the speaker route yet");
        }
        if (command === "get_transcript_speakers") {
          return { canEdit: true, assignments: Array.from(saved.values()) };
        }
        expect(command).toBe("set_transcript_speaker");
        const speakerLabel = args.speakerLabel!;
        if (args.newPerson || args.personId) {
          expect(args.accountId).toBe("account-123");
          if (args.newPerson) {
            expect(args.newPerson.email).toBeNull();
            contacts.push({
              person_id: args.newPerson.id,
              canonical_email: `contact:${args.newPerson.id}`,
              person_name: args.newPerson.name,
            });
          }
          const contact = contacts.find((person) => person.person_id === (args.newPerson?.id ?? args.personId))!;
          const assignment = { speakerLabel, userEmail: "", userName: contact.person_name, personId: contact.person_id };
          saved.set(speakerLabel, assignment);
          return assignment;
        }
        if (!args.userEmail) {
          saved.delete(speakerLabel);
          return null;
        }
        const user = users.find(({ email }) => email === args.userEmail)!;
        expect(args.userName).toBe(user.name);
        const assignment = { speakerLabel, userEmail: user.email, userName: user.name };
        saved.set(speakerLabel, assignment);
        return assignment;
      },
    }));
    const { TranscriptionPanel } = await import("../src/components/panels/TranscriptionPanel");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    const exported: string[][] = [];
    const turns = [
      { speaker: "Speaker A", text: "First turn", id: 1 },
      { speaker: "Speaker A", text: "Second turn", id: 2 },
    ];

    const render = (final = false) => act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <TranscriptionPanel
            transcriptTurns={final ? [...turns, { speaker: "Unknown Speaker", text: "Final turn", id: 3 }] : turns}
            partialSpeaker={final ? null : "Unknown speaker"}
            partialTranscript={final ? "" : "In progress"}
            speakerScope={{
              sessionId: "meeting-123", vaultId: "workspace-123", viewerEmail: "owner@example.com",
              accountId: "account-123", accountName: "Acme",
            }}
            isVisible
            onClear={() => {}}
            onExport={(lines) => { exported.push(lines); }}
          />
        </QueryClientProvider>,
      );
    });
    const label = (name: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="Edit speaker: ${name}"]`);
    const option = (name: string) =>
      Array.from(document.querySelectorAll<HTMLButtonElement>('button[role="option"]'))
        .find((button) => button.querySelector(".task-assignee-picker__name")?.textContent === name);
    const waitFor = async (predicate: () => unknown) => {
      for (let attempt = 0; attempt < 50 && !predicate(); attempt++) {
        await act(async () => Bun.sleep(10));
      }
      expect(Boolean(predicate())).toBe(true);
    };

    try {
      await render();
      await waitFor(() => label("Speaker A"));
      expect(label("Speaker A")!.classList.contains("ui-inline-edit-field")).toBe(true);
      await act(async () => label("Speaker A")!.click());
      await waitFor(() => option("Taylor Lee"));
      const search = document.querySelector('input[aria-label="Search people…"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(search, "Taylor");
        search.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
      });
      expect(option("Riley Chen")).toBeUndefined();
      await act(async () => option("Taylor Lee")!.click());
      await waitFor(() => label("Taylor Lee"));
      expect(container.querySelectorAll('button[aria-label="Edit speaker: Taylor Lee"]')).toHaveLength(2);

      await act(async () => label("Unknown speaker")!.click());
      await waitFor(() => option("Riley Chen"));
      await act(async () => option("Riley Chen")!.click());
      await waitFor(() => label("Riley Chen"));
      await render(true);
      expect(label("Riley Chen")).not.toBeNull();

      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Export transcription"]')!.click());
      expect(exported[0]).toEqual([
        "- **Taylor Lee:** First turn",
        "- **Taylor Lee:** Second turn",
        "- **Riley Chen:** Final turn",
      ]);

      await act(async () => root.render(null));
      client.clear();
      await render(true);
      await waitFor(() => label("Taylor Lee") && label("Riley Chen"));
      await act(async () => label("Riley Chen")!.click());
      await act(async () => option("Clear speaker assignment")!.click());
      await waitFor(() => label("Unknown Speaker"));
      expect(saved.has("unknown speaker")).toBe(false);
      expect(saved.has("speaker a")).toBe(true);

      await act(async () => label("Unknown Speaker")!.click());
      await waitFor(() => option("Alex Jordan"));
      await act(async () => option("Alex Jordan")!.click());
      await waitFor(() => label("Alex Jordan"));
      expect(saved.get("unknown speaker")?.personId).toBe("account-contact");

      await act(async () => label("Alex Jordan")!.click());
      const speakerSearch = document.querySelector('input[aria-label="Search people…"]')!;
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(speakerSearch, "Morgan Flores");
        speakerSearch.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
      });
      const add = document.querySelector<HTMLButtonElement>(".transcription-speaker-add")!;
      await act(async () => add.click());
      const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
      expect(dialog.textContent).toContain("Add person to Acme");
      expect(dialog.querySelector("input")?.value).toBe("Morgan Flores");
      await act(async () => dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!.click());
      await waitFor(() => label("Morgan Flores"));
      expect(contacts.find((person) => person.person_name === "Morgan Flores")?.person_id)
        .toBe(saved.get("unknown speaker")?.personId);
    } finally {
      await act(async () => root.unmount());
      client.clear();
      dom.happyDOM.abort();
    }
  });
}
