import { expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import type { TalkTrack } from "../../src/types";

const dom = new Window({ url: "http://localhost" });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  localStorage: dom.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
});
const platform = await import("../../src/lib/platform");
mock.module("../../src/lib/platform", () => ({
  ...platform,
  invoke: async () => [],
  listen: async () => () => {},
  isDesktop: () => false,
  normalizeId: (id: unknown) => id == null ? null : String(id),
}));
const { createRoot } = await import("react-dom/client");
const { LeftNav } = await import("../../src/components/layout/LeftNav");

test("Show more stays open across refreshes until Show less is clicked", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const tracks = Array.from({ length: 8 }, (_, index) => ({
    id: `track-${index}`, title: `Talk track ${index + 1}`,
  })) as TalkTrack[];
  const render = async (talkTracks = tracks, activeSection: "sessions" | "talk-tracks" = "sessions") => {
    await act(async () => root.render(
      <LeftNav activeSection={activeSection} onNavigate={() => {}}
        assigneeAvatarStyle="google" talkTracks={talkTracks} />,
    ));
  };
  const trigger = () => container.querySelector<HTMLButtonElement>('[data-nav-id="talk-tracks"] .nav-item-expandable-trigger')!;
  const list = () => container.querySelector('[data-nav-id="talk-tracks"]')!.nextElementSibling!;
  const toggle = () => list().querySelector<HTMLButtonElement>(".nav-chat-show-more")!;
  const rows = () => list().querySelectorAll(".nav-chat-thread-btn");
  try {
    await render();
    await act(async () => trigger().click());
    expect(rows().length).toBe(5);
    await act(async () => toggle().click());
    expect(rows().length).toBe(8);
    expect(toggle().textContent).toBe("Show less");

    // Background refreshes may briefly supply empty or partial data.
    for (const refreshedTracks of [[], tracks.slice(0, 5), tracks.map((track) => ({ ...track }))]) {
      await render(refreshedTracks);
      expect(trigger().getAttribute("aria-expanded")).toBe("true");
      expect(list().getAttribute("aria-hidden")).toBe("false");
    }
    expect(rows().length).toBe(8);
    expect(toggle().textContent).toBe("Show less");
    await render(tracks, "talk-tracks");
    expect(rows().length).toBe(8);

    await act(async () => toggle().click());
    expect(rows().length).toBe(5);
    expect(toggle().textContent).toBe("Show more");
    await render([]);
    await render();
    expect(rows().length).toBe(5);
    expect(toggle().textContent).toBe("Show more");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("keeps Talk Tracks open through empty refreshes, selection, and parent updates", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const tracks = [{ id: "track", title: "My talk track" }] as TalkTrack[];
  const navigations: string[] = [];
  const selections: unknown[] = [];
  const render = async (talkTracks = tracks, activeSection: "sessions" | "talk-tracks" = "sessions") => {
    await act(async () => root.render(
      <LeftNav activeSection={activeSection} onNavigate={(id) => navigations.push(id)}
        assigneeAvatarStyle="google" talkTracks={talkTracks}
        onSelectTalkTrack={(id) => selections.push(id)} />,
    ));
  };
  const trigger = () => container.querySelector<HTMLButtonElement>('[data-nav-id="talk-tracks"] .nav-item-expandable-trigger')!;
  const list = () => container.querySelector('[data-nav-id="talk-tracks"]')!.nextElementSibling!;
  try {
    await render();
    await act(async () => trigger().click());
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    await render([]);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(list().getAttribute("aria-hidden")).toBe("false");
    expect(list().classList.contains("is-expanded")).toBe(true);
    await render();
    expect(list().textContent).toContain("My talk track");
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    await act(async () => container.querySelector<HTMLButtonElement>('[title="My talk track"]')!.click());
    await render(tracks, "talk-tracks");
    expect(selections).toEqual(["track"]);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    await render([]);
    await act(async () => trigger().click());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
    expect(navigations).toEqual([]);
    await act(async () => trigger().click());
    expect(navigations).toEqual(["talk-tracks"]);
    await render();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
