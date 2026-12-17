use anyhow::Result;
use serde::{Deserialize, Serialize};
use tracing::{debug, error};

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct SubscriptionStatus {
    pub is_active: bool,
    pub customer_id: Option<String>,
    pub subscription_id: Option<String>,
    pub plan_name: Option<String>,
    pub status: String,
    pub trial_end: Option<i64>,
    pub current_period_end: Option<i64>,
    pub cancel_at_period_end: bool,
    #[serde(default)]
    pub trial_eligible: bool,
    #[serde(default)]
    pub is_beta: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct CheckoutSessionResponse {
    pub checkout_url: String,
    pub session_id: String,
    /// Retained for compatibility. Always false because Ida grants the account trial.
    #[serde(default)]
    pub includes_trial: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct PortalSessionResponse {
    pub portal_url: String,
}

#[derive(Debug, Deserialize)]
struct SubscriptionApiError {
    message: Option<String>,
}

async fn subscription_api_error(response: reqwest::Response, action: &str) -> anyhow::Error {
    let status = response.status();
    let raw = response.text().await.unwrap_or_default();
    let message = serde_json::from_str::<SubscriptionApiError>(&raw)
        .ok()
        .and_then(|body| body.message)
        .filter(|message| !message.trim().is_empty())
        .unwrap_or_else(|| {
            if raw.trim().is_empty() {
                format!("Request failed with status {status}")
            } else {
                raw
            }
        });

    error!(%status, %message, "Subscription API request failed");
    anyhow::anyhow!("{action}: {message}")
}

pub(crate) fn workspace_headers(workspace: Option<&str>) -> reqwest::header::HeaderMap {
    let mut headers = reqwest::header::HeaderMap::new();
    if let Some(id) = workspace.and_then(|id| reqwest::header::HeaderValue::from_str(id).ok()) {
        headers.insert("x-ida-workspace-id", id);
    }
    headers
}

fn server_base_url() -> String {
    std::env::var("IDA_SERVER_URL")
        .or_else(|_| std::env::var("PROXY_URL"))
        .unwrap_or_else(|_| env!("IDA_SERVER_URL").to_string())
}

/// Create a Stripe Checkout session for the $50/month paid upgrade. The account's
/// 14-day no-card trial is managed by Ida and is never duplicated in Stripe.
pub async fn get_checkout_session(
    access_token: String,
    workspace: Option<&str>,
) -> Result<CheckoutSessionResponse> {
    let base = server_base_url();
    debug!("Creating Stripe checkout session via sync server");

    let client = reqwest::Client::new();
    let response = client
        .post(format!("{}/api/subscription/subscription/checkout", base))
        .headers(workspace_headers(workspace))
        .header("Authorization", format!("Bearer {}", access_token))
        .header("Content-Type", "application/json")
        .body("{}")
        .send()
        .await?;

    if !response.status().is_success() {
        return Err(subscription_api_error(response, "Could not open checkout").await);
    }

    let result: CheckoutSessionResponse = response.json().await?;
    debug!(
        "Checkout session created: {} (includes_trial={})",
        result.session_id, result.includes_trial
    );
    Ok(result)
}

/// Create a Stripe Billing Portal session for the authenticated user. Returns the URL
/// to open in a browser tab for card management, invoice history, or cancellation.
pub async fn get_portal_session(
    access_token: String,
    workspace: Option<&str>,
) -> Result<PortalSessionResponse> {
    let base = server_base_url();
    debug!("Creating Stripe billing portal session via sync server");

    let client = reqwest::Client::new();
    let response = client
        .post(format!("{}/api/subscription/subscription/portal", base))
        .headers(workspace_headers(workspace))
        .header("Authorization", format!("Bearer {}", access_token))
        .header("Content-Type", "application/json")
        .body("{}")
        .send()
        .await?;

    if !response.status().is_success() {
        return Err(subscription_api_error(response, "Could not open billing portal").await);
    }

    let result: PortalSessionResponse = response.json().await?;
    debug!("Portal session created");
    Ok(result)
}
