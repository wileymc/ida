import { createContext, useContext, useEffect, useMemo, useState, ReactNode } from "react";
import { invoke, listen } from "../lib/platform";
import type { PresenceUser } from "../types";

interface PresenceUpdatePayload {
  vault_id: string;
  view_id: string;
  users: PresenceUser[];
}

interface RealtimeStatusPayload {
  active_vault_ids: string[];
}

interface PresenceContextValue {
  users: PresenceUser[];
  activeVaultId: string | null;
  activeViewId: string | null;
  setActiveViewId: (viewId: string | null) => void;
}

const PresenceContext = createContext<PresenceContextValue>({
  users: [],
  activeVaultId: null,
  activeViewId: null,
  setActiveViewId: () => {},
});

function pickDefaultVault(vaultIds: string[]): string | null {
  if (vaultIds.length === 0) return null;
  return vaultIds[0] ?? null;
}

export function PresenceProvider({ children }: { children: ReactNode }) {
  const [presenceByKey, setPresenceByKey] = useState<Record<string, PresenceUser[]>>({});
  const [activeVaultId, setActiveVaultId] = useState<string | null>(null);
  const [activeViewId, setActiveViewId] = useState<string | null>(null);

  useEffect(() => {
    const loadVaultFromRealtimeStatus = async () => {
      try {
        const status = await invoke<RealtimeStatusPayload>("get_realtime_status");
        const preferred = pickDefaultVault(status.active_vault_ids || []);
        if (preferred) {
          setActiveVaultId((current) => current ?? preferred);
        }
      } catch (error) {
        console.debug("Failed to load realtime active vault ids:", error);
      }
    };

    loadVaultFromRealtimeStatus();

    const unlistenRealtimeStatus = listen("realtime-status-changed", () => {
      loadVaultFromRealtimeStatus();
    });

    return () => {
      unlistenRealtimeStatus.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  useEffect(() => {
    const unlistenPresence = listen<PresenceUpdatePayload>(
      "presence-updated",
      (event) => {
        const { vault_id, view_id, users } = event.payload;
        const key = `${vault_id}::${view_id}`;
        setPresenceByKey((prev) => ({
          ...prev,
          [key]: users,
        }));
        setActiveVaultId((current) => current ?? vault_id);
      }
    );

    return () => {
      unlistenPresence.then((unlisten) => unlisten()).catch(() => {});
    };
  }, []);

  const users = useMemo(() => {
    if (!activeVaultId || !activeViewId) return [];
    const key = `${activeVaultId}::${activeViewId}`;
    return presenceByKey[key] ?? [];
  }, [activeVaultId, activeViewId, presenceByKey]);

  const value = useMemo(
    () => ({
      users,
      activeVaultId,
      activeViewId,
      setActiveViewId,
    }),
    [users, activeVaultId, activeViewId, setActiveViewId]
  );

  return <PresenceContext.Provider value={value}>{children}</PresenceContext.Provider>;
}

export function usePresence() {
  return useContext(PresenceContext);
}
