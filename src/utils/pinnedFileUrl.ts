import { invoke } from "../lib/platform";

/** Refresh private file links before use, including links saved before expiry. */
export async function resolvePinnedFileUrl(url: string): Promise<string> {
  const path = new URL(url).pathname;
  const vault = path.match(/\/workspace\/([^/]+)\/(?:files|images)\//)?.[1];
  if (!vault) return url;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      invoke<string>("resolve_note_image", { vaultId: decodeURIComponent(vault), url }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Couldn’t load the file link. Please try again.")), 20_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
