import type { AccountPreferenceStorage } from "./accountPreferences";

/** Tab-local view state survives list unmounts without modifying saved views. */
export function createAccountViewSessionMap<T>(
  storage: AccountPreferenceStorage,
  key: string | null,
  parse: (value: unknown) => T | null,
): Map<string, T> {
  const entries: Array<[string, T]> = [];
  try {
    const saved: unknown = key ? JSON.parse(storage.getItem(key) ?? "[]") : [];
    if (Array.isArray(saved)) {
      for (const entry of saved) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
        const value = parse(entry[1]);
        if (value !== null) entries.push([entry[0], value]);
      }
    }
  } catch { /* Invalid or unavailable session storage starts with a clean view. */ }

  const values = new Map(entries);
  const persist = () => {
    try {
      if (key) storage.setItem(key, JSON.stringify([...values]));
    } catch { /* In-memory navigation still works when storage is unavailable. */ }
  };
  values.set = (name, value) => {
    Map.prototype.set.call(values, name, value);
    persist();
    return values;
  };
  values.delete = name => {
    const removed = Map.prototype.delete.call(values, name);
    persist();
    return removed;
  };
  values.clear = () => {
    Map.prototype.clear.call(values);
    persist();
  };
  return values;
}
