import { useMemo, useRef } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { invoke, isDesktop } from "../lib/platform";
import { queryKeys } from "../lib/queryClient";
import type { EntityId } from "../types";
import { getErrorMessage, toastError } from "../utils/toastUtils";
import { fetchWorkspaceUsers } from "../utils/workspaceUsers";
import { hasPersonEmail, personHasEmail, readPersonIdentity } from "../utils/personIdentity";
import { resolveDisplayName, useAccountPeopleQuery } from "./queries/usePeopleQuery";
import type { AssigneeUser } from "../../packages/ui/src/TaskAssigneePicker";

export interface TranscriptSpeakerScope {
  sessionId: EntityId;
  vaultId: string;
  viewerEmail: string;
  accountId?: EntityId | null;
  accountName?: string | null;
}

export interface NewSpeakerPerson {
  id: string;
  name: string;
  email: string | null;
}

interface SpeakerAssignment {
  speakerLabel: string;
  userEmail: string;
  userName: string;
  personId?: string;
}

interface SpeakerAssignments {
  canEdit: boolean;
  supportsAccountPeople?: boolean;
  assignments: SpeakerAssignment[];
}

const speakerKey = (label: string) => label.trim().toLowerCase();

export function useTranscriptSpeakers(
  scope: TranscriptSpeakerScope | null,
  allowEdit: boolean,
) {
  const client = useQueryClient();
  const vaultId = scope?.vaultId ?? "";
  const sessionId = String(scope?.sessionId ?? "");
  const profileKey = scope?.viewerEmail.toLowerCase() ?? "";
  const key = ["transcriptSpeakers", profileKey, vaultId, sessionId] as const;
  const refreshKey = [...key, "refresh"] as const;
  const args = { vaultId, sessionId, viewerEmail: profileKey };
  const desktop = isDesktop();
  const pending = useRef(new Set<string>());
  const { data } = useQuery({
    queryKey: key,
    queryFn: () => invoke<SpeakerAssignments>("get_transcript_speakers", args),
    enabled: Boolean(scope),
    networkMode: desktop ? "always" : "online",
    staleTime: 0,
    retry: 3,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
  const { data: cloudCanEdit } = useQuery({
    queryKey: refreshKey,
    queryFn: async () => {
      const canEdit = await invoke<boolean>("refresh_transcript_speakers", args);
      await client.invalidateQueries({ queryKey: key, exact: true });
      return canEdit;
    },
    enabled: desktop && Boolean(scope),
    staleTime: 0,
    retry: false,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
  });
  const canEdit = allowEdit && data?.canEdit === true && cloudCanEdit !== false;
  const supportsPeople = desktop || data?.supportsAccountPeople === true;
  const accountId = scope?.accountId == null ? null : String(scope.accountId);
  const { data: accountPeople } = useAccountPeopleQuery(vaultId, supportsPeople ? accountId : null);
  const { data: workspaceUsers, refetch: refetchUsers } = useQuery({
    queryKey: queryKeys.workspaceUsers.byVault(vaultId, profileKey),
    queryFn: () => fetchWorkspaceUsers(vaultId),
    enabled: canEdit,
    staleTime: 5 * 60 * 1000,
  });

  const contactsById = useMemo(() => new Map(
    accountPeople?.flatMap((person) =>
      [person.person_id, ...readPersonIdentity(person).merged_ids].map((id) => [id, person] as const),
    ),
  ), [accountPeople]);
  const users = useMemo<AssigneeUser[]>(() => [
    ...(workspaceUsers?.filter((user) => user.can_read) ?? []),
    ...(accountPeople ?? []).map((person) => ({
      id: `person:${person.person_id}`,
      email: hasPersonEmail(person) ? person.canonical_email : "",
      name: resolveDisplayName(person),
      sectionLabel: "Account people",
    })),
  ], [workspaceUsers, accountPeople]);
  const usersById = useMemo(
    () => new Map(users.map((user) => [(user.id ?? user.email).toLowerCase(), user])),
    [users],
  );
  const assignments = useMemo(
    () => new Map(data?.assignments.map((assignment) => [assignment.speakerLabel, assignment])),
    [data],
  );

  async function saveSpeaker(label: string, optionId: string | null, newPerson?: NewSpeakerPerson) {
    const speakerLabel = speakerKey(label);
    const pendingKey = JSON.stringify([key, speakerLabel]);
    if (!canEdit || pending.current.has(pendingKey)) {
      throw new Error("This speaker is unavailable for editing.");
    }
    pending.current.add(pendingKey);

    try {
      const personId = optionId?.startsWith("person:") ? optionId.slice("person:".length) : null;
      const userEmail = personId ? null : optionId;
      const updated = await invoke<SpeakerAssignment | null>("set_transcript_speaker", {
        ...args,
        speakerLabel,
        userEmail,
        userName: userEmail ? usersById.get(userEmail.toLowerCase())?.name : null,
        accountId,
        personId,
        newPerson: newPerson ?? null,
      });
      await client.cancelQueries({ queryKey: key, exact: true });
      client.setQueryData<SpeakerAssignments>(key, (previous) => {
        if (!previous) return previous;
        const assignments = previous.assignments.filter((item) => item.speakerLabel !== speakerLabel);
        if (updated) assignments.push(updated);
        return { ...previous, assignments };
      });
      if (desktop) {
        // Start a fresh pass even if an earlier refresh read the queue before this save.
        await client.cancelQueries({ queryKey: refreshKey, exact: true });
        void client.invalidateQueries({ queryKey: refreshKey, exact: true });
      }
      if (newPerson && accountId) {
        void client.invalidateQueries({ queryKey: queryKeys.people.byAccount(vaultId, accountId) });
      }
    } finally {
      pending.current.delete(pendingKey);
    }
  }

  async function assignSpeaker(label: string, optionId: string | null) {
    try {
      await saveSpeaker(label, optionId);
    } catch (error) {
      toastError(`Could not save speaker assignment. ${getErrorMessage(error)}`);
    }
  }

  function getSpeaker(label: string) {
    const assignment = assignments.get(speakerKey(label));
    const contact = assignment?.personId
      ? contactsById.get(assignment.personId) ??
        (assignment.userEmail
          ? accountPeople?.find((person) => personHasEmail(person, assignment.userEmail))
          : undefined)
      : undefined;
    const id = assignment?.personId ? `person:${contact?.person_id ?? assignment.personId}` : assignment?.userEmail;
    return {
      id,
      name: (contact && resolveDisplayName(contact)) ||
        (id && usersById.get(id.toLowerCase())?.name) || assignment?.userName || label,
    };
  }

  return {
    canEdit, supportsPeople, users, usersById, refetchUsers, assignSpeaker, getSpeaker,
    addPerson: (label: string, person: NewSpeakerPerson) => saveSpeaker(label, null, person),
  };
}
