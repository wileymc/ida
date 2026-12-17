/**
 * useVaults hook - now powered by TanStack Query
 *
 * This is a backwards-compatible wrapper that provides the same API as before
 * but uses React Query under the hood for caching and state management.
 *
 * Event-based cache invalidation is handled by TauriQuerySync component.
 */
export { useVaultsData as useVaults } from "./queries/useVaultsQuery";

// Also re-export individual query hooks for components that want more control
export {
  useVaultsListQuery,
  useWorkspaceConfigQuery,
  useVaultQuery,
  useVaultSourcesQuery,
  useCreateVaultMutation,
  useDeleteVaultMutation,
  useUpdateVaultMutation,
  useSetActiveVaultsMutation,
} from "./queries/useVaultsQuery";
