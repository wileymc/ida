import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { invoke } from "../../lib/platform";
import { purgeVaultScopedQueries, queryKeys } from "../../lib/queryClient";
import type { Vault, VaultUpdate, WorkspaceConfig, ActiveVault, DocumentationSource } from "../../types";

// ============================================================================
// Queries
// ============================================================================

/**
 * Fetch all vaults
 */
export function useVaultsListQuery() {
  return useQuery({
    queryKey: queryKeys.vaults.list(),
    queryFn: () => invoke<Vault[]>("list_vaults"),
  });
}

/**
 * Fetch workspace config (active vaults, settings)
 */
export function useWorkspaceConfigQuery() {
  return useQuery({
    queryKey: queryKeys.workspaceConfig.all,
    queryFn: () => invoke<WorkspaceConfig>("get_workspace_config"),
  });
}

/**
 * Fetch a specific vault by ID
 */
export function useVaultQuery(vaultId: string | null) {
  return useQuery({
    queryKey: queryKeys.vaults.detail(vaultId || ""),
    queryFn: () => invoke<Vault>("get_vault", { vaultId }),
    enabled: !!vaultId,
  });
}

/**
 * Fetch sources for a specific vault
 */
export function useVaultSourcesQuery(vaultId: string | null) {
  return useQuery({
    queryKey: queryKeys.vaults.sources(vaultId || ""),
    queryFn: () => invoke<DocumentationSource[]>("get_vault_sources", { vaultId }),
    enabled: !!vaultId,
    staleTime: 15 * 1000,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
}

// ============================================================================
// Mutations
// ============================================================================

/**
 * Create a new vault
 */
export function useCreateVaultMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ name, description }: { name: string; description?: string }) =>
      invoke<Vault>("create_vault", { name, description }),
    onSuccess: () => {
      // Invalidate vaults list to refetch
      queryClient.invalidateQueries({ queryKey: queryKeys.vaults.list() });
    },
  });
}

/**
 * Delete a vault
 */
export function useDeleteVaultMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (vaultId: string) => invoke("delete_vault", { vaultId }),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: queryKeys.vaults.all });
    },
  });
}

/**
 * Update a vault
 */
export function useUpdateVaultMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: ({ vaultId, updates }: { vaultId: string; updates: VaultUpdate }) =>
      invoke<Vault>("update_vault", { vaultId, updates }),
    onSuccess: (_, { vaultId }) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.vaults.list() });
      queryClient.invalidateQueries({ queryKey: queryKeys.vaults.detail(vaultId) });
    },
  });
}

/**
 * Set active vaults configuration
 */
export function useSetActiveVaultsMutation() {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: (activeVaults: ActiveVault[]) =>
      invoke("set_active_vaults", { activeVaults }),
    onMutate: async (activeVaults) => {
      const previousWorkspaceConfig = queryClient.getQueryData<WorkspaceConfig>(queryKeys.workspaceConfig.all);
      const previousActiveVaultId = previousWorkspaceConfig?.active_vaults?.[0]?.vault_id ?? null;
      const targetVaultIds = activeVaults.map((vault) => vault.vault_id);

      await purgeVaultScopedQueries(queryClient, [previousActiveVaultId, ...targetVaultIds]);
    },
    onSuccess: async (_, activeVaults) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceConfig.all });
      await purgeVaultScopedQueries(
        queryClient,
        activeVaults.map((vault) => vault.vault_id)
      );
    },
  });
}

// ============================================================================
// Combined Hook (backwards compatible with existing useVaults)
// ============================================================================

/**
 * Combined hook that provides both vaults data and workspace config
 * with helper methods for vault operations
 */
export function useVaultsData() {
  const queryClient = useQueryClient();
  const vaultsQuery = useVaultsListQuery();
  const workspaceConfigQuery = useWorkspaceConfigQuery();

  const createVaultMutation = useCreateVaultMutation();
  const deleteVaultMutation = useDeleteVaultMutation();
  const updateVaultMutation = useUpdateVaultMutation();
  const setActiveVaultsMutation = useSetActiveVaultsMutation();

  const vaults = vaultsQuery.data ?? [];
  const workspaceConfig = workspaceConfigQuery.data ?? null;

  // Helper: Check if vault is active for chat
  const isVaultActiveForChat = (vaultId: string): boolean => {
    if (!workspaceConfig) return false;
    const config = workspaceConfig.active_vaults.find(v => v.vault_id === vaultId);
    return config?.enabled_for_chat ?? false;
  };

  // Helper: Check if vault is active for recommendations
  const isVaultActiveForRecommendations = (vaultId: string): boolean => {
    if (!workspaceConfig) return false;
    const config = workspaceConfig.active_vaults.find(v => v.vault_id === vaultId);
    return config?.enabled_for_recommendations ?? false;
  };

  // Helper: Get active vault config
  const getActiveVaultConfig = (vaultId: string): ActiveVault | undefined => {
    if (!workspaceConfig) return undefined;
    return workspaceConfig.active_vaults.find(v => v.vault_id === vaultId);
  };

  // Toggle vault for chat
  const toggleVaultForChat = async (vaultId: string, enabled: boolean): Promise<void> => {
    if (!workspaceConfig) return;

    const existingConfig = workspaceConfig.active_vaults.find(v => v.vault_id === vaultId);
    let newActiveVaults: ActiveVault[];

    if (existingConfig) {
      newActiveVaults = workspaceConfig.active_vaults.map(v =>
        v.vault_id === vaultId ? { ...v, enabled_for_chat: enabled } : v
      );
    } else if (enabled) {
      newActiveVaults = [
        ...workspaceConfig.active_vaults,
        {
          vault_id: vaultId,
          enabled_for_chat: true,
          enabled_for_recommendations: true,
          priority: workspaceConfig.active_vaults.length + 1,
        },
      ];
    } else {
      return;
    }

    await setActiveVaultsMutation.mutateAsync(newActiveVaults);
  };

  // Toggle vault for recommendations
  const toggleVaultForRecommendations = async (vaultId: string, enabled: boolean): Promise<void> => {
    if (!workspaceConfig) return;

    const existingConfig = workspaceConfig.active_vaults.find(v => v.vault_id === vaultId);
    let newActiveVaults: ActiveVault[];

    if (existingConfig) {
      newActiveVaults = workspaceConfig.active_vaults.map(v =>
        v.vault_id === vaultId ? { ...v, enabled_for_recommendations: enabled } : v
      );
    } else if (enabled) {
      newActiveVaults = [
        ...workspaceConfig.active_vaults,
        {
          vault_id: vaultId,
          enabled_for_chat: true,
          enabled_for_recommendations: true,
          priority: workspaceConfig.active_vaults.length + 1,
        },
      ];
    } else {
      return;
    }

    await setActiveVaultsMutation.mutateAsync(newActiveVaults);
  };

  // Manual refetch
  const loadVaults = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: queryKeys.vaults.list() }),
      queryClient.invalidateQueries({ queryKey: queryKeys.workspaceConfig.all }),
    ]);
  };

  return {
    // Data
    vaults,
    workspaceConfig,
    isLoading: vaultsQuery.isLoading || workspaceConfigQuery.isLoading,
    error: vaultsQuery.error?.message || workspaceConfigQuery.error?.message || null,

    // Actions
    loadVaults,
    createVault: (name: string, description?: string) =>
      createVaultMutation.mutateAsync({ name, description }),
    deleteVault: (vaultId: string) =>
      deleteVaultMutation.mutateAsync(vaultId),
    updateVault: (vaultId: string, updates: VaultUpdate) =>
      updateVaultMutation.mutateAsync({ vaultId, updates }),
    getVault: (vaultId: string) => invoke<Vault>("get_vault", { vaultId }),
    setActiveVaults: (activeVaults: ActiveVault[]) =>
      setActiveVaultsMutation.mutateAsync(activeVaults),
    getVaultSources: (vaultId: string) =>
      invoke<DocumentationSource[]>("get_vault_sources", { vaultId }),
    toggleVaultForChat,
    toggleVaultForRecommendations,

    // Helpers
    isVaultActiveForChat,
    isVaultActiveForRecommendations,
    getActiveVaultConfig,
  };
}
