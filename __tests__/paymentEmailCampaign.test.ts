import { describe, expect, it } from "bun:test";

const adminDashboardSrc = await Bun.file("src/components/AdminAnalyticsDashboard.tsx").text();
const serverEmailSrc = await Bun.file("server/src/email.rs").text();
const serverDbSrc = await Bun.file("server/src/db.rs").text();

describe("payment email campaign", () => {
  it("does not expose lifecycle email campaigns in the lead capture interface", () => {
    expect(adminDashboardSrc).not.toContain("function PaymentCampaignPreview");
    expect(adminDashboardSrc).not.toContain('activeTab === "campaigns"');
    expect(adminDashboardSrc).not.toContain('setActiveTab("campaigns")');
    expect(adminDashboardSrc).not.toContain("Launch campaign");
  });

  it("targets only users without active access and honors suppression controls", () => {
    expect(serverEmailSrc).toContain("u.blocked = false");
    expect(serverEmailSrc).toContain("u.is_super_admin = false");
    expect(serverEmailSrc).toContain("COALESCE(p.enabled, true) = true");
    expect(serverEmailSrc).toContain("m.opted_out_at IS NULL");
    expect(serverEmailSrc).toContain("u.access_source IN ('trial', 'paid')");
    expect(serverEmailSrc).toContain("u.access_source IN ('beta', 'comp')");
    expect(serverEmailSrc).toContain("recipient_workspace.name");
    expect(serverEmailSrc).toContain("pub recipients: Vec<PaymentCampaignRecipient>");
    expect(serverEmailSrc).toContain("pub selected_recipient_emails: Option<Vec<String>>");
    expect(serverEmailSrc).toContain("recipients.retain");
    expect(serverEmailSrc).toContain('value.replace("{{workspace_name}}", workspace_name)');
  });

  it("persists runs and provides a confirmed unsubscribe flow", () => {
    expect(serverDbSrc).toContain("CREATE TABLE IF NOT EXISTS email_campaign_runs");
    expect(serverDbSrc).toContain("CREATE TABLE IF NOT EXISTS email_campaign_deliveries");
    expect(serverDbSrc).toContain("CREATE TABLE IF NOT EXISTS marketing_email_contacts");
    expect(serverEmailSrc).toContain("Confirm unsubscribe");
    expect(serverEmailSrc).toContain("confirm_marketing_unsubscribe");
  });
});
