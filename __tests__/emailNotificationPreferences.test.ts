import { afterEach, expect, it } from "bun:test";
import { getEmailNotificationPreferences, invoke, updateEmailNotificationPreferences } from "../src/lib/platform";

const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
const originalFetch = globalThis.fetch;
const saved = { enabled: true, task_assigned: false, account_comments: true };

afterEach(() => {
  if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow);
  else Reflect.deleteProperty(globalThis, "window");
  globalThis.fetch = originalFetch;
});

it("loads and saves desktop preferences through native authenticated commands", async () => {
  const requests: { command: string; args: unknown }[] = [];
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: { getItem: () => null },
    __TAURI_INTERNALS__: { invoke: async (command: string, args: unknown) => {
      requests.push({ command, args });
      return saved;
    } },
  } });
  globalThis.fetch = (() => { throw new Error("Desktop must not use browser fetch"); }) as typeof fetch;
  expect(await getEmailNotificationPreferences()).toEqual(saved);
  expect(await updateEmailNotificationPreferences(saved)).toEqual(saved);
  expect(requests.map((request) => request.command)).toEqual([
    "get_email_notification_preferences", "update_email_notification_preferences",
  ]);
  expect(requests[1].args).toMatchObject({ preferences: saved });
});

it("preserves cookie authentication for browser preferences", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    location: { origin: "https://app.example.com" },
  } });
  const requests: { url: unknown; options?: RequestInit }[] = [];
  globalThis.fetch = (async (url, options) => {
    requests.push({ url, options });
    return Response.json(saved);
  }) as typeof fetch;
  expect(await getEmailNotificationPreferences()).toEqual(saved);
  expect(await updateEmailNotificationPreferences(saved)).toEqual(saved);
  expect(requests.every(({ url, options }) =>
    url === "https://app.example.com/api/email/notification-preferences" && options?.credentials === "include",
  )).toBe(true);
  expect(requests[1].options?.method).toBe("PUT");
  expect(JSON.parse(requests[1].options?.body as string)).toEqual(saved);
});

it("propagates browser load and save failures", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    location: { origin: "https://app.example.com" },
  } });
  globalThis.fetch = (async () => new Response(null, { status: 503 })) as typeof fetch;
  await expect(getEmailNotificationPreferences()).rejects.toThrow("Failed to load email preferences (503)");
  await expect(updateEmailNotificationPreferences(saved)).rejects.toThrow("Failed to save email preferences (503)");
});

it("reads and mutes comment emails for the selected workspace", async () => {
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    localStorage: { getItem: () => null },
    location: { origin: "https://app.example.com" },
  } });
  const requests: { url: unknown; options?: RequestInit }[] = [];
  globalThis.fetch = (async (url, options) => {
    requests.push({ url, options });
    return Response.json({ enabled: options?.method !== "PUT" });
  }) as typeof fetch;
  const workspaceId = "team/one";
  expect(await invoke("get_workspace_comment_emails", { workspaceId })).toEqual({ enabled: true });
  expect(await invoke("update_workspace_comment_emails", { workspaceId, enabled: false })).toEqual({ enabled: false });
  expect(requests.map(r => r.url)).toEqual(Array(2).fill("/api/sync/vault/team%2Fone/comment-emails"));
  expect(requests.every(r => r.options?.credentials === "include")).toBe(true);
  expect(JSON.parse(requests[1].options?.body as string)).toEqual({ enabled: false });
});
