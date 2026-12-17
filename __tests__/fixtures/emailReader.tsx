// Real component harness. Run with: bun __tests__/fixtures/serveEmailReader.ts
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AccountEmailSection } from "../../src/components/AccountEmailSection";
import { WorkspaceEmailFeatureToggle } from "../../src/components/WorkspaceEmailFeatureToggle";
import { useWorkspaceAccountEmail } from "../../src/lib/workspaceFeatures";
import { PersonAvatar } from "../../src/components/PersonAvatar";
import { PersonIdentityModal } from "../../src/components/PersonIdentityModal";
import {
  personAvatarSeed,
  readPersonIdentity,
} from "../../src/utils/personIdentity";
import * as localDb from "../../src/lib/sqlitedb";
import { fixtureRecords, identityFixturePeople } from "./peopleIdentityFixture";
import { EmailPersonNameSuggestion } from "../../src/components/EmailPersonNameSuggestion";
import {
  emailPersonNameUpdate,
  type EmailPersonNameSuggestion as NameSuggestion,
} from "../../src/utils/emailPeople";
import type { OrgUser } from "../../src/types";
import { ACCOUNT_EMAIL_CONTEXT_EVENT } from "../../src/utils/accountEmailThreads";
import { queryKeys } from "../../src/lib/queryClient";
import {
  emailReviewStorageKey,
  localEmailDate,
} from "../../src/utils/accountEmailFollowUp";
import "../../src/App.css";
import "../../src/components/AccountOverview.css";

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: Infinity } },
});
function seedQueries() {
  queryClient.setQueryData(queryKeys.accounts.tasks("qa"), [
    {
      id: 1,
      account_id: "qa",
      title: "Workshop follow-up",
      details: "[Email source](https://mail.google.com/mail/u/0/#all/b1)",
      due_date: localEmailDate(),
      status: "todo",
      completed: false,
      assignees: [],
      created_at: 1,
      updated_at: 1,
    },
  ]);
  queryClient.setQueryData(queryKeys.workspaceConfig.all, {
    active_vaults: [],
  });
  queryClient.setQueryData(queryKeys.user.info(), {
    email: "rep@ida.test",
    name: "Sales Rep",
  });
}
seedQueries();
const fixtureOrgUsers: OrgUser[] = [
  {
    email: "rep@ida.test",
    name: "Sales Rep",
    picture: null,
    can_read: true,
    can_write: true,
    can_admin: false,
  },
  {
    email: "morgan@ida.test",
    name: "Morgan Lee",
    picture: null,
    can_read: true,
    can_write: true,
    can_admin: false,
  },
];
function Harness() {
  const [people, setPeople] = useState(fixtureRecords);
  const [identity, setIdentity] = useState<{
    personId?: string;
    email?: string;
  } | null>(null);
  useEffect(() => {
    void localDb.putMany(
      localDb.STORE_PEOPLE,
      identityFixturePeople.map((p) => ({ ...p, is_internal: 0, deleted: 0 })),
    );
    const refresh = async () => {
      const rows = await localDb.getAll(localDb.STORE_PEOPLE);
      setPeople((current) =>
        current.flatMap((p) => {
          const row = rows.find((r) => r.id === p.person_id && !r.deleted);
          return row
            ? [
                {
                  ...p,
                  canonical_email: row.canonical_email,
                  person_name: row.name,
                  person_title: row.title,
                  person_identity: row.person_identity,
                },
              ]
            : [];
        }),
      );
    };
    window.addEventListener("ida:data-saved", refresh);
    return () => window.removeEventListener("ida:data-saved", refresh);
  }, []);
  const [nameSuggestions, setNameSuggestions] = useState<NameSuggestion[]>([]);
  const [readerWidth, setReaderWidth] = useState(490);
  const [context, setContext] = useState("");
  const [scenario, setScenario] = useState("normal");
  const [key, setKey] = useState(0);
  const [accountOpen, setAccountOpen] = useState(true);
  const emailEnabled = useWorkspaceAccountEmail("qa", "rep@ida.test");
  useEffect(() => {
    const receive = (event: Event) =>
      setContext((event as CustomEvent<{ text: string }>).detail.text);
    window.addEventListener(ACCOUNT_EMAIL_CONTEXT_EVENT, receive);
    return () =>
      window.removeEventListener(ACCOUNT_EMAIL_CONTEXT_EVENT, receive);
  }, []);
  const setMode = async (mode: string) => {
    await fetch("/__fixture/mode?value=" + mode);
    setScenario(mode);
    if (mode === "empty" || mode === "long-thread" || mode === "slow") {
      queryClient.clear();
      seedQueries();
      setKey((value) => value + 1);
    }
  };
  return (
    <main
      style={{
        padding: 28,
        height: "100vh",
        overflow: "auto",
        background: "var(--surface-1)",
        color: "var(--text-primary)",
        fontFamily: "Inter, -apple-system, sans-serif",
      }}
    >
      <div
        style={{ display: "flex", gap: 16, marginBottom: 24, flexWrap: "wrap" }}
      >
        <button
          onClick={() =>
            document.documentElement.setAttribute("data-theme", "ida")
          }
        >
          Dark theme
        </button>
        <button
          onClick={() =>
            document.documentElement.setAttribute("data-theme", "light")
          }
        >
          Light theme
        </button>
        <button onClick={() => setReaderWidth(readerWidth === 330 ? 490 : 330)}>
          Toggle narrow
        </button>
        <button onClick={() => setReaderWidth(readerWidth === 860 ? 490 : 860)}>
          Toggle wide
        </button>
        <button onClick={() => setAccountOpen(!accountOpen)}>
          {accountOpen ? "Leave account" : "Revisit account"}
        </button>
        <button onClick={() => void setMode("list-error")}>Fail refresh</button>
        <button onClick={() => void setMode("thread-error")}>
          Fail thread
        </button>
        <button onClick={() => void setMode("normal")}>Restore API</button>
        <button onClick={() => void setMode("new-reply")}>
          New customer reply
        </button>
        <button
          onClick={() => {
            localStorage.removeItem(
              emailReviewStorageKey("qa", "acme", "rep@ida.test"),
            );
            setKey((value) => value + 1);
          }}
        >
          Reset reviews
        </button>
        <button onClick={() => void setMode("empty")}>Empty state</button>
        <button onClick={() => void setMode("slow")}>Slow load</button>
        <button onClick={() => void setMode("long-thread")}>Long thread</button>
        <span>{scenario}</span>
      </div>
      <div style={{ width: readerWidth, maxWidth: "100%" }}>
        <section
          className="account-panel__section"
          aria-label="Fixture People"
          style={{ marginBottom: 24 }}
        >
          <h3 className="account-panel__section-title">People</h3>
          {people.map((person) => {
            const suggestion = nameSuggestions.find(
              (item) => item.personId === person.person_id,
            );
            return (
              <div key={person.id} className="people-chip">
                <PersonAvatar
                  email={personAvatarSeed(person)}
                  name={person.person_name || ""}
                />
                <div className="people-chip__body">
                  <div className="people-chip__topline">
                    <span className="ui-inline-edit-field people-chip__field people-chip__field--name">
                      {person.person_name}
                    </span>
                    <span className="ui-inline-edit-field people-chip__field people-chip__field--secondary">
                      {person.person_title}
                    </span>
                  </div>
                  <div className="people-chip__email">
                    {person.canonical_email}
                    {readPersonIdentity(person).emails.filter(
                      (item) => !item.retired,
                    ).length > 1 && (
                      <span>
                        {" "}
                        +
                        {readPersonIdentity(person).emails.filter(
                          (item) => !item.retired,
                        ).length - 1}{" "}
                        email
                      </span>
                    )}
                  </div>
                  <button
                    onClick={() => setIdentity({ personId: person.person_id })}
                  >
                    Manage {person.person_name}
                  </button>
                  {suggestion && (
                    <EmailPersonNameSuggestion
                      suggestion={suggestion}
                      onApply={() => {
                        const update = emailPersonNameUpdate(
                          suggestion,
                          person,
                          "qa",
                        );
                        if (update)
                          setPeople((current) =>
                            current.map((record) =>
                              record.person_id === update.id
                                ? { ...record, person_name: update.name }
                                : record,
                            ),
                          );
                      }}
                    />
                  )}
                </div>
              </div>
            );
          })}
        </section>
        <WorkspaceEmailFeatureToggle workspaceId="qa" />
        {accountOpen && emailEnabled && (
          <AccountEmailSection
            key={key}
            vaultId="qa"
            accountIdentifier="acme"
            accountId="qa"
            accountDomain="customer.test"
            accountName="Acme"
            currentUserEmail="rep@ida.test"
            hasDomain
            people={people}
            orgUsers={fixtureOrgUsers}
            avatarStyle="pixel"
            onNameSuggestions={setNameSuggestions}
            onLinkPerson={(email) => setIdentity({ email })}
            onOpenTaskDetail={() =>
              setContext(
                "Existing follow-up selected — opens account Task detail in the application.",
              )
            }
          />
        )}
      </div>
      {identity && (
        <PersonIdentityModal
          vaultId="qa"
          people={people}
          initialPersonId={identity.personId}
          senderEmail={identity.email}
          onClose={() => setIdentity(null)}
        />
      )}
      {context && (
        <section aria-label="Prepared chat context">
          <h2>Prepared context — not sent</h2>
          <pre style={{ whiteSpace: "pre-wrap", maxWidth: 650 }}>{context}</pre>
        </section>
      )}
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <QueryClientProvider client={queryClient}>
    <Harness />
  </QueryClientProvider>,
);
