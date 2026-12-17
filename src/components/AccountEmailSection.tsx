import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  LuMail,
  LuRefreshCw,
  LuArrowUpRight,
  LuChevronRight,
  LuEllipsis,
  LuX,
  LuCalendarPlus,
  LuCalendarClock,
  LuCheck,
  LuCircleAlert,
  LuClock3,
  LuHistory,
  LuLink,
  LuMailOpen,
  LuReply,
  LuSearchCheck,
  LuPaperclip,
  LuSparkles,
} from "react-icons/lu";
import { toast } from "sonner";
import { EmailMarkdown } from "./EmailMarkdown";
import { invoke, openUrl } from "../lib/platform";
import { queryKeys } from "../lib/queryClient";
import {
  useAccountTasksQuery,
  useCreateAccountTaskMutation,
} from "../hooks/queries/useAccountsQuery";
import { TaskModal } from "./tasks/TaskModal";
import { PersonAvatar } from "./PersonAvatar";
import { ActionIconButton } from "./ActionIconButton";
import { HeaderActionButton } from "./HeaderActionButton";
import { ReadMoreButton } from "./ReadMoreButton";
import { HeaderActionRow } from "./HeaderActionRow";
import { AnimatedSplashLogo } from "./AnimatedSplashLogo";
import type { AvatarStyle } from "./UserAvatar";
import {
  getEmailPersonNameSuggestions,
  resolveEmailSender,
  type EmailPersonNameSuggestion,
} from "../utils/emailPeople";
import { toastError } from "../utils/toastUtils";
import {
  ACCOUNT_EMAIL_CONTEXT_EVENT,
  ACCOUNT_EMAIL_CACHE_POLICY,
  emailActivityLabel,
  emailBodyParagraphs,
  formatEmailThreadContext,
  gmailWebUrl,
  groupAccountEmailsIntoThreads,
} from "../utils/accountEmailThreads";
import {
  emailFollowUpDraft,
  emailMessageText,
  emailReviewStorageKey,
  emailScanText,
  localEmailDate,
  summarizeEmailFollowUp,
  type EmailFollowUp,
  type EmailReviewState,
} from "../utils/accountEmailFollowUp";
import type {
  AccountEmailPage,
  AccountEmailInlineImage,
  AccountEmailInlineImageData,
  AccountEmailPreview,
  AccountTask,
  AccountPersonRecord,
  OrgUser,
  EntityId,
} from "../types";
import { AccountSectionTrigger, useAccountSectionDisclosure } from "./AccountSectionDisclosure";
import "./AccountEmailSection.css";
import {
  EMAIL_HISTORY_BATCH,
  RECENT_EMAIL_MESSAGES,
  emailReadingWindow,
} from "../utils/emailReader";

interface AccountEmailSectionProps {
  vaultId: string;
  accountIdentifier: string;
  accountId: EntityId;
  accountName: string;
  onEditAccount?: () => void;
  accountDomain?: string | null;
  currentUserEmail: string;
  hasDomain: boolean;
  people?: AccountPersonRecord[];
  orgUsers?: OrgUser[];
  avatarStyle?: AvatarStyle;
  onNameSuggestions?: (suggestions: EmailPersonNameSuggestion[]) => void;
  onLinkPerson?: (email: string) => void;
  onOpenTaskDetail?: (taskId: number, accountId: EntityId) => void;
}

function openEmailLink(url: string) {
  void openUrl(url).catch((error) => toastError(String(error)));
}

function needsReconnect(error: unknown): boolean {
  return /gmail.*scope|scope.*gmail|gmail read access is not connected|gmail.readonly|not authenticated|sign in again/i.test(
    String(error),
  );
}

export function AccountEmailLoadingSection() {
  const disclosure = useAccountSectionDisclosure("Email");
  return (
    <section
      {...disclosure.sectionProps}
      className="account-panel__section account-panel__section--emails"
      aria-label="Account email"
      aria-busy="true"
    >
      <div className="account-panel__section-header">
        <h3 className="account-panel__section-title">
          <AccountSectionTrigger disclosure={disclosure}>
            <LuMail /> Email
          </AccountSectionTrigger>
        </h3>
      </div>
      <div {...disclosure.bodyProps}>
        <div className="account-section-content">
          <div className="email-inbox__list-view email-inbox__list-view--loading">
            <EmailConversationLoader />
          </div>
          <ReadMoreButton visible={false} />
        </div>
      </div>
    </section>
  );
}

function EmailConversationLoader() {
  return (
    <div
      className="email-inbox__loading-row"
      role="status"
      aria-label="Loading email conversations"
    >
      <AnimatedSplashLogo
        size={18}
        durationMs={1500}
        color="var(--text-tertiary)"
      />
    </div>
  );
}

function fullDate(timestamp: number): string {
  return new Date(timestamp * 1000).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });
}

function EmailFollowUpStatus({ item }: { item: EmailFollowUp }) {
  const today = localEmailDate();
  let label: string;
  let title: string;
  let Icon = LuCheck;
  if (item.state === "review") {
    if (item.teamReplied) {
      label = "Review sent reply";
      title = "Confirm the sent reply addresses the customer’s requests.";
      Icon = LuSearchCheck;
    } else if (item.asks.length) {
      label = "Reply needed";
      title = "The customer has requests that still need a reply.";
      Icon = LuReply;
    } else {
      label = "Review new reply";
      title = "Review the customer’s latest reply.";
      Icon = LuMailOpen;
    }
  } else if (item.dueDate) {
    if (item.dueDate < today) {
      label = "Follow-up overdue";
      title = "The scheduled follow-up date has passed.";
      Icon = LuCircleAlert;
    } else {
      label =
        item.dueDate === today
          ? "Follow up today"
          : "Follow up " +
            new Date(item.dueDate + "T12:00:00").toLocaleDateString(undefined, {
              month: "short",
              day: "numeric",
            });
      title = "A follow-up is scheduled for this conversation.";
      Icon = LuCalendarClock;
    }
  } else if (item.state === "scheduled") {
    label = "Follow-up unscheduled";
    title = "This conversation has a follow-up task without a date.";
    Icon = LuCalendarClock;
  } else if (item.state === "waiting") {
    label = "Waiting on customer";
    title = "Your team replied and is waiting for the customer.";
    Icon = LuClock3;
  } else {
    label = "Reviewed";
    title = "No review or reply is currently needed.";
  }
  return (
    <span className="email-inbox__status" title={title}>
      <Icon size={11} aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

function accountContactEmails(people: AccountPersonRecord[] = []): string[] {
  return [...new Set(people
    .filter((person) => !person.is_internal)
    .map((person) => person.canonical_email.trim().toLowerCase())
    .filter((email) => email.includes("@")))].sort();
}

export function AccountEmailSection(props: AccountEmailSectionProps) {
  const disclosure = useAccountSectionDisclosure("Email");
  const queryClient = useQueryClient();
  const {
    vaultId,
    accountIdentifier,
    currentUserEmail,
    accountId,
    accountName,
    hasDomain,
  } = props;
  const contactEmails = useMemo(() => accountContactEmails(props.people), [props.people]);
  const contactEmailKey = contactEmails.join(",");
  const hasEmailMatchers = hasDomain || contactEmails.length > 0;
  const [visibleConversationCount, setVisibleConversationCount] = useState(1);
  const backgroundSync = useQuery({
    queryKey: ["account-email-sync", vaultId, accountIdentifier, currentUserEmail, props.accountDomain, contactEmailKey],
    queryFn: () => invoke<{
      status: string;
      backfill_complete: boolean;
    }>("get_account_email_sync_status", { vaultId, accountIdentifier }),
    enabled: Boolean(vaultId && currentUserEmail && hasEmailMatchers),
    refetchInterval: 20_000,
    retry: false,
  });
  const query = useInfiniteQuery({
    queryKey: [
      ...queryKeys.accounts.emails(
        vaultId,
        accountIdentifier,
        currentUserEmail.trim().toLowerCase(),
      ),
      "verified-account-threads",
      props.accountDomain?.trim().toLowerCase() || "",
      contactEmailKey,
    ],
    queryFn: async ({ pageParam }) => {
      const page = await invoke<AccountEmailPage>("get_account_email_page", {
        vaultId,
        accountIdentifier,
        pageToken: pageParam,
      });
      void queryClient.invalidateQueries({ queryKey: queryKeys.accounts.pinnedResources(accountId) });
      return page;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (page) => page.next_page_token || undefined,
    enabled: Boolean(vaultId && currentUserEmail),
    ...ACCOUNT_EMAIL_CACHE_POLICY,
    refetchInterval: 60_000,
    retry: false,
  });
  const taskQuery = useAccountTasksQuery(accountId);
  const tasks = taskQuery.data || [];
  const createTask = useCreateAccountTaskMutation();
  const [draft, setDraft] = useState<EmailFollowUp | null>(null);
  const emails = useMemo(
    () => query.data?.pages.flatMap((page) => page.messages) || [],
    [query.data],
  );
  const conversationCount = useMemo(
    () => groupAccountEmailsIntoThreads(emails).length,
    [emails],
  );
  const showMoreConversations = async () => {
    if (visibleConversationCount < conversationCount) {
      setVisibleConversationCount((count) => count + 1);
    } else if (query.hasNextPage) {
      try {
        await query.fetchNextPage({ throwOnError: true });
        setVisibleConversationCount((count) => count + 1);
      } catch {
        toastError("Couldn’t load older conversations. Please retry.");
      }
    }
  };
  const isEmptyLoading =
    emails.length === 0 && (query.isPending || query.isFetching);
  const nameSuggestions = useMemo(
    () => getEmailPersonNameSuggestions(emails, props.people || [], vaultId),
    [emails, props.people, vaultId],
  );
  useEffect(() => {
    props.onNameSuggestions?.(nameSuggestions);
  }, [nameSuggestions, props.onNameSuggestions]);
  const failedCount =
    query.data?.pages.reduce(
      (count, page) => count + page.failed_thread_ids.length,
      0,
    ) || 0;
  const syncError = query.data?.pages.find((page) => page.sync_error)?.sync_error;
  const backgroundReconnect = ["not_connected", "reconnect_required", "disconnected"].includes(backgroundSync.data?.status || "");
  const reconnect =
    backgroundReconnect ||
    needsReconnect(query.error) ||
    Boolean(
      syncError &&
        ["missing_auth", "forbidden", "invalid_token", "not_authenticated"].includes(syncError),
    );
  const isImportingHistory = Boolean(
    hasEmailMatchers &&
    backgroundSync.data &&
    !backgroundSync.data.backfill_complete &&
    backgroundSync.data.status !== "retrying" &&
    !reconnect &&
    !query.error &&
    !syncError &&
    !failedCount,
  );
  const showEmptyLoader = isEmptyLoading || (emails.length === 0 && isImportingHistory);
  const connectGmail = () => {
    void invoke<string>("authenticate")
      .then(() => toast.info("Finish connecting Gmail, then refresh email"))
      .catch((error) => toastError(String(error)));
  };
  const taskDraft = draft ? emailFollowUpDraft(draft) : null;
  return (
    <section
      {...disclosure.sectionProps}
      className="account-panel__section account-panel__section--emails"
      aria-label="Account email"
    >
      <div className="account-panel__section-header">
        <h3 className="account-panel__section-title">
          <AccountSectionTrigger disclosure={disclosure}>
            <LuMail /> Email
          </AccountSectionTrigger>
        </h3>
        <HeaderActionRow>
          <ActionIconButton
            label="Refresh email"
            appearance="ghost"
            tooltipPosition="bottom"
            disabled={query.isFetching}
            onClick={() => {
              void query.refetch();
              if (hasEmailMatchers && currentUserEmail) void backgroundSync.refetch();
            }}
          >
            <LuRefreshCw size={13} />
          </ActionIconButton>
        </HeaderActionRow>
      </div>
      <div {...disclosure.bodyProps}>
        <div className="account-section-content">
          {!hasEmailMatchers && !emails.length && query.isSuccess && !syncError && !backgroundReconnect ? (
            <div className="email-inbox__list-view">
              <div className="email-inbox__empty-row email-inbox__empty-row--setup">
                <p>Add a domain or a person with an email address to find account emails.</p>
                {props.onEditAccount && (
                  <HeaderActionButton
                    label="Edit account"
                    iconOnly={false}
                    appearance="ghost"
                    onClick={props.onEditAccount}
                  />
                )}
              </div>
            </div>
          ) : !currentUserEmail ? (
            <p className="email-inbox__notice">
              Sign in to see your account email.
            </p>
          ) : showEmptyLoader ? (
            <div className="email-inbox__list-view email-inbox__list-view--loading">
              <EmailConversationLoader />
            </div>
          ) : (
            <>
              {taskQuery.isError && (
                <div className="email-inbox__notice" role="status">
                  <span>Follow-up dates couldn’t refresh.</span>
                  <HeaderActionButton
                    label="Retry tasks"
                    icon={<LuRefreshCw />}
                    iconOnly={false}
                    appearance="ghost"
                    size="compact"
                    onClick={() => void taskQuery.refetch()}
                  />
                </div>
              )}
              {(query.error || syncError || backgroundReconnect || failedCount > 0) && (
                <div
                  className={
                    emails.length
                      ? "email-inbox__notice"
                      : "account-panel__empty-inline account-panel__empty-inline--compact account-panel__empty-inline--short email-inbox__error"
                  }
                  role="status"
                >
                  <p className="email-inbox__error-message">
                    <LuCircleAlert size={14} aria-hidden="true" />
                    <span>
                      {reconnect
                        ? "Connect Gmail to see new email."
                        : emails.length
                          ? "Some email couldn’t refresh. Showing saved conversations."
                          : "Conversations couldn’t load."}
                    </span>
                  </p>
                  {reconnect && (
                    <HeaderActionButton
                      label="Connect Gmail"
                      icon={<LuRefreshCw />}
                      iconOnly={false}
                      appearance="ghost"
                      size="compact"
                      onClick={connectGmail}
                    />
                  )}
                </div>
              )}
              {!emails.length &&
                !query.error &&
                !syncError &&
                !failedCount &&
                query.hasNextPage && (
                  <div className="account-panel__empty-inline account-panel__empty-inline--compact account-panel__empty-inline--short">
                    <p>No recent conversations.</p>
                  </div>
                )}
              {(emails.length > 0 ||
                (!query.error &&
                  !syncError &&
                  !failedCount &&
                  !query.hasNextPage)) && (
                <AccountEmailInbox
                  {...props}
                  emails={emails}
                  visibleConversationCount={visibleConversationCount}
                  tasks={tasks}
                  onFollowUp={(item) => {
                    if (item.task && props.onOpenTaskDetail)
                      props.onOpenTaskDetail(item.task.id, accountId);
                    else setDraft(item);
                  }}
                />
              )}
            </>
          )}
          <div className="email-inbox__list-actions">
            <ReadMoreButton
              visible={!showEmptyLoader && Boolean(conversationCount > visibleConversationCount || query.hasNextPage)}
              disabled={query.isFetching}
              aria-busy={query.isFetchingNextPage}
              onClick={() => void showMoreConversations()}
            />
            {visibleConversationCount > 1 && conversationCount > 1 && (
              <ReadMoreButton
                disabled={query.isFetchingNextPage}
                onClick={() => setVisibleConversationCount(1)}
              >
                Show less
              </ReadMoreButton>
            )}
          </div>
          <TaskModal
            open={draft !== null}
            title="Set follow-up"
            confirmLabel="Save follow-up"
            accounts={[
              { id: accountId, name: accountName, domain: props.accountDomain },
            ]}
            allowAccountSelection={false}
            initialValue={{
              accountId,
              title: taskDraft?.title || "",
              details: taskDraft?.details || "",
              dueDate: localEmailDate(),
              status: "todo",
              assignees: currentUserEmail ? [currentUserEmail] : [],
            }}
            onCancel={() => setDraft(null)}
            onConfirm={async (value) => {
              try {
                await createTask.mutateAsync({
                  accountId,
                  title: value.title,
                  details: value.details || null,
                  dueDate: value.dueDate || null,
                  status: value.status,
                  assignees: value.assignees,
                });
                setDraft(null);
                toast.success("Follow-up added to account tasks");
              } catch (error) {
                toastError(String(error));
              }
            }}
          />
        </div>
      </div>
    </section>
  );
}

interface InboxProps extends AccountEmailSectionProps {
  visibleConversationCount?: number;
  emails: AccountEmailPreview[];
  tasks: AccountTask[];
  onFollowUp: (item: EmailFollowUp) => void;
}

function readReviews(key: string): EmailReviewState {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(key) || "{}");
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(
      Object.entries(saved).filter(([, value]) => typeof value === "string"),
    ) as EmailReviewState;
  } catch {
    return {};
  }
}

export function AccountEmailInbox({
  visibleConversationCount = 1,
  emails,
  tasks,
  onFollowUp,
  ...props
}: InboxProps) {
  const contactEmails = useMemo(() => accountContactEmails(props.people), [props.people]);
  const storageKey = emailReviewStorageKey(
    props.vaultId,
    props.accountIdentifier,
    props.currentUserEmail,
  );
  const [reviews, setReviews] = useState<EmailReviewState>(() =>
    readReviews(storageKey),
  );
  const [selection, setSelection] = useState<{
    scope: string;
    id: string;
  } | null>(null);
  useEffect(() => {
    setReviews(readReviews(storageKey));
    setSelection(null);
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey) setReviews(readReviews(storageKey));
    };
    window.addEventListener("storage", sync);
    return () => window.removeEventListener("storage", sync);
  }, [storageKey]);
  // Older servers and cached pages may still supply Gmail's numeric account slot.
  const threads = useMemo(() => {
    const messages = emails.map((email) =>
      !email.gmail_url || email.gmail_url.startsWith("https://mail.google.com/mail/u/0/")
        ? { ...email, gmail_url: gmailWebUrl(props.currentUserEmail, email.id) }
        : email,
    );
    return groupAccountEmailsIntoThreads(messages);
  }, [emails, props.currentUserEmail]);
  const items = useMemo(
    () =>
      threads
        .map((thread) =>
          summarizeEmailFollowUp(thread, props.accountDomain, reviews, tasks, undefined, contactEmails),
        )
        .sort((a, b) => b.latest.sent_at - a.latest.sent_at),
    [threads, props.accountDomain, reviews, tasks, contactEmails],
  );
  // Keep the reader open when marking reviewed changes its position in the queue.
  const selected =
    selection?.scope === storageKey
      ? items.find((item) => item.thread.threadId === selection.id)
      : undefined;
  const markReviewed = (item: EmailFollowUp) => {
    const next = {
      ...reviews,
      [item.thread.threadId]: item.reviewed ? `review:${item.reviewToken}` : item.reviewToken,
    };
    setReviews(next);
    try {
      localStorage.setItem(
        storageKey,
        JSON.stringify(Object.fromEntries(Object.entries(next).slice(-500))),
      );
    } catch {
      toast.info("Review status is temporary on this device");
    }
  };
  if (!items.length)
    return (
      <div className="email-inbox__list-view">
        <div className="email-inbox__empty-row">
          <p>No conversations with this account yet.</p>
        </div>
      </div>
    );
  return (
    <div className="email-inbox__list-view">
      <div className="email-inbox__list">
        {items.slice(0, visibleConversationCount).map((item) => {
          const expanded = selected === item;
          return (
            <EmailThreadAccordionItem
              key={item.thread.threadId}
              item={item}
              {...props}
              expanded={expanded}
              onToggle={() =>
                setSelection(
                  expanded
                    ? null
                    : { scope: storageKey, id: item.thread.threadId },
                )
              }
              onFollowUp={() => onFollowUp(item)}
              onReview={() => markReviewed(item)}
            />
          );
        })}
      </div>
    </div>
  );
}

type ReaderPeopleProps = Pick<
  AccountEmailSectionProps,
  | "currentUserEmail"
  | "vaultId"
  | "accountIdentifier"
  | "accountName"
  | "people"
  | "orgUsers"
  | "avatarStyle"
  | "onLinkPerson"
>;

const EMAIL_ACCORDION_DURATION_MS = 220;

function EmailAccordionPanel({
  id,
  labelledBy,
  expanded,
  children,
}: {
  id: string;
  labelledBy: string;
  expanded: boolean;
  children: ReactNode;
}) {
  const [rendered, setRendered] = useState(expanded);
  const [panelHeight, setPanelHeight] = useState<number | "auto">(
    expanded ? "auto" : 0,
  );
  const panelRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const frameRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);

  useLayoutEffect(() => {
    panelRef.current?.toggleAttribute("inert", !expanded);
  }, [expanded]);

  useLayoutEffect(() => {
    if (expanded && !rendered) {
      setPanelHeight(0);
      setRendered(true);
      return;
    }
    if (!rendered || !panelRef.current || !contentRef.current) return;

    if (frameRef.current !== null)
      window.cancelAnimationFrame(frameRef.current);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);

    const currentHeight = Math.ceil(
      panelRef.current.getBoundingClientRect().height,
    );
    setPanelHeight(currentHeight);
    frameRef.current = window.requestAnimationFrame(() => {
      setPanelHeight(
        expanded ? Math.ceil(contentRef.current?.scrollHeight || 0) : 0,
      );
      frameRef.current = null;
      timerRef.current = window.setTimeout(() => {
        if (expanded) setPanelHeight("auto");
        else setRendered(false);
        timerRef.current = null;
      }, EMAIL_ACCORDION_DURATION_MS);
    });

    return () => {
      if (frameRef.current !== null)
        window.cancelAnimationFrame(frameRef.current);
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, [expanded, rendered]);

  return (
    <div
      ref={panelRef}
      id={id}
      className={`email-inbox__accordion-panel${panelHeight === "auto" ? "" : " email-inbox__accordion-panel--animating"}`}
      style={{ height: rendered ? panelHeight : 0 }}
      role="region"
      aria-labelledby={labelledBy}
      aria-hidden={!expanded}
    >
      <div ref={contentRef} className="email-inbox__accordion-panel-content">
        {rendered ? children : null}
      </div>
    </div>
  );
}

function EmailThreadAccordionItem({
  item,
  expanded,
  onToggle,
  onFollowUp,
  onReview,
  ...props
}: ReaderPeopleProps & {
  item: EmailFollowUp;
  expanded: boolean;
  onToggle: () => void;
  onFollowUp: () => void;
  onReview: () => void;
}) {
  const triggerId = useId();
  const panelId = useId();
  return (
    <div
      className={`account-overview-item email-inbox__accordion-item${expanded ? " is-open" : ""}`}
    >
      <EmailThreadRow
        item={item}
        {...props}
        id={triggerId}
        panelId={panelId}
        expanded={expanded}
        onToggle={onToggle}
        onFollowUp={onFollowUp}
        onReview={onReview}
      />
      <EmailAccordionPanel
        id={panelId}
        labelledBy={triggerId}
        expanded={expanded}
      >
        <EmailThreadReader
          key={item.thread.threadId}
          item={item}
          {...props}
        />
      </EmailAccordionPanel>
    </div>
  );
}

function EmailThreadRow({
  item,
  currentUserEmail,
  people,
  orgUsers,
  avatarStyle,
  accountName,
  accountIdentifier,
  onLinkPerson,
  onFollowUp,
  onReview,
  id,
  panelId,
  expanded,
  onToggle,
}: ReaderPeopleProps & {
  item: EmailFollowUp;
  id: string;
  panelId: string;
  expanded: boolean;
  onToggle: () => void;
  onFollowUp: () => void;
  onReview: () => void;
}) {
  const { thread, latest: source, asks } = item;
  const sender = resolveEmailSender(source, currentUserEmail, people, orgUsers);
  const sourceAsk = item.state === "review"
    ? asks.find((ask) => ask.messageId === source.id)
    : undefined;
  const preview = sourceAsk?.text ?? emailScanText(emailMessageText(source));
  return (
    <div className={`email-inbox__summary email-inbox__row--${item.state}`}>
      <HeaderActionButton
        label={`${expanded ? "Collapse" : "Expand"} conversation: ${thread.subject}`}
        iconOnly={false}
        tooltip={null}
        id={id}
        data-email-thread={thread.threadId}
        className={"email-inbox__row email-inbox__row--" + item.state}
        onClick={onToggle}
        aria-label={`${expanded ? "Collapse" : "Expand"} conversation: ${thread.subject}`}
        aria-expanded={expanded}
        aria-controls={panelId}
      >
        <span className="email-inbox__row-title">
          <strong>{thread.subject}</strong>
          <LuChevronRight
            className="email-inbox__row-chevron"
            size={14}
            aria-hidden="true"
          />
        </span>
        <span className="email-inbox__scan">
          {preview || "No readable message text."}
        </span>
      </HeaderActionButton>
      <div className="email-inbox__metadata">
        <div className="email-inbox__metadata-info">
          <span className="email-inbox__sender" title={sender.email}>
            <PersonAvatar
              email={sender.avatarSeed}
              name={sender.avatarName}
              isInternal={sender.isInternal}
              photo={sender.photo}
              avatarStyle={avatarStyle}
              size={18}
            />
            <span className="email-inbox__sender-name">{sender.label}</span>
          </span>
          <time
            title={fullDate(source.sent_at)}
            dateTime={new Date(source.sent_at * 1000).toISOString()}
          >
            {emailActivityLabel(source)}
          </time>
          <EmailFollowUpStatus item={item} />
          <span className="email-inbox__row-count">
            {thread.messages.length} message
            {thread.messages.length === 1 ? "" : "s"}
            {asks.length > 1 && item.state === "review"
              ? " · " + asks.length + " requests"
              : ""}
          </span>
        </div>
        <EmailThreadActions
          item={item}
          accountName={accountName}
          accountIdentifier={accountIdentifier}
          currentUserEmail={currentUserEmail}
          people={people}
          orgUsers={orgUsers}
          onLinkPerson={onLinkPerson}
          onFollowUp={onFollowUp}
          onReview={onReview}
        />
      </div>
    </div>
  );
}

function EmailThreadActions({
  item,
  accountName,
  accountIdentifier,
  currentUserEmail,
  people,
  orgUsers,
  onLinkPerson,
  onFollowUp,
  onReview,
}: Pick<
  ReaderPeopleProps,
  "accountName" | "accountIdentifier" | "currentUserEmail" | "people" | "orgUsers" | "onLinkPerson"
> & {
  item: EmailFollowUp;
  onFollowUp: () => void;
  onReview: () => void;
}) {
  const { thread } = item;
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const optionsRef = useRef<HTMLDivElement>(null);
  const moreRef = useRef<HTMLButtonElement>(null);
  const optionsId = useId();
  useEffect(() => {
    if (!optionsOpen) return;
    optionsRef.current
      ?.querySelector<HTMLButtonElement>("[data-thread-options] button")
      ?.focus();
    const outside = (event: Event) => {
      if (!optionsRef.current?.contains(event.target as Node))
        setOptionsOpen(false);
    };
    document.addEventListener("pointerdown", outside);
    // WebKit blurs the focused option on pointer-down without focusing the
    // clicked button. Dismissing on blur removes that button before its click.
    document.addEventListener("focusin", outside);
    const leaveWindow = () => setOptionsOpen(false);
    window.addEventListener("blur", leaveWindow);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      window.removeEventListener("blur", leaveWindow);
    };
  }, [optionsOpen]);
  const closeOptions = () => {
    setOptionsOpen(false);
    moreRef.current?.focus();
  };
  const useContext = () => {
    window.dispatchEvent(
      new CustomEvent(ACCOUNT_EMAIL_CONTEXT_EVENT, {
        detail: {
          text: formatEmailThreadContext(
            accountName,
            thread.subject,
            thread.messages,
          ),
          source: accountName + " · " + thread.subject,
          type: "email",
          origin: "email",
          accountId: String(accountIdentifier),
        },
      }),
    );
    toast.success("Conversation added to Ida. Ask a question to use it.");
    closeOptions();
  };
  return (
    <>
      <HeaderActionRow
        className="email-inbox__actions"
        role="group"
        aria-label="Conversation actions"
      >
        <ActionIconButton
          label="Reply in Gmail"
          tooltipPosition="top"
          onClick={() => openEmailLink(gmailWebUrl(currentUserEmail, thread.threadId))}
        >
          <LuArrowUpRight />
        </ActionIconButton>
        <ActionIconButton
          label={item.task ? "View follow-up" : "Set follow-up"}
          tooltipPosition="top"
          onClick={onFollowUp}
        >
          <LuCalendarPlus />
        </ActionIconButton>
        <div
          ref={optionsRef}
          className="email-reader__options"
          onKeyDown={(event) => {
            if (optionsOpen && event.key === "Escape") {
              event.stopPropagation();
              closeOptions();
            }
          }}
        >
          <ActionIconButton
            ref={moreRef}
            label="More thread options"
            appearance="ghost"
            tooltipPosition="bottom"
            aria-expanded={optionsOpen}
            aria-controls={optionsId}
            onClick={() => setOptionsOpen((open) => !open)}
          >
            <LuEllipsis size={17} />
          </ActionIconButton>
          {optionsOpen && (
            <div
              id={optionsId}
              data-thread-options
              className="email-reader__options-panel"
              role="group"
              aria-label="Thread options"
            >
              <HeaderActionButton
                label="Thread details & attachments"
                icon={<LuPaperclip />}
                iconOnly={false}
                appearance="ghost"
                size="compact"
                onClick={() => {
                  closeOptions();
                  setDetailsOpen(true);
                }}
              />
              <HeaderActionButton
                label="Use in Ida"
                icon={<LuSparkles />}
                iconOnly={false}
                appearance="ghost"
                size="compact"
                title="Prepare chat context. Email is shared with Ida AI only when you send your question."
                onClick={useContext}
              />
              {item.state !== "due" && (
                <HeaderActionButton
                  label={item.reviewed ? "Mark for review" : "Mark reviewed"}
                  icon={<LuCheck />}
                  iconOnly={false}
                  appearance="ghost"
                  size="compact"
                  onClick={() => {
                    closeOptions();
                    onReview();
                  }}
                />
              )}
            </div>
          )}
        </div>
      </HeaderActionRow>
      {detailsOpen && (
        <EmailThreadDetails
          messages={thread.messages}
          currentUserEmail={currentUserEmail}
          people={people}
          orgUsers={orgUsers}
          onLinkPerson={onLinkPerson}
          onClose={() => {
            setDetailsOpen(false);
            moreRef.current?.focus();
          }}
        />
      )}
    </>
  );
}

function EmailThreadReader({
  item,
  currentUserEmail,
  vaultId,
  accountIdentifier,
  people,
  orgUsers,
  avatarStyle,
}: ReaderPeopleProps & {
  item: EmailFollowUp;
}) {
  const { thread } = item;
  const [visibleCount, setVisibleCount] = useState(RECENT_EMAIL_MESSAGES);
  const readerRef = useRef<HTMLElement>(null);
  const pendingJump = useRef<{
    id: string;
    block: ScrollLogicalPosition;
  } | null>(null);
  const reading = emailReadingWindow(thread.messages, visibleCount, null);
  const scrollToTarget = (
    target: HTMLElement,
    block: ScrollLogicalPosition,
  ) => {
    target.scrollIntoView({
      behavior: "smooth",
      block,
      inline: "nearest",
    });
  };
  useLayoutEffect(() => {
    if (pendingJump.current) {
      const target = [
        ...(readerRef.current?.querySelectorAll<HTMLElement>(
          "[data-email-message]",
        ) || []),
      ].find((node) => node.dataset.emailMessage === pendingJump.current?.id);
      target?.focus({ preventScroll: true });
      if (target) scrollToTarget(target, pendingJump.current.block);
      pendingJump.current = null;
    }
  }, [visibleCount]);
  return (
    <article
      ref={readerRef}
      className={"email-reader email-inbox__row--" + item.state}
      aria-label={`Conversation contents: ${thread.subject}`}
    >
      {reading.hiddenBefore > 0 && (
        <div className="email-reader__history">
          <HeaderActionButton
            label={`Show ${Math.min(EMAIL_HISTORY_BATCH, reading.hiddenBefore)} earlier message${reading.hiddenBefore === 1 ? "" : "s"}`}
            icon={<LuHistory />}
            iconOnly={false}
            appearance="ghost"
            size="compact"
            onClick={() => {
              const first =
                thread.messages[
                  Math.max(0, reading.hiddenBefore - EMAIL_HISTORY_BATCH)
                ];
              pendingJump.current = { id: first.id, block: "start" };
              setVisibleCount(
                thread.messages.length -
                  reading.hiddenBefore +
                  EMAIL_HISTORY_BATCH,
              );
            }}
          />
          <span>
            {reading.hiddenBefore} earlier · {reading.messages.length} recent
            shown
          </span>
        </div>
      )}
      <div
        className="email-reader__messages"
        aria-label="Messages, oldest to newest"
      >
        {reading.messages.map((message) => (
          <EmailMessage
            key={message.id}
            email={message}
            askTexts={item.asks
              .filter((ask) => ask.messageId === message.id)
              .map((ask) => ask.text)}
            currentUserEmail={currentUserEmail}
            vaultId={vaultId}
            accountIdentifier={accountIdentifier}
            people={people}
            orgUsers={orgUsers}
            avatarStyle={avatarStyle}
            latest={message.id === thread.latestMessage.id}
          />
        ))}
      </div>
    </article>
  );
}

function EmailBody({
  text,
  markdown,
  askTexts,
}: {
  text: string;
  markdown?: string | null;
  askTexts: string[];
}) {
  return (
    <EmailMarkdown
      markdown={markdown || emailBodyParagraphs(text).join("\n\n")}
      askTexts={askTexts}
      onOpenLink={openEmailLink}
    />
  );
}

function EmailMessage({
  email,
  askTexts,
  currentUserEmail,
  people,
  orgUsers,
  avatarStyle,
  vaultId,
  accountIdentifier,
  latest,
}: Pick<AccountEmailSectionProps, "people" | "orgUsers" | "avatarStyle"> & {
  email: AccountEmailPreview;
  askTexts: string[];
  currentUserEmail: string;
  vaultId: string;
  accountIdentifier: string;
  latest: boolean;
}) {
  const text = emailMessageText(email);
  const sender = resolveEmailSender(email, currentUserEmail, people, orgUsers);
  return (
    <section
      className={"email-reader__message" + (latest ? " is-latest" : "")}
      data-email-message={email.id}
      tabIndex={-1}
      aria-label={sender.label + " · " + fullDate(email.sent_at)}
    >
      <header>
        <PersonAvatar
          email={sender.avatarSeed}
          name={sender.avatarName}
          isInternal={sender.isInternal}
          photo={sender.photo}
          avatarStyle={avatarStyle}
          size={18}
        />
        <strong title={sender.email}>{sender.label}</strong>
        {latest && <span className="email-reader__latest-label">Latest</span>}
        <time
          title={fullDate(email.sent_at)}
          dateTime={new Date(email.sent_at * 1000).toISOString()}
        >
          {new Date(email.sent_at * 1000).toLocaleString(undefined, {
            month: "short",
            day: "numeric",
            hour: "numeric",
            minute: "2-digit",
          })}
        </time>
      </header>
      <EmailBody
        text={text || "No message text available."}
        markdown={email.body_markdown}
        askTexts={askTexts}
      />
      {email.inline_images?.length ? (
        <div className="email-reader__inline-images" aria-label="Inline images">
          {email.inline_images.map((image) => (
            <EmailInlineImage
              key={image.attachment_id}
              image={image}
              email={email}
              currentUserEmail={currentUserEmail}
              vaultId={vaultId}
              accountIdentifier={accountIdentifier}
            />
          ))}
        </div>
      ) : null}
      {email.body_text == null && (
        <p className="email-inbox__preview-note">
          Only a preview is available for this message.
        </p>
      )}
    </section>
  );
}

function EmailInlineImage({
  image,
  email,
  currentUserEmail,
  vaultId,
  accountIdentifier,
}: {
  image: AccountEmailInlineImage;
  email: AccountEmailPreview;
  currentUserEmail: string;
  vaultId: string;
  accountIdentifier: string;
}) {
  const [retriedSrc, setRetriedSrc] = useState<string | null>();
  const imported = useQuery({
    queryKey: [
      ...queryKeys.accounts.emails(vaultId, accountIdentifier, currentUserEmail.trim().toLowerCase()),
      "inline-image",
      email.thread_id,
      email.id,
      image.content_id,
    ],
    queryFn: async () => {
      const data = await invoke<AccountEmailInlineImageData>(
        "get_account_email_inline_image",
        {
          vaultId,
          accountIdentifier,
          threadId: email.thread_id,
          messageId: email.id,
          attachmentId: image.attachment_id,
          contentId: image.content_id,
        },
      );
      const durableUrl = await invoke<string>("upload_note_image", {
        vaultId,
        fileName: data.file_name || image.file_name,
        contentType: data.content_type || image.content_type,
        dataBase64: data.data_base64,
      });
      const signedUrl = await invoke<string>("resolve_note_image", {
        vaultId,
        url: durableUrl,
      });
      return { durableUrl, signedUrl };
    },
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 30 * 60 * 1000,
    retry: 1,
    refetchOnMount: false,
    refetchOnWindowFocus: false,
    meta: { persist: false },
  });

  const displaySrc = retriedSrc === undefined ? imported.data?.signedUrl : retriedSrc;
  const alt = image.alt_text || image.file_name || "Inline email image";
  return (
    <figure className="email-reader__inline-image">
      {displaySrc ? (
        <img
          key={retriedSrc === undefined ? "initial" : "retried"}
          src={displaySrc}
          alt={alt}
          loading="lazy"
          decoding="async"
          onError={() => {
            if (retriedSrc !== undefined || !imported.data?.durableUrl) {
              setRetriedSrc(null);
              return;
            }
            void invoke<string>("resolve_note_image", {
              vaultId,
              url: imported.data.durableUrl,
            })
              .then(setRetriedSrc)
              .catch(() => setRetriedSrc(null));
          }}
        />
      ) : imported.isError || imported.isSuccess ? (
        <span role="status">Inline image unavailable</span>
      ) : (
        <span role="status" aria-label={`Loading ${alt}`}>
          <AnimatedSplashLogo
            size={18}
            durationMs={1500}
            color="var(--text-tertiary)"
          />
        </span>
      )}
    </figure>
  );
}

/** One inspection surface per conversation; no controls repeated below every message. */
function EmailThreadDetails({
  messages,
  currentUserEmail,
  people,
  orgUsers,
  onLinkPerson,
  onClose,
}: Pick<
  ReaderPeopleProps,
  "currentUserEmail" | "people" | "orgUsers" | "onLinkPerson"
> & {
  messages: AccountEmailPreview[];
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [messageId, setMessageId] = useState(messages.at(-1)?.id);
  const email =
    messages.find((message) => message.id === messageId) || messages.at(-1)!;
  const sender = resolveEmailSender(email, currentUserEmail, people, orgUsers);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);
  const close = () => {
    // Release native modal inertness before restoring the reader's focus.
    dialogRef.current?.close();
    onClose();
  };
  return createPortal(
    <dialog
      ref={dialogRef}
      className="email-thread-details"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      <header>
        <div>
          <h2 id={titleId}>Thread details</h2>
          <p>Recipients and files, separate from the conversation.</p>
        </div>
        <ActionIconButton
          label="Close thread details"
          appearance="ghost"
          tooltipPosition="left"
          onClick={close}
        >
          <LuX size={18} />
        </ActionIconButton>
      </header>
      <div className="email-thread-details__body">
        <label>
          Message
          <select
            value={email.id}
            onChange={(event) => setMessageId(event.target.value)}
          >
            {[...messages].reverse().map((message) => (
              <option key={message.id} value={message.id}>
                {
                  resolveEmailSender(
                    message,
                    currentUserEmail,
                    people,
                    orgUsers,
                  ).label
                }{" "}
                · {fullDate(message.sent_at)}
              </option>
            ))}
          </select>
        </label>
        <dl>
          <dt>From</dt>
          <dd>{email.from_email}</dd>
          <dt>To</dt>
          <dd>{email.to_emails.join(", ") || "Undisclosed recipients"}</dd>
          {Boolean(email.cc_emails?.length) && (
            <>
              <dt>Cc</dt>
              <dd>{email.cc_emails!.join(", ")}</dd>
            </>
          )}
          <dt>Sent</dt>
          <dd>{fullDate(email.sent_at)}</dd>
        </dl>
        {!sender.personId &&
          !sender.isInternal &&
          sender.email &&
          onLinkPerson && (
            <HeaderActionButton
              label="Link to person"
              icon={<LuLink />}
              iconOnly={false}
              appearance="ghost"
              onClick={() => {
                close();
                onLinkPerson(sender.email);
              }}
            />
          )}
        <section aria-label="Message attachments">
          <h3>
            Attachments <span>{email.attachments?.length || 0}</span>
          </h3>
          {email.attachment_import_error && <p role="status">{email.attachment_import_error}</p>}
          {email.attachments?.length ? (
            <>
              <p>Files are saved to Pinned Resources when workspace write access is available. Inline and signature images are excluded. Originals open in Gmail.</p>
              <ul>
                {email.attachments.map((name, index) => (
                  <li key={index}>
                    <HeaderActionButton
                      label={name}
                      icon={<LuArrowUpRight />}
                      iconOnly={false}
                      appearance="ghost"
                      className="email-thread-details__attachment"
                      onClick={() => openEmailLink(email.gmail_url)}
                    />
                  </li>
                ))}
              </ul>
            </>
          ) : (
            <p>No attachments in this message.</p>
          )}
        </section>
      </div>
    </dialog>,
    document.body,
  );
}
