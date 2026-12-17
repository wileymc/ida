import { describe, expect, it } from "bun:test";

const dashboard = await Bun.file(
  "src/components/AdminAnalyticsDashboard.tsx",
).text();
const leadCapture = await Bun.file(
  "src/components/prospects/LeadCapturePanel.tsx",
).text();
const traffic = await Bun.file("src/components/WebsiteTrafficPanel.tsx").text();
const leadCaptureStyles = await Bun.file(
  "src/components/prospects/LeadCapturePanel.css",
).text();
const workspaceNavigation = await Bun.file("src/lib/workspaceNavigation.ts").text();
const analyticsRoutes = await Bun.file("server/src/analytics_routes.rs").text();
const adminRoutes = await Bun.file("server/src/admin.rs").text();
const tauriCommands = await Bun.file("src-tauri/src/lib.rs").text();
const platform = await Bun.file("src/lib/platform.ts").text();

describe("admin access request lead capture", () => {
  it("routes website access requests into a dedicated lead capture view", () => {
    expect(dashboard).toContain('activeTab === "leads"');
    expect(dashboard).toContain("<LeadCapturePanel");
    expect(dashboard).toContain('source: "Website"');
    expect(dashboard).toContain("capturedAt: request.created_at * 1000");
    expect(dashboard).not.toContain('activeTab === "campaigns"');
    expect(dashboard).not.toContain("<OutreachCampaigns");
  });

  it("exposes a reusable adapter boundary for workspace prospecting", () => {
    expect(leadCapture).toContain("export type CapturedLead");
    expect(leadCapture).toContain("onConvertToProspect?: (lead: CapturedLead) => void");
    expect(leadCapture).toContain('label="Add to prospects"');
    expect(workspaceNavigation).toContain(
      'description: "Capture, source, enrich, qualify, and convert potential customers"',
    );
  });

  it("supports confirmed lead dismissal", () => {
    expect(dashboard).toContain('"dismiss_admin_access_request"');
    expect(dashboard).toContain("onDismiss={handleDismissAccessRequest}");
    expect(leadCapture).toContain('title: "Dismiss lead"');
    expect(leadCapture).toContain("await onDismiss(lead.id)");
    expect(leadCapture).toContain("void dismissLead(lead)");
  });

  it("keeps dismissals working while the authenticated delete route rolls out", () => {
    expect(dashboard).toContain("PENDING_ACCESS_REQUEST_DISMISSALS_KEY");
    expect(dashboard).toContain("rememberPendingAccessRequestDismissal(requestId)");
    expect(dashboard).toContain("isUnavailableDismissEndpoint(error)");
    expect(dashboard).toContain("isFiltered: pendingDismissedLeadIds.has(request.id)");
    expect(dashboard).toContain("showFiltered={showFilteredLeads}");
    expect(leadCapture).toContain("dismissed ({filteredCount})");
    expect(dashboard).toContain(
      'void invoke("dismiss_admin_access_request", { requestId })',
    );
  });

  it("explains the submission-to-lead filtering criteria", () => {
    expect(traffic).toContain("Submission events");
    expect(traffic).toContain("not unique leads");
    expect(leadCapture).toContain("Why submission events and captured leads differ");
    expect(leadCapture).toContain("at least three letters");
    expect(leadCapture).toContain("within 15 minutes");
    expect(leadCapture).toContain("Repeat submissions update the existing email");
  });

  it("retains invite and grant actions for legitimate admin leads", () => {
    expect(leadCapture).toContain("onInvite(lead.email)");
    expect(leadCapture).toContain("onGrantAccess(lead.email)");
    expect(leadCapture).toContain('label="Send beta invite"');
    expect(leadCapture).toContain('label="Grant beta access"');
  });

  it("uses shared application controls", () => {
    expect(leadCapture).toContain("<HeaderActionButton");
    expect(leadCapture).toContain("<ActionIconButton");
    expect(leadCapture).toContain("<HeaderActionRow");
  });

  it("uses the shared scrollable admin table with a pinned action column", () => {
    expect(leadCapture).toContain("<AdminTable");
    expect(leadCapture).toContain('headings={["Name", "Email", "Company", "Source", "Context", "Captured", "Actions"]}');
    expect(leadCapture).toContain("<colgroup>");
    expect(leadCaptureStyles).toContain("table-layout: fixed;");
    expect(leadCaptureStyles).toContain("text-overflow: ellipsis;");
    expect(leadCaptureStyles).toMatch(/\.lead-capture-actions-cell\s*\{[^}]*position: sticky;[^}]*right: 0;/);
  });

  it("renders initials without sending email hashes to a remote service", () => {
    expect(leadCapture).not.toContain("crypto.subtle.digest");
    expect(leadCapture).not.toContain("gravatar.com");
    expect(leadCapture).toContain("name.charAt(0).toUpperCase()");
    expect(leadCaptureStyles).toContain(".lead-capture-avatar");
  });

  it("contains no outreach campaign, sequence, or outbox machinery", () => {
    expect(leadCapture).not.toContain("CampaignStatus");
    expect(leadCapture).not.toContain("OutreachStep");
    expect(leadCapture).not.toContain("Enrollment");
    expect(leadCapture).not.toContain("outbox");
    expect(leadCapture).not.toContain("mail.google.com");
    expect(leadCapture).not.toContain("localStorage");
  });

  it("keeps lead reads and dismissals behind super-admin authentication", () => {
    expect(analyticsRoutes).not.toContain(
      '.route("/access-requests", get(get_access_requests))',
    );
    expect(adminRoutes).toContain('.route("/access-requests", get(list_access_requests))');
    expect(adminRoutes).toContain("delete(dismiss_access_request)");
    expect(adminRoutes).toContain("check_super_admin(&user, &state.db).await?");
    expect(tauriCommands).toContain('format!("{}/api/admin/access-requests", server_url)');
    expect(tauriCommands).toContain(".bearer_auth(&access_token)");
    expect(platform).toContain('case "get_admin_access_requests"');
    expect(platform).toContain('fetch("/api/admin/access-requests"');
    expect(platform).toContain('case "dismiss_admin_access_request"');
  });

  it("does not present a failed lead request as an empty list", () => {
    expect(dashboard).toContain("error: accessRequestsError");
    expect(dashboard).toContain("error={accessRequestsError}");
    expect(leadCapture).toContain("Website leads couldn’t be loaded");
  });
});
