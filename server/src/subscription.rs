use axum::{
    extract::{Query, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::{get, post},
    Json, Router,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tracing::{debug, error, info, warn};
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::auth::{AuthError, AuthState, AuthenticatedUser};

#[derive(Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub struct SubscriptionStatus {
    pub is_active: bool,
    pub customer_id: Option<String>,
    pub subscription_id: Option<String>,
    pub plan_name: Option<String>,
    pub status: String, // "active", "trialing", "beta", "past_due", "canceled", "incomplete", "expired", etc.
    pub trial_end: Option<i64>,
    pub current_period_end: Option<i64>,
    pub cancel_at_period_end: bool,
    /// Retained for older clients. Account trials are granted by Ida, not Stripe,
    /// so Checkout never includes another trial.
    pub trial_eligible: bool,
    // Beta tester access (no trial/subscription UI shown)
    #[serde(default)]
    pub is_beta: bool,
}

impl SubscriptionStatus {
    fn sponsored() -> Self {
        Self {
            is_active: true,
            status: "sponsored".into(),
            customer_id: None,
            subscription_id: None,
            plan_name: None,
            trial_end: None,
            current_period_end: None,
            cancel_at_period_end: false,
            trial_eligible: false,
            is_beta: false,
        }
    }
}

#[derive(Debug, Deserialize)]
struct CreateCheckoutSessionRequest {
    success_url: Option<String>,
    cancel_url: Option<String>,
}

#[derive(Debug, Serialize)]
struct CreateCheckoutSessionResponse {
    checkout_url: String,
    session_id: String,
    /// Retained for older clients. Always false because Checkout begins paid access.
    includes_trial: bool,
}

#[derive(Debug, Deserialize)]
struct CreatePortalSessionRequest {
    return_url: Option<String>,
}

#[derive(Debug, Serialize)]
struct CreatePortalSessionResponse {
    portal_url: String,
}

#[derive(Debug, Deserialize)]
struct ConfirmCheckoutSessionQuery {
    session_id: String,
}

#[derive(Debug, Serialize)]
struct ErrorResponse {
    error: String,
    message: String,
}

impl IntoResponse for ErrorResponse {
    fn into_response(self) -> Response {
        let status = if matches!(self.error.as_str(), "billing_unavailable" | "forbidden") {
            StatusCode::FORBIDDEN
        } else {
            StatusCode::INTERNAL_SERVER_ERROR
        };
        (status, Json(self)).into_response()
    }
}

/// Check if email is in the allowlist (bypasses trial/subscription)
pub fn is_allowlisted_email(email: &str) -> bool {
    if let Ok(allowlist) = std::env::var("ALLOWLISTED_EMAILS") {
        let email_lower = email.to_lowercase();
        allowlist
            .split(',')
            .map(|e| e.trim().to_lowercase())
            .any(|allowed| allowed == email_lower)
    } else {
        false
    }
}

pub(crate) fn sponsored_workspace_id() -> Option<String> {
    std::env::var("SPONSORED_WORKSPACE_ID")
        .ok()
        .filter(|id| !id.is_empty())
}

pub(crate) async fn sponsored_workspace_members(
    db: &crate::db::CloudDB,
    emails: &[&str],
) -> Result<Vec<String>, sqlx::Error> {
    let Some(id) = sponsored_workspace_id() else {
        return Ok(Vec::new());
    };
    sqlx::query_scalar(include_str!("db/sponsored_workspace_members.sql"))
        .bind(id)
        .bind(emails)
        .fetch_all(db.get_pool())
        .await
}

pub(crate) async fn is_sponsored_member(
    db: &crate::db::CloudDB,
    email: &str,
) -> Result<bool, sqlx::Error> {
    Ok(!sponsored_workspace_members(db, &[email]).await?.is_empty())
}

/// Workspace clients send an immutable ID. A payment link without workspace
/// context must also check sponsorship before issuing a hosted Stripe session.
async fn sponsored_access(
    state: &AuthState,
    user: &AuthenticatedUser,
    headers: &HeaderMap,
) -> Result<bool, AuthError> {
    let Some(sponsor) = sponsored_workspace_id() else {
        return Ok(false);
    };
    let workspace = headers
        .get("x-ida-workspace-id")
        .map(|id| id.to_str().unwrap_or(""));
    let member = is_sponsored_member(&state.db, &user.email)
        .await
        .map_err(sponsorship_lookup_error)?;
    if workspace == Some(sponsor.as_str()) && !member {
        return Err(AuthError {
            error: "forbidden".into(),
            message: "Workspace access required".into(),
        });
    }
    if !member {
        return Ok(false);
    }
    if let Some(other) = workspace.filter(|id| *id != sponsor) {
        if !state
            .db
            .can_read_vault(other, &user.email, &user.org_ids)
            .await
            .map_err(sponsorship_lookup_error)?
        {
            return Err(AuthError {
                error: "forbidden".into(),
                message: "Workspace access required".into(),
            });
        }
        return Ok(false);
    }
    Ok(true)
}

pub(crate) fn sponsorship_lookup_error(error: impl std::fmt::Display) -> AuthError {
    error!(%error, "Cannot verify workspace sponsorship");
    AuthError {
        error: "db_error".into(),
        message: "Could not verify workspace access".into(),
    }
}

async fn require_billing_available(
    state: &AuthState,
    user: &AuthenticatedUser,
    headers: &HeaderMap,
) -> Result<(), ErrorResponse> {
    if sponsored_access(state, user, headers)
        .await
        .map_err(|e| ErrorResponse {
            error: e.error,
            message: e.message,
        })?
    {
        return Err(ErrorResponse {
            error: "billing_unavailable".into(),
            message: "Billing is unavailable for this workspace".into(),
        });
    }
    Ok(())
}

fn normalize_webapp_base_url(configured: Option<&str>, fallback: &str) -> String {
    configured
        .map(str::trim)
        .filter(|value| {
            url::Url::parse(value).ok().is_some_and(|url| {
                matches!(url.scheme(), "http" | "https") && url.host_str().is_some()
            })
        })
        .unwrap_or(fallback)
        .trim_end_matches('/')
        .to_string()
}

fn webapp_base_url() -> String {
    let configured = std::env::var("WEBAPP_URL")
        .or_else(|_| std::env::var("PUBLIC_URL"))
        .ok();
    let fallback = if cfg!(debug_assertions) {
        "http://localhost:5173"
    } else {
        "http://localhost:5173"
    };
    normalize_webapp_base_url(configured.as_deref(), fallback)
}

fn checkout_return_urls(base: &str, workspace: Option<&str>) -> (String, String) {
    let success = format!("{base}/subscription/success?session_id={{CHECKOUT_SESSION_ID}}");
    let cancel = format!("{base}/subscription/canceled");
    match workspace {
        Some(id) => {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("workspace_id", id)
                .finish();
            (format!("{success}&{query}"), format!("{cancel}?{query}"))
        }
        None => (success, cancel),
    }
}

/// Get the current user's subscription status
#[utoipa::path(
    get,
    path = "/subscription",
    operation_id = "product_get_billing_subscription",
    summary = "Get subscription",
    responses((status = 200, description = "Success", body = SubscriptionStatus))
)]
async fn get_subscription(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
) -> Result<Json<SubscriptionStatus>, AuthError> {
    info!(email = %user.email, "Fetching subscription status");
    if sponsored_access(&state, &user, &headers).await? {
        return Ok(Json(SubscriptionStatus::sponsored()));
    }

    // Check if user has beta access (no trial/subscription UI shown)
    let is_beta = state
        .db
        .has_valid_beta_access(&user.email)
        .await
        .unwrap_or(false);
    info!(email = %user.email, is_beta = %is_beta, "Beta access check result");
    if is_beta {
        info!(email = %user.email, "User has beta access");
        return Ok(Json(SubscriptionStatus {
            is_active: true,
            customer_id: None,
            subscription_id: None,
            plan_name: Some("Beta Tester".to_string()),
            status: "beta".to_string(),
            trial_end: None,
            current_period_end: None,
            cancel_at_period_end: false,
            trial_eligible: false,
            is_beta: true,
        }));
    }

    // Allowlisted users are treated as beta users everywhere in the product.
    if is_allowlisted_email(&user.email) {
        info!(email = %user.email, "User is allowlisted, granting beta access");
        return Ok(Json(SubscriptionStatus {
            is_active: true,
            customer_id: None,
            subscription_id: None,
            plan_name: Some("Beta Tester".to_string()),
            status: "beta".to_string(),
            trial_end: None,
            current_period_end: None,
            cancel_at_period_end: false,
            trial_eligible: false,
            is_beta: true,
        }));
    }

    // First, check for Stripe subscription (paid)
    let customer_id = state
        .db
        .get_customer_id(&user.email)
        .await
        .map_err(|e| AuthError {
            error: "database_error".to_string(),
            message: format!("Failed to get customer ID: {}", e),
        })?;

    // A live Stripe subscription takes precedence over the account's initial trial.
    if let Some(ref cid) = customer_id {
        match fetch_stripe_subscription(cid).await {
            Ok(stripe_status) => {
                if stripe_status.is_active {
                    return Ok(Json(stripe_status));
                }
            }
            Err(e) => {
                error!(error = %e, "Failed to fetch Stripe subscription; checking Ida entitlement");
            }
        }
    }

    // Every newly-created user gets one 14-day, no-card trial from their account
    // creation timestamp. This entitlement is independent of Stripe Checkout.
    let account = state
        .db
        .get_user_by_email(&user.email)
        .await
        .map_err(|e| AuthError {
            error: "database_error".to_string(),
            message: format!("Failed to get account entitlement: {e}"),
        })?;
    if let Some(account) = account {
        let now = Utc::now().timestamp();
        if account.access_source == "trial"
            && account.access_status == "trialing"
            && account
                .access_expires_at
                .is_some_and(|expires_at| expires_at > now)
        {
            return Ok(Json(SubscriptionStatus {
                is_active: true,
                customer_id,
                subscription_id: None,
                plan_name: Some("Ida Trial".to_string()),
                status: "trialing".to_string(),
                trial_end: account.access_expires_at,
                current_period_end: None,
                cancel_at_period_end: false,
                trial_eligible: false,
                is_beta: false,
            }));
        }
    }

    // No active entitlement: the app remains usable, while AI features are gated.
    Ok(Json(SubscriptionStatus {
        is_active: false,
        customer_id,
        subscription_id: None,
        plan_name: None,
        status: "free_tier".to_string(),
        trial_end: None,
        current_period_end: None,
        cancel_at_period_end: false,
        trial_eligible: false,
        is_beta: false,
    }))
}

/// Create a new Stripe checkout session.
///
/// New users already receive a 14-day no-card trial from Ida. Checkout therefore
/// starts the $50/month paid subscription immediately and never grants a second trial.
async fn create_checkout_session(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(req): Json<CreateCheckoutSessionRequest>,
) -> Result<Json<CreateCheckoutSessionResponse>, ErrorResponse> {
    require_billing_available(&state, &user, &headers).await?;
    debug!(email = %user.email, "Creating checkout session");

    let stripe_key = std::env::var("STRIPE_SECRET_KEY").map_err(|_| {
        error!("STRIPE_SECRET_KEY is missing; checkout is unavailable");
        ErrorResponse {
            error: "configuration_error".to_string(),
            message: "Stripe checkout is not configured".to_string(),
        }
    })?;

    let price_id = std::env::var("STRIPE_PRICE_ID").map_err(|_| {
        error!("STRIPE_PRICE_ID is missing; checkout is unavailable");
        ErrorResponse {
            error: "configuration_error".to_string(),
            message: "Stripe checkout price is not configured".to_string(),
        }
    })?;

    let customer_id = state.db.get_customer_id(&user.email).await.ok().flatten();

    let includes_trial = false;

    let (default_success_url, default_cancel_url) = checkout_return_urls(
        &webapp_base_url(),
        headers
            .get("x-ida-workspace-id")
            .and_then(|id| id.to_str().ok()),
    );
    let success_url = req.success_url.as_deref().unwrap_or(&default_success_url);
    let cancel_url = req.cancel_url.as_deref().unwrap_or(&default_cancel_url);

    let mut params: Vec<(&str, &str)> = vec![
        ("mode", "subscription"),
        ("line_items[0][price]", &price_id),
        ("line_items[0][quantity]", "1"),
        ("success_url", success_url),
        ("cancel_url", cancel_url),
        ("client_reference_id", &user.email),
        // The Ida trial is no-card and never auto-renews. Checkout is an explicit
        // upgrade to paid access, so Stripe collects a payment method here.
        ("payment_method_collection", "always"),
        ("allow_promotion_codes", "true"),
    ];

    if let Some(cid) = customer_id.as_ref() {
        params.push(("customer", cid));
    } else {
        params.push(("customer_email", &user.email));
    }

    let client = reqwest::Client::new();
    let response = client
        .post("https://api.stripe.com/v1/checkout/sessions")
        .header("Authorization", format!("Bearer {}", stripe_key))
        .form(&params)
        .send()
        .await
        .map_err(|e| ErrorResponse {
            error: "stripe_request_failed".to_string(),
            message: format!("Failed to create checkout session: {}", e),
        })?;

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        error!(error = %error_text, "Stripe API error");
        return Err(ErrorResponse {
            error: "stripe_error".to_string(),
            message: "Failed to create checkout session".to_string(),
        });
    }

    let session: serde_json::Value = response.json().await.map_err(|e| ErrorResponse {
        error: "parse_error".to_string(),
        message: format!("Failed to parse Stripe response: {}", e),
    })?;

    let session_id = session["id"].as_str().ok_or_else(|| ErrorResponse {
        error: "invalid_response".to_string(),
        message: "No session ID in response".to_string(),
    })?;

    let checkout_url = session["url"].as_str().ok_or_else(|| ErrorResponse {
        error: "invalid_response".to_string(),
        message: "No checkout URL in response".to_string(),
    })?;

    Ok(Json(CreateCheckoutSessionResponse {
        checkout_url: checkout_url.to_string(),
        session_id: session_id.to_string(),
        includes_trial,
    }))
}

/// Confirm a completed Checkout Session for the signed-in user.
///
/// The browser return URL is user-controlled, so the success UI must not trust the
/// `session_id` query parameter on its own. This endpoint retrieves the session
/// directly from Stripe, verifies ownership, links the Stripe customer, and applies
/// the latest subscription state before returning success.
async fn confirm_checkout_session(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Query(query): Query<ConfirmCheckoutSessionQuery>,
) -> Result<Json<SubscriptionStatus>, ErrorResponse> {
    require_billing_available(&state, &user, &headers).await?;
    let session_id = query.session_id.trim();
    if !session_id.starts_with("cs_")
        || !session_id
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_')
    {
        return Err(ErrorResponse {
            error: "invalid_session".to_string(),
            message: "Invalid Checkout Session ID".to_string(),
        });
    }

    let stripe_key = std::env::var("STRIPE_SECRET_KEY").map_err(|_| ErrorResponse {
        error: "configuration_error".to_string(),
        message: "Stripe not configured".to_string(),
    })?;

    let response = reqwest::Client::new()
        .get(format!(
            "https://api.stripe.com/v1/checkout/sessions/{session_id}"
        ))
        .header("Authorization", format!("Bearer {stripe_key}"))
        .send()
        .await
        .map_err(|e| ErrorResponse {
            error: "stripe_request_failed".to_string(),
            message: format!("Failed to confirm Checkout Session: {e}"),
        })?;

    if !response.status().is_success() {
        let status = response.status();
        let error_text = response.text().await.unwrap_or_default();
        warn!(%status, error = %error_text, "Stripe Checkout confirmation failed");
        return Err(ErrorResponse {
            error: "checkout_confirmation_failed".to_string(),
            message: "Could not confirm this Checkout Session".to_string(),
        });
    }

    let session: serde_json::Value = response.json().await.map_err(|e| ErrorResponse {
        error: "parse_error".to_string(),
        message: format!("Failed to parse Checkout Session: {e}"),
    })?;

    if session["status"].as_str() != Some("complete") {
        return Err(ErrorResponse {
            error: "checkout_incomplete".to_string(),
            message: "Checkout is not complete".to_string(),
        });
    }

    let checkout_email = session["client_reference_id"]
        .as_str()
        .or_else(|| session["customer_details"]["email"].as_str())
        .unwrap_or_default()
        .trim();
    if checkout_email.is_empty() || !checkout_email.eq_ignore_ascii_case(&user.email) {
        warn!(
            authenticated_email = %user.email,
            checkout_email,
            "Rejected Checkout Session owned by another user"
        );
        return Err(ErrorResponse {
            error: "checkout_owner_mismatch".to_string(),
            message: "This Checkout Session belongs to another account".to_string(),
        });
    }

    let customer_id = session["customer"].as_str().ok_or_else(|| ErrorResponse {
        error: "invalid_response".to_string(),
        message: "Checkout Session has no Stripe customer".to_string(),
    })?;

    state
        .db
        .upsert_stripe_customer(&user.email, customer_id)
        .await
        .map_err(|e| ErrorResponse {
            error: "database_error".to_string(),
            message: format!("Failed to link Stripe customer: {e}"),
        })?;

    let subscription = fetch_stripe_subscription(customer_id)
        .await
        .map_err(|e| ErrorResponse {
            error: "subscription_lookup_failed".to_string(),
            message: format!("Failed to load the new subscription: {e}"),
        })?;

    if !subscription.is_active {
        return Err(ErrorResponse {
            error: "subscription_pending".to_string(),
            message: "Your subscription is still being activated. Try again in a moment."
                .to_string(),
        });
    }

    state
        .db
        .apply_stripe_subscription(
            &user.email,
            &subscription.status,
            subscription.current_period_end,
            subscription.trial_end,
        )
        .await
        .map_err(|e| ErrorResponse {
            error: "database_error".to_string(),
            message: format!("Failed to apply subscription access: {e}"),
        })?;
    crate::proxy::invalidate_access_cache(&user.email);

    info!(
        email = %user.email,
        customer_id,
        status = %subscription.status,
        "Confirmed Checkout Session and applied subscription"
    );

    Ok(Json(subscription))
}

/// Create a Stripe Billing Portal session so the user can manage their card,
/// view invoices, or cancel. Returns the portal URL to redirect to.
async fn create_portal_session(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    headers: HeaderMap,
    Json(req): Json<CreatePortalSessionRequest>,
) -> Result<Json<CreatePortalSessionResponse>, ErrorResponse> {
    require_billing_available(&state, &user, &headers).await?;
    debug!(email = %user.email, "Creating customer portal session");

    let stripe_key = std::env::var("STRIPE_SECRET_KEY").map_err(|_| ErrorResponse {
        error: "configuration_error".to_string(),
        message: "Stripe not configured".to_string(),
    })?;

    let customer_id = state
        .db
        .get_customer_id(&user.email)
        .await
        .map_err(|e| ErrorResponse {
            error: "database_error".to_string(),
            message: format!("Failed to look up customer: {}", e),
        })?
        .ok_or_else(|| ErrorResponse {
            error: "no_customer".to_string(),
            message:
                "No Stripe customer on file. Start a subscription before opening the billing portal."
                    .to_string(),
        })?;

    let default_return_url = webapp_base_url();
    let return_url = req.return_url.as_deref().unwrap_or(&default_return_url);

    let params = vec![
        ("customer", customer_id.as_str()),
        ("return_url", return_url),
    ];

    let client = reqwest::Client::new();
    let response = client
        .post("https://api.stripe.com/v1/billing_portal/sessions")
        .header("Authorization", format!("Bearer {}", stripe_key))
        .form(&params)
        .send()
        .await
        .map_err(|e| ErrorResponse {
            error: "stripe_request_failed".to_string(),
            message: format!("Failed to create portal session: {}", e),
        })?;

    if !response.status().is_success() {
        let error_text = response.text().await.unwrap_or_default();
        error!(error = %error_text, "Stripe portal API error");
        return Err(ErrorResponse {
            error: "stripe_error".to_string(),
            message: "Failed to create billing portal session".to_string(),
        });
    }

    let session: serde_json::Value = response.json().await.map_err(|e| ErrorResponse {
        error: "parse_error".to_string(),
        message: format!("Failed to parse Stripe response: {}", e),
    })?;

    let portal_url = session["url"]
        .as_str()
        .ok_or_else(|| ErrorResponse {
            error: "invalid_response".to_string(),
            message: "No portal URL in response".to_string(),
        })?
        .to_string();

    Ok(Json(CreatePortalSessionResponse { portal_url }))
}

/// Fetch subscription status from Stripe
pub async fn fetch_stripe_subscription(
    customer_id: &str,
) -> Result<SubscriptionStatus, anyhow::Error> {
    let stripe_key = std::env::var("STRIPE_SECRET_KEY")?;
    let client = reqwest::Client::new();

    // Get customer's subscriptions
    let response = client
        .get(format!(
            "https://api.stripe.com/v1/subscriptions?customer={}&status=all&limit=100",
            customer_id
        ))
        .header("Authorization", format!("Bearer {}", stripe_key))
        .send()
        .await?;

    if !response.status().is_success() {
        anyhow::bail!("Stripe API returned error: {}", response.status());
    }

    let data: serde_json::Value = response.json().await?;
    let subscriptions = data["data"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Invalid response format from Stripe"))?;

    // If no subscriptions, user is inactive
    if subscriptions.is_empty() {
        return Ok(SubscriptionStatus {
            is_active: false,
            customer_id: Some(customer_id.to_string()),
            subscription_id: None,
            plan_name: None,
            status: "inactive".to_string(),
            trial_end: None,
            current_period_end: None,
            cancel_at_period_end: false,
            trial_eligible: false,
            is_beta: false,
        });
    }

    let sub = subscriptions
        .iter()
        .find(|subscription| matches!(subscription["status"].as_str(), Some("active" | "trialing")))
        .unwrap_or(&subscriptions[0]);
    let status = sub["status"].as_str().unwrap_or("unknown");
    let is_active = matches!(status, "active" | "trialing");

    Ok(SubscriptionStatus {
        is_active,
        customer_id: Some(customer_id.to_string()),
        subscription_id: sub["id"].as_str().map(String::from),
        plan_name: Some("Ida".to_string()),
        status: status.to_string(),
        trial_end: sub["trial_end"].as_i64(),
        current_period_end: sub["current_period_end"].as_i64(),
        cancel_at_period_end: sub["cancel_at_period_end"].as_bool().unwrap_or(false),
        trial_eligible: false,
        is_beta: false,
    })
}

/// Create subscription router
pub fn subscription_router() -> Router<Arc<AuthState>> {
    product_router().route("/webhook", post(crate::stripe_webhooks::stripe_webhook))
}

pub fn product_router() -> Router<Arc<AuthState>> {
    Router::from(public_api_router())
        .route("/subscription/checkout", post(create_checkout_session))
        .route(
            "/subscription/checkout/confirm",
            get(confirm_checkout_session),
        )
        .route("/subscription/portal", post(create_portal_session))
}

/// Agents can inspect entitlement; hosted payment flows belong to the app.
pub fn public_api_router() -> OpenApiRouter<Arc<AuthState>> {
    OpenApiRouter::new().routes(routes!(get_subscription))
}

#[cfg(test)]
mod tests {
    use super::{checkout_return_urls, normalize_webapp_base_url};

    #[test]
    fn checkout_return_preserves_workspace_and_stripe_session_placeholder() {
        let (success, cancel) = checkout_return_urls("https://app.example", Some("other/team"));
        assert_eq!(success, "https://app.example/subscription/success?session_id={CHECKOUT_SESSION_ID}&workspace_id=other%2Fteam");
        assert_eq!(
            cancel,
            "https://app.example/subscription/canceled?workspace_id=other%2Fteam"
        );
    }

    #[test]
    fn checkout_redirect_base_requires_an_absolute_http_url() {
        let fallback = "http://localhost:5173";
        assert_eq!(normalize_webapp_base_url(Some("/"), fallback), fallback);
        assert_eq!(
            normalize_webapp_base_url(Some("not-a-url"), fallback),
            fallback
        );
        assert_eq!(
            normalize_webapp_base_url(Some("https://app.example.com/"), fallback),
            "https://app.example.com"
        );
    }
}
