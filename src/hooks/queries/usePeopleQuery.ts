import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke } from "../../lib/platform";
import type {
  AccountPersonRecord,
  SessionPersonRecord,
} from "../../types";
import { queryKeys } from "../../lib/queryClient";
import { useEntitySubscription } from "../useEntitySubscription";
import { getCachedAccountIdentifiers } from "./useAccountsQuery";
import { hasPersonEmail } from "../../utils/personIdentity";

/** Derive a display name for a person: account override > person.name > email-derived */
export function resolveDisplayName(
  record: AccountPersonRecord,
): string {
  if (record.person_name?.trim()) return record.person_name.trim();
  if (!hasPersonEmail(record)) return "Unnamed person";
  // Infer from email: take part before @
  const emailPart = record.canonical_email.split("@")[0] ?? record.canonical_email;
  return emailPart.replace(/[._-]+/g, " ");
}

/** Get all AccountPersonRecords for an account. */
export function useAccountPeopleQuery(vaultId: string | null | undefined, accountId: string | null | undefined) {
  const queryClient = useQueryClient();
  const key = queryKeys.people.byAccount(vaultId ?? "", accountId ?? "");
  useEntitySubscription(["people"], key);

  return useQuery({
    queryKey: key,
    queryFn: async (): Promise<AccountPersonRecord[]> => {
      if (!vaultId || !accountId) return [];
      return invoke<AccountPersonRecord[]>("get_account_people", { vaultId, accountId });
    },
    enabled: !!vaultId && !!accountId,
    initialData: () => {
      if (!vaultId || !accountId) return undefined;
      let firstCached: AccountPersonRecord[] | undefined;
      for (const identifier of getCachedAccountIdentifiers(
        queryClient,
        accountId,
      )) {
        const cached = queryClient.getQueryData<AccountPersonRecord[]>(
          queryKeys.people.byAccount(vaultId, identifier),
        );
        if (!cached) continue;
        if (cached.length > 0) return cached;
        firstCached = firstCached ?? cached;
      }
      return firstCached;
    },
    staleTime: 2 * 60 * 1000,
    gcTime: 10 * 60 * 1000,
  });
}

/** Get all SessionPersonRecords for a session. */
export function useSessionPeopleQuery(vaultId: string | null | undefined, sessionId: string | null | undefined) {
  const key = queryKeys.people.bySession(vaultId ?? "", sessionId ?? "");
  useEntitySubscription(["people"], key);

  return useQuery({
    queryKey: key,
    queryFn: async (): Promise<SessionPersonRecord[]> => {
      if (!vaultId || !sessionId) return [];
      return invoke<SessionPersonRecord[]>("get_session_people", { vaultId, sessionId });
    },
    enabled: !!vaultId && !!sessionId,
    staleTime: 2 * 60 * 1000,
  });
}

/** Upsert a person (name/title edit) and propagate via sync. */
export function useUpsertPersonMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: {
      id?: string;
      vaultId: string;
      canonicalEmail: string;
      name?: string | null;
      title?: string | null;
      isInternal?: boolean;
      internalUserEmail?: string | null;
    }) => {
      return invoke<string>("upsert_person", {
        id: vars.id ?? null,
        vaultId: vars.vaultId,
        canonicalEmail: vars.canonicalEmail,
        name: vars.name ?? null,
        title: vars.title ?? null,
        isInternal: vars.isInternal ?? false,
        internalUserEmail: vars.internalUserEmail ?? null,
      });
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({ queryKey: queryKeys.people.all });
      queryClient.invalidateQueries({ queryKey: queryKeys.people.byAccount(vars.vaultId, "") });
    },
  });
}

/** Upsert an AccountPerson link (account-context name/role override). */
export function useUpsertAccountPersonMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: {
      id?: string;
      vaultId: string;
      accountId: string;
      personId: string;
      overrideRole?: string | null;
    }) => {
      return invoke<string>("upsert_account_person", {
        id: vars.id ?? null,
        vaultId: vars.vaultId,
        accountId: vars.accountId,
        personId: vars.personId,
        overrideRole: vars.overrideRole ?? null,
      });
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.people.byAccount(vars.vaultId, vars.accountId),
      });
    },
  });
}

/** Delete an AccountPerson link (remove person from account). */
export function useDeleteAccountPersonMutation() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (vars: { id: string; vaultId: string; accountId: string }) => {
      return invoke<void>("delete_account_person_link", { id: vars.id, vaultId: vars.vaultId });
    },
    onSuccess: (_data, vars) => {
      queryClient.invalidateQueries({
        queryKey: queryKeys.people.byAccount(vars.vaultId, vars.accountId),
      });
    },
  });
}
