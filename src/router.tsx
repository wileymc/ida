import {
  createRootRoute,
  createRoute,
  createRouter,
  redirect,
} from "@tanstack/react-router";
import App from "./App";

export const ROUTE_SEGMENTS = {
  login: "login",
  signup: "signup",
  subscription: "subscription",
  subscriptionSuccess: "success",
  subscriptionCanceled: "canceled",
  setup: "setup",
  workspace: "workspace",
  profile: "profile",
  createNew: "new",
  vaultSlug: "$vaultSlug",
  home: "home",
  sessions: "sessions",
  sessionId: "$sessionId",
  prospects: "prospects",
  accounts: "accounts",
  accountViews: "views",
  accountViewSlug: "$accountViewSlug",
  accountSlug: "$accountSlug",
  notes: "notes",
  tasks: "tasks",
  taskId: "$taskId",
  sources: "sources",
  chat: "chat",
  threadId: "$threadId",
  talkTracks: "talk-tracks",
  talkTrackId: "$talkTrackId",
  settings: "settings",
  settingsSection: "$settingsSection",
  analytics: "analytics",
  placeholder: "placeholder",
  admin: "admin",
} as const;

export const ROUTE_PATHS = {
  login: `/${ROUTE_SEGMENTS.login}`,
  signup: `/${ROUTE_SEGMENTS.signup}`,
  subscriptionSuccess: `/${ROUTE_SEGMENTS.subscription}/${ROUTE_SEGMENTS.subscriptionSuccess}`,
  subscriptionCanceled: `/${ROUTE_SEGMENTS.subscription}/${ROUTE_SEGMENTS.subscriptionCanceled}`,
  setupRoot: `/${ROUTE_SEGMENTS.setup}`,
  setupWorkspace: `/${ROUTE_SEGMENTS.setup}/${ROUTE_SEGMENTS.workspace}`,
  setupWorkspaceNew: `/${ROUTE_SEGMENTS.setup}/${ROUTE_SEGMENTS.workspace}/${ROUTE_SEGMENTS.createNew}`,
  setupProfile: `/${ROUTE_SEGMENTS.setup}/${ROUTE_SEGMENTS.profile}`,
  vaultRoot: `/${ROUTE_SEGMENTS.vaultSlug}`,
  home: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.home}`,
  sessions: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.sessions}`,
  sessionDetail: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.sessions}/${ROUTE_SEGMENTS.sessionId}`,
  prospects: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.prospects}`,
  prospectDetail: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.prospects}/${ROUTE_SEGMENTS.accountSlug}`,
  prospectNotes: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.prospects}/${ROUTE_SEGMENTS.accountSlug}/${ROUTE_SEGMENTS.notes}`,
  accounts: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.accounts}`,
  accountView: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.accounts}/${ROUTE_SEGMENTS.accountViews}/${ROUTE_SEGMENTS.accountViewSlug}`,
  accountDetail: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.accounts}/${ROUTE_SEGMENTS.accountSlug}`,
  accountNotes: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.accounts}/${ROUTE_SEGMENTS.accountSlug}/${ROUTE_SEGMENTS.notes}`,
  tasks: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.tasks}`,
  taskDetail: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.tasks}/${ROUTE_SEGMENTS.taskId}`,
  sources: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.sources}`,
  chat: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.chat}`,
  chatThread: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.chat}/${ROUTE_SEGMENTS.threadId}`,
  talkTracks: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.talkTracks}`,
  talkTrackDetail: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.talkTracks}/${ROUTE_SEGMENTS.talkTrackId}`,
  settings: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.settings}/${ROUTE_SEGMENTS.settingsSection}`,
  analytics: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.analytics}`,
  placeholder: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.placeholder}`,
  admin: `/${ROUTE_SEGMENTS.vaultSlug}/${ROUTE_SEGMENTS.admin}`,
} as const;

const rootRoute = createRootRoute({
  component: App,
});

const emptyRouteComponent = () => null;

const loginRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ROUTE_SEGMENTS.login,
  component: emptyRouteComponent,
});

const signupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ROUTE_SEGMENTS.signup,
  component: emptyRouteComponent,
});

const subscriptionRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ROUTE_SEGMENTS.subscription,
  component: emptyRouteComponent,
});

const subscriptionSuccessRoute = createRoute({
  getParentRoute: () => subscriptionRoute,
  path: ROUTE_SEGMENTS.subscriptionSuccess,
  component: emptyRouteComponent,
});

const subscriptionCanceledRoute = createRoute({
  getParentRoute: () => subscriptionRoute,
  path: ROUTE_SEGMENTS.subscriptionCanceled,
  component: emptyRouteComponent,
});

const setupRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ROUTE_SEGMENTS.setup,
  component: emptyRouteComponent,
});

const setupWorkspaceRoute = createRoute({
  getParentRoute: () => setupRoute,
  path: ROUTE_SEGMENTS.workspace,
  component: emptyRouteComponent,
});

const setupWorkspaceCreateRoute = createRoute({
  getParentRoute: () => setupWorkspaceRoute,
  path: ROUTE_SEGMENTS.createNew,
  component: emptyRouteComponent,
});

const setupProfileRoute = createRoute({
  getParentRoute: () => setupRoute,
  path: ROUTE_SEGMENTS.profile,
  component: emptyRouteComponent,
});

// ---------------------------------------------------------------------------
// Vault-scoped routes: /$vaultSlug/...
// ---------------------------------------------------------------------------

const vaultRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: ROUTE_SEGMENTS.vaultSlug,
  component: emptyRouteComponent,
});

const vaultHomeRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.home,
  component: emptyRouteComponent,
});

const vaultSessionsRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.sessions,
  component: emptyRouteComponent,
});

const vaultSessionDetailRoute = createRoute({
  getParentRoute: () => vaultSessionsRoute,
  path: ROUTE_SEGMENTS.sessionId,
  component: emptyRouteComponent,
});

const vaultProspectsRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.prospects,
  component: emptyRouteComponent,
});

// Old shared links open the same company and retain the Prospects breadcrumb.
const vaultProspectDetailRoute = createRoute({
  getParentRoute: () => vaultProspectsRoute,
  path: ROUTE_SEGMENTS.accountSlug,
  beforeLoad: ({ params, location }) => {
    throw redirect({
      to: "/$vaultSlug/accounts/$accountSlug",
      params, search: true, hash: location.hash, replace: true,
      state: { fromProspects: true },
    });
  },
});

const vaultProspectNotesRoute = createRoute({
  getParentRoute: () => vaultProspectsRoute,
  path: `${ROUTE_SEGMENTS.accountSlug}/${ROUTE_SEGMENTS.notes}`,
  beforeLoad: ({ params, location }) => {
    throw redirect({
      to: "/$vaultSlug/accounts/$accountSlug/notes",
      params, search: true, hash: location.hash, replace: true,
      state: { fromProspects: true },
    });
  },
});

const vaultAccountsRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.accounts,
  component: emptyRouteComponent,
});

const vaultAccountViewsRoute = createRoute({
  getParentRoute: () => vaultAccountsRoute,
  path: ROUTE_SEGMENTS.accountViews,
  component: emptyRouteComponent,
});

const vaultAccountViewRoute = createRoute({
  getParentRoute: () => vaultAccountViewsRoute,
  path: ROUTE_SEGMENTS.accountViewSlug,
  component: emptyRouteComponent,
});

const vaultAccountDetailRoute = createRoute({
  getParentRoute: () => vaultAccountsRoute,
  path: ROUTE_SEGMENTS.accountSlug,
  component: emptyRouteComponent,
});

const vaultAccountNotesRoute = createRoute({
  getParentRoute: () => vaultAccountDetailRoute,
  path: ROUTE_SEGMENTS.notes,
  component: emptyRouteComponent,
});

const vaultTasksRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.tasks,
  component: emptyRouteComponent,
});

const vaultTaskDetailRoute = createRoute({
  getParentRoute: () => vaultTasksRoute,
  path: ROUTE_SEGMENTS.taskId,
  component: emptyRouteComponent,
});

const vaultSourcesRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.sources,
  component: emptyRouteComponent,
});

const vaultChatRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.chat,
  component: emptyRouteComponent,
});

const vaultChatThreadRoute = createRoute({
  getParentRoute: () => vaultChatRoute,
  path: ROUTE_SEGMENTS.threadId,
  component: emptyRouteComponent,
});

const vaultTalkTracksRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.talkTracks,
  component: emptyRouteComponent,
});

const vaultTalkTrackDetailRoute = createRoute({
  getParentRoute: () => vaultTalkTracksRoute,
  path: ROUTE_SEGMENTS.talkTrackId,
  component: emptyRouteComponent,
});

const vaultSettingsRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.settings,
  component: emptyRouteComponent,
});

const vaultSettingsSectionRoute = createRoute({
  getParentRoute: () => vaultSettingsRoute,
  path: ROUTE_SEGMENTS.settingsSection,
  component: emptyRouteComponent,
});

const vaultAnalyticsRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.analytics,
  component: emptyRouteComponent,
});

const vaultPlaceholderRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.placeholder,
  component: emptyRouteComponent,
});

const vaultAdminRoute = createRoute({
  getParentRoute: () => vaultRoute,
  path: ROUTE_SEGMENTS.admin,
  component: emptyRouteComponent,
});

const routeTree = rootRoute.addChildren([
  loginRoute,
  signupRoute,
  subscriptionRoute.addChildren([
    subscriptionSuccessRoute,
    subscriptionCanceledRoute,
  ]),
  setupRoute.addChildren([
    setupWorkspaceRoute.addChildren([setupWorkspaceCreateRoute]),
    setupProfileRoute,
  ]),
  vaultRoute.addChildren([
    vaultHomeRoute,
    vaultSessionsRoute.addChildren([vaultSessionDetailRoute]),
    vaultProspectsRoute.addChildren([
      vaultProspectDetailRoute, vaultProspectNotesRoute,
    ]),
    vaultAccountsRoute.addChildren([
      vaultAccountViewsRoute.addChildren([vaultAccountViewRoute]),
      vaultAccountDetailRoute.addChildren([vaultAccountNotesRoute]),
    ]),
    vaultTasksRoute.addChildren([vaultTaskDetailRoute]),
    vaultSourcesRoute,
    vaultChatRoute.addChildren([vaultChatThreadRoute]),
    vaultTalkTracksRoute.addChildren([vaultTalkTrackDetailRoute]),
    vaultSettingsRoute.addChildren([vaultSettingsSectionRoute]),
    vaultAnalyticsRoute,
    vaultPlaceholderRoute,
    vaultAdminRoute,
  ]),
]);

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
});

declare module "@tanstack/react-router" {
  interface HistoryState {
    fromProspects?: boolean;
  }
  interface Register {
    router: typeof router;
  }
}
