import { describe, expect, it } from "bun:test";

const subscriptionModalSrc = await Bun.file(
  "src/components/SubscriptionModal.tsx",
).text();
const premiumLogoSrc = await Bun.file(
  "src/components/icons/IdaPremiumLogo.tsx",
).text();
const tauriLibSrc = await Bun.file("src-tauri/src/lib.rs").text();
const tauriSubscriptionSrc = await Bun.file(
  "src-tauri/src/subscription.rs",
).text();
const platformSrc = await Bun.file("src/lib/platform.ts").text();
const appSrc = await Bun.file("src/App.tsx").text();
const serverDbSrc = await Bun.file("server/src/db.rs").text();
const serverSubscriptionSrc = await Bun.file(
  "server/src/subscription.rs",
).text();

describe("subscription trial experience", () => {
  it("automatically grants one 14-day no-card trial and does not duplicate it in Stripe", () => {
    expect(serverDbSrc).toContain("pub const DEFAULT_TRIAL_DAYS: i64 = 14");
    expect(serverDbSrc).toContain("'trialing', 'trial', $8, $7");
    expect(serverDbSrc).toContain("DEFAULT_TRIAL_DAYS * SECONDS_PER_DAY");
    expect(serverSubscriptionSrc).not.toContain(
      'params.push(("subscription_data[trial_period_days]"',
    );
    expect(serverSubscriptionSrc).toContain("let includes_trial = false");
    expect(subscriptionModalSrc).not.toContain("function StartTrialView(");
    expect(subscriptionModalSrc).toContain("Free trial ends");
    expect(subscriptionModalSrc).toContain("No card on file");
    expect(subscriptionModalSrc).toContain("Upgrade to Ida Pro · $50/mo");
    expect(subscriptionModalSrc).not.toContain("TRIAL_DESIGNS");
    expect(subscriptionModalSrc).not.toContain("TrialDesignSwitcher");
  });

  it("uses the Ida splash geometry for a distinct premium animation", () => {
    expect(subscriptionModalSrc).not.toContain("TrialSignalGraphic");
    expect(premiumLogoSrc).toContain("CENTER_PATHS");
    expect(premiumLogoSrc).toContain("CORNER_PATHS");
    expect(premiumLogoSrc).toContain("EDGE_PATHS");
    expect(premiumLogoSrc).toContain('className="ida-premium-mark__logo"');
  });

  it("opens checkout during the user gesture before awaiting the API", () => {
    const start = platformSrc.indexOf('case "open_subscription_checkout"');
    const end = platformSrc.indexOf('case "open_customer_portal"', start);
    const checkoutHandler = platformSrc.slice(start, end);
    const openWindowIndex = checkoutHandler.indexOf("window.open");
    const fetchIndex = checkoutHandler.indexOf("await fetch");

    expect(openWindowIndex).toBeGreaterThan(-1);
    expect(fetchIndex).toBeGreaterThan(-1);
    expect(openWindowIndex).toBeLessThan(fetchIndex);
    expect(checkoutHandler).toContain("checkoutWindow?.close()");
    expect(checkoutHandler).toContain("window.location.assign(body.checkout_url)");
    expect(checkoutHandler).toContain("parsed.message.trim()");
  });

  it("refreshes desktop auth and preserves actionable checkout errors", () => {
    const checkoutStart = tauriLibSrc.indexOf(
      "async fn open_subscription_checkout",
    );
    const checkoutEnd = tauriLibSrc.indexOf(
      "async fn open_customer_portal",
      checkoutStart,
    );
    const desktopCheckout = tauriLibSrc.slice(checkoutStart, checkoutEnd);

    expect(desktopCheckout).toContain(
      "oauth::get_valid_access_token(&app).await?",
    );
    expect(tauriLibSrc).not.toContain("fn require_access_token(");
    expect(tauriSubscriptionSrc).toContain("SubscriptionApiError");
    expect(tauriSubscriptionSrc).toContain("body.message");
    expect(subscriptionModalSrc).toContain("getErrorMessage(e)");
  });

  it("keeps the workspace available and prompts only after a paid AI denial", () => {
    expect(appSrc).not.toContain("isSubscriptionGateRequired");
    expect(appSrc).not.toContain("isSubscriptionGateVisible");
    expect(appSrc).not.toContain("required={");
    expect(appSrc).toContain(
      'window.addEventListener("subscription:free-tier-required", onFreeTier)',
    );
    expect(appSrc).toContain(
      "const onFreeTier = () => setShowSubscriptionModal(true)",
    );
    expect(appSrc).toContain("billingVisible && !isSuperAdmin && showSubscriptionModal && (");
    expect(appSrc).not.toContain("await resolveStartupSubscriptionAccess()");
    expect(appSrc).toContain("initialStatus={subscriptionStatus}");
    expect(subscriptionModalSrc).toContain("if (initialStatus) {");
    expect(subscriptionModalSrc).toContain("onClick={onClose}");
    expect(subscriptionModalSrc).toContain(
      'aria-label="Close subscription prompt"',
    );
    expect(subscriptionModalSrc).toContain(
      "rest of your workspace remain available",
    );
  });

  it("does not turn a startup connection failure into a free-tier denial", () => {
    const startupCheckStart = appSrc.indexOf(
      "const billingKey",
    );
    const startupCheckEnd = appSrc.indexOf(
      "const handleSubscriptionStatusChange",
      startupCheckStart,
    );
    const startupCheck = appSrc.slice(startupCheckStart, startupCheckEnd);
    const browserStatusStart = platformSrc.indexOf(
      'case "get_subscription_status"',
    );
    const browserStatusEnd = platformSrc.indexOf(
      'case "open_subscription_checkout"',
      browserStatusStart,
    );
    const browserStatus = platformSrc.slice(
      browserStatusStart,
      browserStatusEnd,
    );

    expect(startupCheck).toContain("retry: 3");
    expect(startupCheck).toContain('subscriptionStatus.status !== "sponsored"');
    expect(startupCheck).not.toContain('status: "free_tier"');
    expect(browserStatus).toContain("throw new Error");
    expect(browserStatus).not.toContain('status: "free_tier"');
    expect(subscriptionModalSrc).toContain("Could not verify your access");
    expect(subscriptionModalSrc).not.toContain("const fallbackStatus");
  });

  it("never gates a confirmed super admin", () => {
    expect(appSrc).toContain("billingVisible && !isSuperAdmin && showSubscriptionModal && (");
    expect(appSrc).toContain("adminRetryDelaysMs");
  });

  it("offers free-tier users Pro without implying their workspace is locked", () => {
    expect(subscriptionModalSrc).toContain("function SubscribeView(");
    expect(subscriptionModalSrc).toContain("Upgrade to Ida Pro");
    expect(subscriptionModalSrc).toContain("AI features require Pro");
    expect(subscriptionModalSrc).not.toContain("Resubscribe to Ida");
  });
});
