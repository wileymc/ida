import { useState, useCallback, useEffect } from "react";
import { invoke, listen } from "../lib/platform";
import { queryClient, queryKeys } from "../lib/queryClient";
import type {
  PinnedResource,
  NullableEntityId,
  PersistedPinnedResource,
  PinnedResourceWithSession,
} from "../types";

export interface PinnedResourcesDeps {
  addLog: (type: "info" | "error" | "transcription", message: string) => void;
  currentSessionId: NullableEntityId;
  navSection: string;
  viewingAccountId: number | string | null;
}

export function usePinnedResources(
  depsRef: React.RefObject<PinnedResourcesDeps>,
) {
  const [pinnedResources, setPinnedResources] = useState<PinnedResource[]>([]);

  const mapPersistedToPinned = useCallback(
    (resource: PersistedPinnedResource | PinnedResourceWithSession): PinnedResource => ({
      id: resource.id,
      type: resource.resource_type as PinnedResource["type"],
      title: resource.title,
      content: resource.content,
      url: resource.url,
      timestamp: new Date(resource.timestamp * 1000).toISOString(),
    }),
    [],
  );

  // Listen for pin rename events from other components (e.g., AccountOverview)
  useEffect(() => {
    const handlePinRenamed = (event: Event) => {
      const customEvent = event as CustomEvent<{ id: string; title: string }>;
      const { id, title } = customEvent.detail;
      setPinnedResources((prev) =>
        prev.map((r) => (r.id === id ? { ...r, title } : r)),
      );
    };

    window.addEventListener("pin-renamed", handlePinRenamed);
    return () => window.removeEventListener("pin-renamed", handlePinRenamed);
  }, []);

  useEffect(() => {
    let disposed = false;
    const cleanupFns: Array<() => void> = [];

    const reloadActivePins = async () => {
      const deps = depsRef.current;
      if (!deps) return;

      try {
        if (deps.navSection === "accounts" && deps.viewingAccountId !== null) {
          const accountPins = await invoke<PinnedResourceWithSession[]>(
            "get_account_pinned_resources",
            { accountId: deps.viewingAccountId },
          );
          if (disposed) return;
          setPinnedResources(accountPins.map(mapPersistedToPinned));
          return;
        }

        if (deps.currentSessionId !== null) {
          const sessionPins = await invoke<PersistedPinnedResource[]>(
            "get_session_pinned_resources",
            { sessionId: deps.currentSessionId },
          );
          if (disposed) return;
          setPinnedResources(sessionPins.map(mapPersistedToPinned));
        }
      } catch (error) {
        console.error("Failed to reload pinned resources from sync event:", error);
      }
    };

    const registerListener = async <T,>(
      event: string,
      handler: (event: { payload: T }) => void,
    ) => {
      const unlisten = await listen<T>(event, handler as any);
      if (disposed) {
        unlisten();
        return;
      }
      cleanupFns.push(unlisten);
    };

    void (async () => {
      await registerListener<{ domains?: string[] }>("sync-data-changed", (event) => {
        const domains = event.payload?.domains ?? [];
        if (domains.includes("pinned_resources")) {
          void reloadActivePins();
        }
      });

      // Compatibility event for direct pin mutation emits.
      await registerListener("pinned-resources-updated", () => {
        void reloadActivePins();
      });
    })();

    return () => {
      disposed = true;
      cleanupFns.forEach((fn) => fn());
    };
  }, [depsRef, mapPersistedToPinned]);

  const pinResource = useCallback(
    async (resource: Omit<PinnedResource, "id">) => {
      const deps = depsRef.current!;
      const isDuplicate = pinnedResources.some((r) => {
        if (resource.conversationId && r.conversationId && resource.url && r.url) {
          return (
            r.conversationId === resource.conversationId &&
            r.type === resource.type &&
            r.url === resource.url
          );
        }
        if (resource.url && r.url) {
          return r.url === resource.url;
        }
        if (!resource.url && !r.url) {
          return r.type === resource.type && r.content === resource.content;
        }
        return false;
      });
      if (isDuplicate) {
        deps.addLog("info", `Resource already pinned: ${resource.title}`);
        return;
      }
      const newResource: PinnedResource = {
        ...resource,
        id: `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
      };
      setPinnedResources((prev) => [...prev, newResource]);
      deps.addLog("info", `Pinned: ${resource.title}`);

      const isAccountDetailView =
        deps.navSection === "accounts" && deps.viewingAccountId !== null;

      if (isAccountDetailView && deps.viewingAccountId !== null) {
        try {
          await invoke("save_account_pinned_resource", {
            id: newResource.id,
            accountId: deps.viewingAccountId,
            resourceType: newResource.type,
            title: newResource.title,
            content: newResource.content,
            url: newResource.url || null,
          });
          await queryClient.invalidateQueries({
            queryKey: queryKeys.accounts.pinnedResources(deps.viewingAccountId),
            refetchType: "active",
          });
        } catch (error) {
          console.error("Failed to persist account pinned resource:", error);
        }
        return;
      }

      if (deps.currentSessionId) {
        try {
          await invoke("save_pinned_resource", {
            id: newResource.id,
            sessionId: deps.currentSessionId,
            resourceType: newResource.type,
            title: newResource.title,
            content: newResource.content,
            url: newResource.url || null,
          });
        } catch (error) {
          console.error("Failed to persist pinned resource:", error);
        }
      }
    },
    [depsRef, pinnedResources],
  );

  const unpinResource = useCallback(
    async (id: string) => {
      const deps = depsRef.current!;
      setPinnedResources((prev) => prev.filter((r) => r.id !== id));
      deps.addLog("info", "Resource unpinned");
      try {
        await invoke("delete_pinned_resource", { id });
      } catch (error) {
        console.error("Failed to delete pinned resource:", error);
      }
    },
    [depsRef],
  );

  const renamePinnedResource = useCallback(
    async (id: string, newTitle: string) => {
      const deps = depsRef.current!;
      try {
        await invoke("update_pinned_resource_title", { id, title: newTitle });
        setPinnedResources((prev) =>
          prev.map((r) => (r.id === id ? { ...r, title: newTitle } : r)),
        );
        window.dispatchEvent(
          new CustomEvent("pin-renamed", { detail: { id, title: newTitle } }),
        );
        deps.addLog("info", `Renamed pin to: ${newTitle}`);
      } catch (error) {
        console.error("Failed to rename pinned resource:", error);
      }
    },
    [depsRef],
  );

  const isPinned = useCallback(
    (
      conversationId: number,
      type: "recommendation" | "source",
      sourceUrl?: string,
    ) => {
      return pinnedResources.some(
        (r) =>
          r.conversationId === conversationId &&
          r.type === type &&
          (!sourceUrl || r.url === sourceUrl),
      );
    },
    [pinnedResources],
  );

  return {
    pinnedResources,
    setPinnedResources,
    pinResource,
    unpinResource,
    renamePinnedResource,
    isPinned,
  };
}
