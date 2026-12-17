import { expect, test, afterAll } from "bun:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

const browser = new Window({ url: "http://localhost/acme" });
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "CustomEvent", "localStorage"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === "window" ? browser : (browser as any)[key] });
}
(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
const originalFetch = globalThis.fetch;
const originalNow = Date.now;
afterAll(() => { globalThis.fetch = originalFetch; Date.now = originalNow; });
const { invoke } = await import("../../src/lib/platform");
const { useWorkspaceLogoUrl } = await import("../../src/hooks/useWorkspaceLogoUrl");

let now = originalNow();
Date.now = () => now;
let vault = { vault_id: "acme", name: "Acme", slug: "acme", logo_url: "https://example.com/old.png", last_modified: 1 };
let picture = "https://lh3.googleusercontent.com/old";
let profileReads = 0;
let resolveImage: (url: string) => Promise<string> = async () => "https://storage.example/signed?X-Amz-Signature=valid";
const writes: Record<string, unknown>[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/api/auth/me")) {
    profileReads++;
    expect(init?.cache).toBe("no-store");
    return Response.json({ email: "user@example.com", name: "User", picture });
  }
  if (url.endsWith("/api/sync/vaults")) return Response.json([vault]);
  if (url.endsWith("/register")) {
    const update = JSON.parse(String(init?.body));
    writes.push(update);
    vault = { ...vault, ...update, logo_url: update.logo_url === undefined ? vault.logo_url : update.logo_url || null, last_modified: 2 };
    return Response.json(vault);
  }
  if (url.endsWith("/images/resolve")) {
    return Response.json({ url: await resolveImage(JSON.parse(String(init?.body)).url) });
  }
  throw new Error(`Unexpected request: ${url}`);
}) as typeof fetch;

test("web workspace writes persist, reload, preserve and reset the logo", async () => {
  await invoke("list_vaults");
  const updated = await invoke<any>("update_vault", { vaultId: "acme", updates: { logo_url: "https://example.com/new.png" } });
  expect(writes.at(-1)?.logo_url).toBe("https://example.com/new.png");
  expect(updated.logo_url).toBe("https://example.com/new.png");
  expect((await invoke<any[]>("list_vaults"))[0].logo_url).toBe(updated.logo_url);
  await invoke("update_vault", { vaultId: "acme", updates: { name: "Renamed" } });
  expect(writes.at(-1)).not.toHaveProperty("logo_url");
  expect((await invoke<any[]>("list_vaults"))[0].logo_url).toBe(updated.logo_url);
  await invoke("update_vault", { vaultId: "acme", updates: { logo_url: "" } });
  expect(writes.at(-1)?.logo_url).toBe("");
  expect((await invoke<any[]>("list_vaults"))[0].logo_url).toBeNull();
});

test("browser profile cache expires and supports a forced refresh", async () => {
  expect((await invoke<any>("get_user_info")).picture).toBe(picture);
  picture = "https://lh3.googleusercontent.com/new";
  await invoke("get_user_info");
  expect(profileReads).toBe(1);
  now += 61_000;
  expect((await invoke<any>("get_user_info")).picture).toBe(picture);
  expect(profileReads).toBe(2);
  await invoke("get_user_info", { force: true });
  expect(profileReads).toBe(3);
});

test("logos resolve private references and discard late responses after a source change", async () => {
  const pending = new Map<string, (url: string) => void>();
  resolveImage = (source) => new Promise(resolve => pending.set(source, resolve));
  const first = "https://storage.example/workspace/acme/images/first.png";
  const second = "https://storage.example/workspace/acme/images/second.png";
  const container = document.createElement("div");
  const root = createRoot(container);
  function Logo({ source }: { source: string | null }) {
    const url = useWorkspaceLogoUrl(source, 123);
    return <span>{url ?? "pending"}</span>;
  }
  await act(async () => root.render(<Logo source={first} />));
  expect(container.textContent).toBe("pending");
  await act(async () => root.render(<Logo source={second} />));
  await act(async () => pending.get(second)!("https://storage.example/second?X-Amz-Signature=valid"));
  expect(container.textContent).toBe("https://storage.example/second?X-Amz-Signature=valid");
  await act(async () => pending.get(first)!("https://storage.example/first?X-Amz-Signature=old"));
  expect(container.textContent).toBe("https://storage.example/second?X-Amz-Signature=valid");
  await act(async () => root.render(<Logo source={null} />));
  expect(container.textContent).toBe("pending");
  await act(async () => root.unmount());
});
