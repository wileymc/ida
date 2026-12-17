use axum::{
    extract::{Path, State},
    http::StatusCode,
    response::Html,
    routing::{get, post},
    Json, Router,
};
use lettre::{
    message::header::ContentType, transport::smtp::authentication::Credentials, AsyncSmtpTransport,
    AsyncTransport, Message, Tokio1Executor,
};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;
use utoipa_axum::{router::OpenApiRouter, routes};
use uuid::Uuid;

use crate::admin::check_super_admin;
use crate::analytics::Analytics;
use crate::auth::{AuthState, AuthenticatedUser};
use crate::db::{
    AccountCommentEmailPayload, CloudDB, EmailNotificationDelivery, EmailNotificationPreferences,
    TaskAssignmentEmailPayload,
};

#[derive(Debug, Deserialize)]
pub struct SendDownloadLinkRequest {
    email: String,
}

#[derive(Debug, Deserialize)]
pub struct SendBetaInviteRequest {
    email: String,
    expires_in_days: Option<i64>,
    custom_message: Option<String>,
    custom_subject: Option<String>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct SendOrgInviteRequest {
    email: String,
    org_id: String,
    #[serde(default)]
    can_write: bool,
    #[serde(default)]
    can_admin: bool,
    custom_message: Option<String>,
    custom_subject: Option<String>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct SendDownloadLinkResponse {
    success: bool,
    message: String,
}

const PAYMENT_CAMPAIGN_ID: &str = "payment-conversion";

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct PaymentCampaignContent {
    pub subject: String,
    pub preview_text: String,
    pub headline: String,
    pub body: String,
    pub cta_label: String,
    pub cta_url: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PaymentCampaignRun {
    pub id: Uuid,
    pub status: String,
    pub recipient_count: i32,
    pub sent_count: i32,
    pub failed_count: i32,
    pub created_by: String,
    pub created_at: i64,
    pub completed_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PaymentCampaignRecipient {
    pub email: String,
    pub name: String,
    pub workspace_name: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct PaymentCampaignManagerResponse {
    pub campaign: PaymentCampaignContent,
    pub eligible_recipient_count: usize,
    pub suppressed_recipient_count: usize,
    pub recipients: Vec<PaymentCampaignRecipient>,
    pub history: Vec<PaymentCampaignRun>,
    pub updated_at: Option<i64>,
    pub updated_by: Option<String>,
}

#[derive(Debug, Deserialize)]
pub struct PaymentCampaignTestRequest {
    pub email: String,
    pub campaign: PaymentCampaignContent,
}

#[derive(Debug, Deserialize)]
pub struct PaymentCampaignLaunchRequest {
    pub campaign: PaymentCampaignContent,
    #[serde(default)]
    pub selected_recipient_emails: Option<Vec<String>>,
}

#[derive(Debug, Serialize)]
pub struct PaymentCampaignActionResponse {
    pub success: bool,
    pub message: String,
    pub run: Option<PaymentCampaignRun>,
}

pub fn email_router() -> Router<Arc<AuthState>> {
    Router::from(public_api_router())
        .route("/send-download-link", post(send_download_link))
        .route("/send-beta-invite", post(send_beta_invite))
        .route(
            "/admin/payment-campaign",
            get(get_payment_campaign).put(save_payment_campaign),
        )
        .route(
            "/admin/payment-campaign/test",
            post(send_payment_campaign_test),
        )
        .route(
            "/admin/payment-campaign/launch",
            post(launch_payment_campaign),
        )
        .route(
            "/marketing/unsubscribe/{token}",
            get(show_marketing_unsubscribe).post(confirm_marketing_unsubscribe),
        )
}

/// Customer-facing email operations; campaign and browser flows stay in the app.
pub fn public_api_router() -> OpenApiRouter<Arc<AuthState>> {
    OpenApiRouter::new()
        .routes(routes!(
            get_notification_preferences,
            update_notification_preferences
        ))
        .routes(routes!(send_org_invite))
}

#[utoipa::path(
    get,
    path = "/notification-preferences",
    operation_id = "product_get_email_notification_preferences",
    summary = "Get notification preferences",
    responses((status = 200, description = "Success", body = EmailNotificationPreferences))
)]
async fn get_notification_preferences(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<EmailNotificationPreferences>, StatusCode> {
    state
        .db
        .get_email_notification_preferences(&user.email)
        .await
        .map(Json)
        .map_err(|error| {
            tracing::error!(error = %error, email = %user.email, "Failed to load email notification preferences");
            StatusCode::INTERNAL_SERVER_ERROR
        })
}

#[utoipa::path(
    put,
    path = "/notification-preferences",
    operation_id = "product_put_email_notification_preferences",
    summary = "Update notification preferences",
    request_body = EmailNotificationPreferences,
    responses((status = 200, description = "Success", body = EmailNotificationPreferences))
)]
async fn update_notification_preferences(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(preferences): Json<EmailNotificationPreferences>,
) -> Result<Json<EmailNotificationPreferences>, StatusCode> {
    state
        .db
        .upsert_email_notification_preferences(&user.email, &preferences)
        .await
        .map(Json)
        .map_err(|error| {
            tracing::error!(error = %error, email = %user.email, "Failed to update email notification preferences");
            StatusCode::INTERNAL_SERVER_ERROR
        })
}

fn notifications_enabled() -> bool {
    std::env::var("EMAIL_NOTIFICATIONS_ENABLED")
        .ok()
        .map(|value| {
            matches!(
                value.trim().to_ascii_lowercase().as_str(),
                "1" | "true" | "yes"
            )
        })
        .unwrap_or_else(|| {
            std::env::var("ENVIRONMENT")
                .map(|value| value.eq_ignore_ascii_case("production"))
                .unwrap_or(false)
        })
}

fn html_escape(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}

fn access_request_notification_recipient() -> Result<String, String> {
    std::env::var("ACCESS_REQUEST_NOTIFICATION_EMAIL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            "Configure ACCESS_REQUEST_NOTIFICATION_EMAIL to receive requests".to_string()
        })
}

fn default_payment_campaign() -> PaymentCampaignContent {
    PaymentCampaignContent {
        subject: "Your Ida access has ended".to_string(),
        preview_text: "Your workspace is still here—choose a plan to keep going.".to_string(),
        headline: "Pick up where you left off".to_string(),
        body: "Your access to Ida has ended, but your {{workspace_name}} workspace and everything in it are still here. Choose a plan to keep using your meetings, notes, accounts, tasks, and AI workflows.".to_string(),
        cta_label: "Choose a plan".to_string(),
        cta_url: public_app_url(),
    }
}

fn validate_payment_campaign(
    campaign: &PaymentCampaignContent,
) -> Result<PaymentCampaignContent, String> {
    let normalized = PaymentCampaignContent {
        subject: campaign.subject.trim().to_string(),
        preview_text: campaign.preview_text.trim().to_string(),
        headline: campaign.headline.trim().to_string(),
        body: campaign.body.trim().to_string(),
        cta_label: campaign.cta_label.trim().to_string(),
        cta_url: campaign.cta_url.trim().to_string(),
    };
    let required = [
        ("Subject", normalized.subject.as_str(), 160usize),
        ("Preview text", normalized.preview_text.as_str(), 240usize),
        ("Headline", normalized.headline.as_str(), 160usize),
        ("Body", normalized.body.as_str(), 2_000usize),
        ("Button label", normalized.cta_label.as_str(), 80usize),
        ("Button URL", normalized.cta_url.as_str(), 500usize),
    ];
    for (label, value, max_len) in required {
        if value.is_empty() {
            return Err(format!("{label} is required"));
        }
        if value.chars().count() > max_len {
            return Err(format!("{label} is too long"));
        }
    }
    let url = url::Url::parse(&normalized.cta_url)
        .map_err(|_| "Button URL must be a valid URL".to_string())?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Button URL must use http or https".to_string());
    }
    Ok(normalized)
}

fn campaign_api_error(status: StatusCode, message: impl Into<String>) -> (StatusCode, String) {
    (status, message.into())
}

async fn require_campaign_admin(
    user: &AuthenticatedUser,
    state: &Arc<AuthState>,
) -> Result<(), (StatusCode, String)> {
    check_super_admin(user, &state.db)
        .await
        .map_err(|_| campaign_api_error(StatusCode::FORBIDDEN, "Super admin access required"))
}

async fn load_payment_campaign(
    state: &Arc<AuthState>,
) -> Result<(PaymentCampaignContent, Option<i64>, Option<String>), (StatusCode, String)> {
    let row = sqlx::query_as::<_, (String, String, String, String, String, String, i64, String)>(
        "SELECT subject, preview_text, headline, body, cta_label, cta_url, updated_at, updated_by
         FROM email_campaigns WHERE id = $1",
    )
    .bind(PAYMENT_CAMPAIGN_ID)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "Failed to load payment campaign");
        campaign_api_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to load campaign")
    })?;
    Ok(match row {
        Some((
            subject,
            preview_text,
            headline,
            body,
            cta_label,
            cta_url,
            updated_at,
            updated_by,
        )) => (
            PaymentCampaignContent {
                subject,
                preview_text,
                headline,
                body,
                cta_label,
                cta_url,
            },
            Some(updated_at),
            Some(updated_by),
        ),
        None => (default_payment_campaign(), None, None),
    })
}

async fn persist_payment_campaign(
    state: &Arc<AuthState>,
    campaign: &PaymentCampaignContent,
    actor_email: &str,
) -> Result<i64, (StatusCode, String)> {
    let now = chrono::Utc::now().timestamp();
    sqlx::query(
        "INSERT INTO email_campaigns
         (id, subject, preview_text, headline, body, cta_label, cta_url, updated_by, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         ON CONFLICT (id) DO UPDATE SET
            subject = EXCLUDED.subject,
            preview_text = EXCLUDED.preview_text,
            headline = EXCLUDED.headline,
            body = EXCLUDED.body,
            cta_label = EXCLUDED.cta_label,
            cta_url = EXCLUDED.cta_url,
            updated_by = EXCLUDED.updated_by,
            updated_at = EXCLUDED.updated_at",
    )
    .bind(PAYMENT_CAMPAIGN_ID)
    .bind(&campaign.subject)
    .bind(&campaign.preview_text)
    .bind(&campaign.headline)
    .bind(&campaign.body)
    .bind(&campaign.cta_label)
    .bind(&campaign.cta_url)
    .bind(actor_email)
    .bind(now)
    .execute(state.db.get_pool())
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "Failed to save payment campaign");
        campaign_api_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to save campaign")
    })?;
    Ok(now)
}

async fn payment_campaign_recipients(
    state: &Arc<AuthState>,
) -> Result<Vec<PaymentCampaignRecipient>, (StatusCode, String)> {
    let now = chrono::Utc::now().timestamp();
    let rows = sqlx::query_as::<_, (String, String, Option<String>)>(
        "SELECT LOWER(u.email),
                COALESCE(NULLIF(BTRIM(u.name), ''), SPLIT_PART(u.email, '@', 1)),
                recipient_workspace.name
         FROM users u
         LEFT JOIN email_notification_preferences p ON LOWER(p.email) = LOWER(u.email)
         LEFT JOIN marketing_email_contacts m ON LOWER(m.email) = LOWER(u.email)
         LEFT JOIN LATERAL (
           SELECT v.name
           FROM vaults v
           WHERE v.deleted_at IS NULL
             AND (
               LOWER(v.owner_email) = LOWER(u.email)
               OR EXISTS (
                 SELECT 1
                 FROM vault_members vm
                 WHERE vm.vault_id = v.vault_id
                   AND LOWER(vm.email) = LOWER(u.email)
                   AND (vm.can_read = true OR vm.can_write = true OR vm.can_admin = true)
               )
             )
           ORDER BY v.updated_at DESC, v.created_at DESC, v.vault_id
           LIMIT 1
         ) recipient_workspace ON true
         WHERE u.blocked = false
           AND u.is_super_admin = false
           AND u.last_login_at IS NOT NULL
           AND POSITION('@' IN u.email) > 1
           AND COALESCE(p.enabled, true) = true
           AND m.opted_out_at IS NULL
           AND NOT (
            (u.access_source IN ('beta', 'comp')
               AND u.access_status = 'active'
               AND (u.access_expires_at IS NULL OR u.access_expires_at > $1))
             OR
            (u.access_source IN ('trial', 'paid')
               AND u.access_status IN ('active', 'trialing')
               AND u.access_expires_at IS NOT NULL
               AND u.access_expires_at > $1)
           )
         ORDER BY u.last_login_at DESC",
    )
    .bind(now)
    .fetch_all(state.db.get_pool())
    .await
    .map_err(payment_campaign_lookup_error)?;

    let emails: Vec<_> = rows.iter().map(|(email, _, _)| email.as_str()).collect();
    let sponsored: HashSet<_> =
        crate::subscription::sponsored_workspace_members(&state.db, &emails)
            .await
            .map_err(payment_campaign_lookup_error)?
            .into_iter()
            .collect();
    Ok(rows
        .into_iter()
        .filter(|(email, _, _)| {
            !sponsored.contains(email) && !crate::subscription::is_allowlisted_email(email)
        })
        .map(|(email, name, workspace_name)| PaymentCampaignRecipient {
            email,
            name,
            workspace_name,
        })
        .collect())
}

fn payment_campaign_lookup_error(error: sqlx::Error) -> (StatusCode, String) {
    tracing::error!(%error, "Failed to select payment campaign recipients");
    campaign_api_error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Failed to load recipients",
    )
}

fn retain_selected_payment_campaign_recipients(
    recipients: &mut Vec<PaymentCampaignRecipient>,
    selected_recipient_emails: Option<&[String]>,
) {
    let Some(selected_recipient_emails) = selected_recipient_emails else {
        return;
    };
    let selected_recipient_emails = selected_recipient_emails
        .iter()
        .map(|email| email.trim().to_lowercase())
        .collect::<HashSet<_>>();
    recipients.retain(|recipient| selected_recipient_emails.contains(&recipient.email));
}

async fn payment_campaign_history(
    state: &Arc<AuthState>,
) -> Result<Vec<PaymentCampaignRun>, (StatusCode, String)> {
    let rows = sqlx::query_as::<_, (Uuid, String, i32, i32, i32, String, i64, Option<i64>)>(
        "SELECT id, status, recipient_count, sent_count, failed_count, created_by, created_at, completed_at
         FROM email_campaign_runs WHERE campaign_id = $1
         ORDER BY created_at DESC LIMIT 10",
    )
    .bind(PAYMENT_CAMPAIGN_ID)
    .fetch_all(state.db.get_pool())
    .await
    .map_err(|error| {
        tracing::error!(error = %error, "Failed to load payment campaign history");
        campaign_api_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to load campaign history")
    })?;
    Ok(rows
        .into_iter()
        .map(
            |(
                id,
                status,
                recipient_count,
                sent_count,
                failed_count,
                created_by,
                created_at,
                completed_at,
            )| PaymentCampaignRun {
                id,
                status,
                recipient_count,
                sent_count,
                failed_count,
                created_by,
                created_at,
                completed_at,
            },
        )
        .collect())
}

fn public_app_url() -> String {
    std::env::var("PUBLIC_URL")
        .or_else(|_| std::env::var("WEBAPP_URL"))
        .unwrap_or_else(|_| "http://localhost:5173".to_string())
        .trim_end_matches('/')
        .to_string()
}

fn first_name(name: &str) -> &str {
    name.split_whitespace().next().unwrap_or("there")
}

fn merge_payment_campaign_copy(value: &str, workspace_name: Option<&str>) -> String {
    let workspace_name = workspace_name
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or("Ida");
    value.replace("{{workspace_name}}", workspace_name)
}

fn render_payment_campaign_email(
    campaign: &PaymentCampaignContent,
    recipient_name: &str,
    workspace_name: Option<&str>,
    unsubscribe_url: &str,
) -> RenderedEmail {
    let app_home = html_escape(&public_app_url());
    let subject_text = merge_payment_campaign_copy(&campaign.subject, workspace_name);
    let preview_text_value = merge_payment_campaign_copy(&campaign.preview_text, workspace_name);
    let headline_text = merge_payment_campaign_copy(&campaign.headline, workspace_name);
    let body_text = merge_payment_campaign_copy(&campaign.body, workspace_name);
    let cta_label_text = merge_payment_campaign_copy(&campaign.cta_label, workspace_name);
    let greeting_name = html_escape(first_name(recipient_name));
    let headline = html_escape(&headline_text);
    let body_html = html_escape(&body_text).replace('\n', "<br>");
    let cta_label = html_escape(&cta_label_text);
    let cta_url = html_escape(&campaign.cta_url);
    let preview_text = html_escape(&preview_text_value);
    let unsubscribe_url_html = html_escape(unsubscribe_url);
    let text = format!(
        "Hi {name},\n\n{headline}\n\n{body}\n\n{cta}: {url}\n\nYou received this email because you have an Ida account. Unsubscribe: {unsubscribe}",
        name = first_name(recipient_name),
        headline = headline_text,
        body = body_text,
        cta = cta_label_text,
        url = campaign.cta_url,
        unsubscribe = unsubscribe_url,
    );
    let html = format!(
        r#"<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>{subject}</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;margin:0;padding:0;background:#070707;color:#f5f5f5;">
  <div style="display:none;max-height:0;overflow:hidden;opacity:0;">{preview_text}</div>
  <div style="max-width:560px;margin:0 auto;padding:44px 20px 36px;">
    <div style="margin-bottom:42px;"><a href="{app_home}" style="display:inline-block;text-decoration:none;color:#fff;"><img src="{app_home}/ida-full-no-bg-white.png" alt="" width="24" height="24" style="display:inline-block;width:24px;height:24px;margin-right:10px;border:0;vertical-align:middle;"><span style="display:inline-block;font-size:17px;letter-spacing:.1em;font-weight:600;color:rgba(255,255,255,.94);vertical-align:middle;">IDA</span></a></div>
    <p style="font-size:14px;line-height:1.6;color:rgba(255,255,255,.58);margin:0 0 16px;">Hi {greeting_name},</p>
    <h1 style="font-size:38px;line-height:1.08;font-weight:620;letter-spacing:-.035em;margin:0 0 18px;color:#fff;">{headline}</h1>
    <p style="font-size:17px;line-height:1.65;color:rgba(255,255,255,.7);margin:0 0 30px;">{body_html}</p>
    <div style="margin:0 0 38px;"><a href="{cta_url}" style="display:inline-block;background:#f4f4f3;color:#131313;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600;font-size:14px;">{cta_label}</a></div>
    <div style="border-top:1px solid rgba(255,255,255,.09);padding-top:20px;">
      <p style="font-size:11px;line-height:1.6;color:rgba(255,255,255,.34);margin:0;">You received this email because you have an Ida account. <a href="{unsubscribe_url_html}" style="color:rgba(255,255,255,.58);text-decoration:underline;">Unsubscribe</a>.</p>
    </div>
  </div>
</body>
</html>"#,
        subject = html_escape(&subject_text),
    );
    RenderedEmail {
        subject: subject_text,
        text,
        html,
    }
}

async fn get_or_create_unsubscribe_token(
    state: &Arc<AuthState>,
    email: &str,
) -> Result<Uuid, String> {
    sqlx::query_scalar::<_, Uuid>(
        "INSERT INTO marketing_email_contacts (email, unsubscribe_token)
         VALUES (LOWER($1), $2)
         ON CONFLICT (email) DO UPDATE SET email = EXCLUDED.email
         RETURNING unsubscribe_token",
    )
    .bind(email)
    .bind(Uuid::new_v4())
    .fetch_one(state.db.get_pool())
    .await
    .map_err(|error| format!("failed to create unsubscribe token: {error}"))
}

async fn get_payment_campaign(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<PaymentCampaignManagerResponse>, (StatusCode, String)> {
    require_campaign_admin(&user, &state).await?;
    let ((campaign, updated_at, updated_by), recipients, history, total_users) = tokio::try_join!(
        load_payment_campaign(&state),
        payment_campaign_recipients(&state),
        payment_campaign_history(&state),
        async {
            state.db.get_user_count().await.map_err(|error| {
                tracing::error!(error = %error, "Failed to count campaign suppressions");
                campaign_api_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to count users")
            })
        },
    )?;
    Ok(Json(PaymentCampaignManagerResponse {
        campaign,
        eligible_recipient_count: recipients.len(),
        suppressed_recipient_count: (total_users.max(0) as usize).saturating_sub(recipients.len()),
        recipients,
        history,
        updated_at,
        updated_by,
    }))
}

async fn save_payment_campaign(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(campaign): Json<PaymentCampaignContent>,
) -> Result<Json<PaymentCampaignActionResponse>, (StatusCode, String)> {
    require_campaign_admin(&user, &state).await?;
    let campaign = validate_payment_campaign(&campaign)
        .map_err(|message| campaign_api_error(StatusCode::BAD_REQUEST, message))?;
    persist_payment_campaign(&state, &campaign, &user.email).await?;
    Ok(Json(PaymentCampaignActionResponse {
        success: true,
        message: "Campaign draft saved".to_string(),
        run: None,
    }))
}

async fn send_payment_campaign_test(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<PaymentCampaignTestRequest>,
) -> Result<Json<PaymentCampaignActionResponse>, (StatusCode, String)> {
    require_campaign_admin(&user, &state).await?;
    let email = request.email.trim().to_lowercase();
    if !email.contains('@') || !email.contains('.') {
        return Err(campaign_api_error(
            StatusCode::BAD_REQUEST,
            "Enter a valid test email",
        ));
    }
    if crate::subscription::is_sponsored_member(&state.db, &email)
        .await
        .map_err(payment_campaign_lookup_error)?
    {
        return Err(campaign_api_error(
            StatusCode::FORBIDDEN,
            "This recipient is excluded from payment campaigns",
        ));
    }
    let campaign = validate_payment_campaign(&request.campaign)
        .map_err(|message| campaign_api_error(StatusCode::BAD_REQUEST, message))?;
    let preview_unsubscribe = format!("{}/settings", public_app_url());
    send_transactional_email(
        &email,
        render_payment_campaign_email(
            &campaign,
            "there",
            Some("Sample Workspace"),
            &preview_unsubscribe,
        ),
    )
    .await
    .map_err(|error| campaign_api_error(StatusCode::BAD_GATEWAY, error))?;
    Ok(Json(PaymentCampaignActionResponse {
        success: true,
        message: format!("Test email sent to {email}"),
        run: None,
    }))
}

async fn launch_payment_campaign(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<PaymentCampaignLaunchRequest>,
) -> Result<Json<PaymentCampaignActionResponse>, (StatusCode, String)> {
    require_campaign_admin(&user, &state).await?;
    let campaign = validate_payment_campaign(&request.campaign)
        .map_err(|message| campaign_api_error(StatusCode::BAD_REQUEST, message))?;
    persist_payment_campaign(&state, &campaign, &user.email).await?;
    let mut recipients = payment_campaign_recipients(&state).await?;
    retain_selected_payment_campaign_recipients(
        &mut recipients,
        request.selected_recipient_emails.as_deref(),
    );
    if recipients.is_empty() {
        return Err(campaign_api_error(
            StatusCode::BAD_REQUEST,
            "No selected eligible recipients",
        ));
    }

    let run = PaymentCampaignRun {
        id: Uuid::new_v4(),
        status: "sending".to_string(),
        recipient_count: recipients.len() as i32,
        sent_count: 0,
        failed_count: 0,
        created_by: user.email.clone(),
        created_at: chrono::Utc::now().timestamp(),
        completed_at: None,
    };
    sqlx::query(
        "INSERT INTO email_campaign_runs
         (id, campaign_id, status, recipient_count, sent_count, failed_count, created_by, created_at)
         VALUES ($1, $2, 'sending', $3, 0, 0, $4, $5)",
    )
    .bind(run.id)
    .bind(PAYMENT_CAMPAIGN_ID)
    .bind(run.recipient_count)
    .bind(&run.created_by)
    .bind(run.created_at)
    .execute(state.db.get_pool())
    .await
    .map_err(|error| {
        if error.to_string().contains("idx_email_campaign_one_active_run") {
            campaign_api_error(StatusCode::CONFLICT, "A campaign send is already in progress")
        } else {
            tracing::error!(error = %error, "Failed to create payment campaign run");
            campaign_api_error(StatusCode::INTERNAL_SERVER_ERROR, "Failed to launch campaign")
        }
    })?;

    let background_state = state.clone();
    let background_campaign = campaign.clone();
    let run_id = run.id;
    tokio::spawn(async move {
        let mut sent_count = 0i32;
        let mut failed_count = 0i32;
        for recipient in recipients {
            let PaymentCampaignRecipient {
                email,
                name,
                workspace_name,
            } = recipient;
            let result: Result<bool, String> = async {
                if crate::subscription::is_sponsored_member(&background_state.db, &email)
                    .await
                    .map_err(|e| format!("Could not verify payment campaign eligibility: {e}"))?
                {
                    return Ok(false);
                }
                let token = get_or_create_unsubscribe_token(&background_state, &email).await?;
                let unsubscribe_url = format!(
                    "{}/api/email/marketing/unsubscribe/{}",
                    public_app_url(),
                    token
                );
                send_transactional_email(
                    &email,
                    render_payment_campaign_email(
                        &background_campaign,
                        &name,
                        workspace_name.as_deref(),
                        &unsubscribe_url,
                    ),
                )
                .await?;
                Ok(true)
            }
            .await;
            let (status, error, sent_at) = match result {
                Ok(false) => ("suppressed", None, None),
                Ok(true) => {
                    sent_count += 1;
                    ("sent", None, Some(chrono::Utc::now().timestamp()))
                }
                Err(error) => {
                    failed_count += 1;
                    tracing::warn!(recipient = %email, error = %error, "Payment campaign delivery failed");
                    ("failed", Some(error), None)
                }
            };
            if let Err(error) = sqlx::query(
                "INSERT INTO email_campaign_deliveries
                 (run_id, recipient_email, status, error, sent_at)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(run_id)
            .bind(&email)
            .bind(status)
            .bind(error)
            .bind(sent_at)
            .execute(background_state.db.get_pool())
            .await
            {
                tracing::error!(error = %error, recipient = %email, "Failed to record campaign delivery");
            }
            let _ = sqlx::query(
                "UPDATE email_campaign_runs SET sent_count = $2, failed_count = $3 WHERE id = $1",
            )
            .bind(run_id)
            .bind(sent_count)
            .bind(failed_count)
            .execute(background_state.db.get_pool())
            .await;
        }
        let completed_at = chrono::Utc::now().timestamp();
        let status = if failed_count > 0 {
            "completed_with_errors"
        } else {
            "completed"
        };
        if let Err(error) = sqlx::query(
            "UPDATE email_campaign_runs
             SET status = $2, sent_count = $3, failed_count = $4, completed_at = $5
             WHERE id = $1",
        )
        .bind(run_id)
        .bind(status)
        .bind(sent_count)
        .bind(failed_count)
        .bind(completed_at)
        .execute(background_state.db.get_pool())
        .await
        {
            tracing::error!(error = %error, %run_id, "Failed to finalize payment campaign run");
        }
    });

    Ok(Json(PaymentCampaignActionResponse {
        success: true,
        message: format!(
            "Campaign launched to {} eligible users",
            run.recipient_count
        ),
        run: Some(run),
    }))
}

async fn show_marketing_unsubscribe(
    State(state): State<Arc<AuthState>>,
    Path(token): Path<Uuid>,
) -> Result<Html<String>, StatusCode> {
    let exists = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS(SELECT 1 FROM marketing_email_contacts WHERE unsubscribe_token = $1)",
    )
    .bind(token)
    .fetch_one(state.db.get_pool())
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if !exists {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(Html(format!(
        r#"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Unsubscribe from Ida</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#080808;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:440px;padding:36px;text-align:center"><h1 style="font-size:28px">Unsubscribe from Ida emails?</h1><p style="color:#aaa;line-height:1.6">You’ll stop receiving product and payment emails. Essential account and security messages may still be sent.</p><form method="post" action="/api/email/marketing/unsubscribe/{token}"><button style="border:0;border-radius:9px;padding:12px 18px;font-weight:650;cursor:pointer">Confirm unsubscribe</button></form></main></body></html>"#
    )))
}

async fn confirm_marketing_unsubscribe(
    State(state): State<Arc<AuthState>>,
    Path(token): Path<Uuid>,
) -> Result<Html<String>, StatusCode> {
    let result = sqlx::query(
        "UPDATE marketing_email_contacts SET opted_out_at = $2 WHERE unsubscribe_token = $1",
    )
    .bind(token)
    .bind(chrono::Utc::now().timestamp())
    .execute(state.db.get_pool())
    .await
    .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
    if result.rows_affected() == 0 {
        return Err(StatusCode::NOT_FOUND);
    }
    Ok(Html(
        r#"<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Unsubscribed</title></head><body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;background:#080808;color:#fff;display:grid;place-items:center;min-height:100vh;margin:0"><main style="max-width:440px;padding:36px;text-align:center"><h1 style="font-size:28px">You’re unsubscribed</h1><p style="color:#aaa;line-height:1.6">You won’t receive future product or payment emails from Ida.</p></main></body></html>"#.to_string(),
    ))
}

fn webapp_task_url(payload: &TaskAssignmentEmailPayload) -> String {
    let base = std::env::var("WEBAPP_URL")
        .or_else(|_| std::env::var("PUBLIC_URL"))
        .unwrap_or_else(|_| "http://localhost:5173".to_string());
    let mut url = match url::Url::parse(base.trim_end_matches('/')) {
        Ok(value) => value,
        Err(_) => url::Url::parse("http://localhost:5173").expect("static URL must parse"),
    };
    if let Ok(mut segments) = url.path_segments_mut() {
        segments.pop_if_empty();
        segments.push(&payload.vault_slug);
        segments.push("tasks");
        segments.push(&payload.task_id);
    }
    url.to_string()
}

fn webapp_account_url(payload: &AccountCommentEmailPayload) -> String {
    let base = std::env::var("WEBAPP_URL")
        .or_else(|_| std::env::var("PUBLIC_URL"))
        .unwrap_or_else(|_| "http://localhost:5173".to_string());
    let mut url = match url::Url::parse(base.trim_end_matches('/')) {
        Ok(value) => value,
        Err(_) => url::Url::parse("http://localhost:5173").expect("static URL must parse"),
    };
    if let Ok(mut segments) = url.path_segments_mut() {
        segments.pop_if_empty();
        segments.push(&payload.vault_slug);
        segments.push("accounts");
        segments.push(&payload.account_slug);
    }
    url.to_string()
}

fn webapp_notification_settings_url(vault_slug: &str) -> String {
    let base = std::env::var("WEBAPP_URL")
        .or_else(|_| std::env::var("PUBLIC_URL"))
        .unwrap_or_else(|_| "http://localhost:5173".to_string());
    let mut url = match url::Url::parse(base.trim_end_matches('/')) {
        Ok(value) => value,
        Err(_) => url::Url::parse("http://localhost:5173").expect("static URL must parse"),
    };
    if let Ok(mut segments) = url.path_segments_mut() {
        segments.pop_if_empty();
        segments.push(vault_slug);
        segments.push("settings");
        segments.push("notifications");
    }
    url.to_string()
}

fn excerpt(value: &str, max_chars: usize) -> String {
    let trimmed = value.trim();
    let mut chars = trimmed.chars();
    let excerpt: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{excerpt}…")
    } else {
        excerpt
    }
}

fn primary_account_domain(value: Option<&str>) -> Option<String> {
    let raw = value?.split(',').next()?.trim();
    if raw.is_empty() {
        return None;
    }
    let without_scheme = raw
        .strip_prefix("https://")
        .or_else(|| raw.strip_prefix("http://"))
        .unwrap_or(raw);
    let domain = without_scheme
        .split('/')
        .next()
        .unwrap_or_default()
        .trim()
        .trim_start_matches("www.");
    (!domain.is_empty()).then(|| domain.to_string())
}

fn account_identity_html(account_name: &str, account_domain: Option<&str>) -> String {
    let account_name = html_escape(account_name);
    let domain = primary_account_domain(account_domain);
    let initial = account_name
        .chars()
        .find(|character| character.is_alphanumeric())
        .map(|character| character.to_uppercase().to_string())
        .unwrap_or_else(|| "A".to_string());
    let logo = if let Some(domain) = domain
        .as_deref()
        .filter(|_| std::env::var("ENABLE_REMOTE_FAVICONS").as_deref() == Ok("true"))
    {
        let mut url = url::Url::parse("https://www.google.com/s2/favicons")
            .expect("static favicon URL must parse");
        url.query_pairs_mut()
            .append_pair("domain", domain)
            .append_pair("sz", "128");
        format!(
            r#"<img src="{}" alt="{}" width="32" height="32" style="display:block; width:32px; height:32px; border-radius:7px; color:#111; font-size:13px; font-weight:700; text-align:center; line-height:32px;">"#,
            html_escape(url.as_str()),
            initial,
        )
    } else {
        format!(
            r#"<span style="display:block; width:32px; line-height:32px; text-align:center; color:#111; font-size:14px; font-weight:700;">{initial}</span>"#
        )
    };
    let domain_html = domain
        .as_deref()
        .map(|domain| {
            format!(
                r#"<div style="font-size:12px; line-height:1.4; color:rgba(255,255,255,0.42); margin-top:2px;">{}</div>"#,
                html_escape(domain)
            )
        })
        .unwrap_or_default();

    format!(
        r#"<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;">
  <tr>
    <td width="32" valign="middle" style="width:32px; background:#fff; border-radius:8px; overflow:hidden;">{logo}</td>
    <td valign="middle" style="padding-left:10px;"><div style="font-size:14px; line-height:1.3; font-weight:600; color:#fff;">{account_name}</div>{domain_html}</td>
  </tr>
</table>"#
    )
}

struct RenderedEmail {
    subject: String,
    text: String,
    html: String,
}

fn render_access_request_notification_email(
    lead_email: &str,
    how_can_we_help: Option<&str>,
) -> RenderedEmail {
    let app_home = html_escape(&public_app_url());
    let help_text = how_can_we_help
        .map(str::trim)
        .filter(|message| !message.is_empty())
        .unwrap_or("No message provided");
    let lead_email_html = html_escape(lead_email);
    let help_html = html_escape(help_text).replace('\n', "<br>");

    RenderedEmail {
        subject: "New Ida website lead".to_string(),
        text: format!(
            "New Ida website lead\n\nEmail: {lead_email}\n\nHow can we help?\n{help_text}\n\nThe lead is also available in Ida Admin > Users."
        ),
        html: format!(
            r#"<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>New Ida website lead</title></head>
<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;margin:0;padding:0;background:#070707;color:#f5f5f5;">
  <div style="max-width:560px;margin:0 auto;padding:44px 20px 36px;">
    <div style="margin-bottom:36px;"><a href="{app_home}" style="display:inline-block;text-decoration:none;color:#fff;"><img src="{app_home}/ida-full-no-bg-white.png" alt="" width="24" height="24" style="display:inline-block;width:24px;height:24px;margin-right:10px;border:0;vertical-align:middle;"><span style="display:inline-block;font-size:17px;letter-spacing:.1em;font-weight:600;color:rgba(255,255,255,.94);vertical-align:middle;">IDA</span></a></div>
    <p style="font-size:11px;font-weight:600;letter-spacing:.18em;text-transform:uppercase;color:rgba(255,255,255,.38);margin:0 0 14px;">Website lead</p>
    <h1 style="font-size:30px;line-height:1.12;font-weight:620;letter-spacing:-.03em;margin:0 0 28px;color:#fff;">Someone wants to talk.</h1>
    <div style="border:1px solid rgba(255,255,255,.1);border-radius:14px;padding:20px;background:rgba(255,255,255,.035);margin-bottom:24px;">
      <p style="font-size:11px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:rgba(255,255,255,.38);margin:0 0 7px;">Email</p>
      <p style="font-size:16px;line-height:1.5;color:#fff;margin:0 0 22px;">{lead_email_html}</p>
      <p style="font-size:11px;font-weight:600;letter-spacing:.12em;text-transform:uppercase;color:rgba(255,255,255,.38);margin:0 0 7px;">How can we help?</p>
      <p style="font-size:15px;line-height:1.65;color:rgba(255,255,255,.78);margin:0;">{help_html}</p>
    </div>
    <p style="font-size:12px;line-height:1.6;color:rgba(255,255,255,.38);margin:0;">This lead is also available in Ida Admin &gt; Users.</p>
  </div>
</body>
</html>"#
        ),
    }
}

pub async fn send_access_request_notification(
    lead_email: &str,
    how_can_we_help: Option<&str>,
) -> Result<(), String> {
    send_transactional_email(
        &access_request_notification_recipient()?,
        render_access_request_notification_email(lead_email, how_can_we_help),
    )
    .await
}

fn render_task_assignment_email(payload: &TaskAssignmentEmailPayload) -> RenderedEmail {
    let app_home = html_escape(&public_app_url());
    let task_url = webapp_task_url(payload);
    let settings_url = webapp_notification_settings_url(&payload.vault_slug);
    let actor_name = html_escape(&payload.actor_name);
    let task_title = html_escape(&payload.task_title);
    let vault_name = html_escape(&payload.vault_name);
    let account_identity = payload
        .account_name
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .map(|value| account_identity_html(value, payload.account_domain.as_deref()))
        .unwrap_or_default();
    let account_section = if account_identity.is_empty() {
        String::new()
    } else {
        format!(r#"<div style="margin:0 0 14px;">{account_identity}</div>"#)
    };
    let task_content_style = if account_identity.is_empty() {
        ""
    } else {
        "border-top:1px solid rgba(255,255,255,0.07); padding-top:14px;"
    };
    let due_date_html = payload
        .due_date
        .as_deref()
        .filter(|value| !value.trim().is_empty())
        .map(|value| {
            format!(
                r#"<p style="font-size:12px; line-height:1.4; color:rgba(255,255,255,0.44); margin:7px 0 0;">Due {}</p>"#,
                html_escape(value)
            )
        })
        .unwrap_or_default();
    let context_text = [
        payload
            .account_name
            .as_ref()
            .map(|value| format!("Account: {value}")),
        payload
            .due_date
            .as_ref()
            .map(|value| format!("Due: {value}")),
    ]
    .into_iter()
    .flatten()
    .collect::<Vec<_>>()
    .join("\n");
    let context_text = if context_text.is_empty() {
        String::new()
    } else {
        format!("\n{context_text}")
    };

    let subject = format!("{} assigned you a task in Ida", payload.actor_name);
    let text = format!(
        "You were assigned a task\n\n{} assigned you to:\n{}{}\n\nOpen task: {}\n\nWorkspace: {}\n\nYou received this transactional email because you were assigned to this task in Ida.\nManage email preferences: {}",
        payload.actor_name,
        payload.task_title,
        context_text,
        task_url,
        payload.vault_name,
        settings_url,
    );
    let html = format!(
        r#"<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 0; background: #060606; color: rgba(255,255,255,0.9);">
  <div style="max-width: 560px; margin: 0 auto; padding: 40px 20px;">
    <div style="margin-bottom: 32px;">
      <a href="{app_home}" style="text-decoration: none; display: inline-flex; align-items: center;">
        <img src="{app_home}/ida.svg" alt="Ida" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="display: inline-block; margin-left: 10px; font-size: 17px; text-transform: uppercase; letter-spacing: 0.1em; font-weight: 600; color: rgba(255,255,255,0.94); vertical-align: middle;">Ida</span>
      </a>
    </div>
    <h1 style="font-size: 30px; line-height: 1.1; font-weight: 600; letter-spacing: -0.03em; margin: 0 0 12px; color: #fff;">You were assigned a task</h1>
    <p style="font-size: 15px; line-height: 1.6; color: rgba(255,255,255,0.7); margin: 0 0 22px;"><strong style="color:#fff;">{actor_name}</strong> assigned you a task in <strong style="color:#fff;">{vault_name}</strong>.</p>
    <div style="background:rgba(255,255,255,0.025); border:1px solid rgba(255,255,255,0.09); border-radius:12px; padding:16px; margin:0 0 22px;">
      {account_section}
      <div style="{task_content_style}">
        <p style="font-size:16px; line-height:1.4; font-weight:600; letter-spacing:-0.01em; color:#fff; margin:0;">{task_title}</p>
        {due_date_html}
      </div>
    </div>
    <div style="margin:0 0 26px;"><a href="{task_url}" style="display:inline-block; background:#fff; color:#000; text-decoration:none; padding:11px 16px; border-radius:8px; font-weight:600; font-size:14px;">Open task in Ida</a></div>
    <div style="border-top: 1px solid rgba(255,255,255,0.08); padding-top: 18px;">
      <p style="font-size: 11px; line-height: 1.5; color: rgba(255,255,255,0.32); margin: 0;">You received this transactional email because you were assigned to this task in Ida. <a href="{settings_url}" style="color: rgba(255,255,255,0.58); text-decoration: underline;">Manage email preferences</a>.</p>
    </div>
  </div>
</body>
</html>"#,
    );
    RenderedEmail {
        subject,
        text,
        html,
    }
}

fn render_account_comment_email(payload: &AccountCommentEmailPayload) -> RenderedEmail {
    let app_home = html_escape(&public_app_url());
    let account_url = webapp_account_url(payload);
    let settings_url = webapp_notification_settings_url(&payload.vault_slug);
    let actor_name = html_escape(&payload.actor_name);
    let account_name = html_escape(&payload.account_name);
    let vault_name = html_escape(&payload.vault_name);
    let comment_excerpt = excerpt(&payload.comment_content, 600);
    let comment_html = html_escape(&comment_excerpt).replace('\n', "<br>");
    let account_identity =
        account_identity_html(&payload.account_name, payload.account_domain.as_deref());
    let subject = format!(
        "{} commented on {} in Ida",
        payload.actor_name, payload.account_name
    );
    let text = format!(
        "New comment on {}\n\n{} commented:\n\n{}\n\nOpen account: {}\n\nWorkspace: {}\n\nYou received this email because you are assigned to this account in Ida.\nManage email preferences: {}",
        payload.account_name,
        payload.actor_name,
        comment_excerpt,
        account_url,
        payload.vault_name,
        settings_url,
    );
    let html = format!(
        r#"<!DOCTYPE html>
<html>
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"></head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 0; background: #060606; color: rgba(255,255,255,0.9);">
  <div style="max-width: 560px; margin: 0 auto; padding: 40px 20px;">
    <div style="margin-bottom: 32px;">
      <a href="{app_home}" style="text-decoration: none; display: inline-flex; align-items: center;">
        <img src="{app_home}/ida.svg" alt="Ida" width="24" height="24" style="display: inline-block; vertical-align: middle;">
        <span style="display: inline-block; margin-left: 10px; font-size: 17px; text-transform: uppercase; letter-spacing: 0.1em; font-weight: 600; color: rgba(255,255,255,0.94); vertical-align: middle;">Ida</span>
      </a>
    </div>
    <h1 style="font-size: 30px; line-height: 1.1; font-weight: 600; letter-spacing: -0.03em; margin: 0 0 12px; color: #fff;">New account comment</h1>
    <p style="font-size: 15px; line-height: 1.6; color: rgba(255,255,255,0.7); margin: 0 0 22px;"><strong style="color:#fff;">{actor_name}</strong> commented on <strong style="color:#fff;">{account_name}</strong> in {vault_name}.</p>
    <div style="background:rgba(255,255,255,0.025); border:1px solid rgba(255,255,255,0.09); border-radius:12px; padding:16px; margin:0 0 22px;">
      <div style="margin:0 0 14px;">{account_identity}</div>
      <div style="border-top:1px solid rgba(255,255,255,0.07); padding-top:14px;">
        <p style="font-size:15px; line-height:1.65; color:rgba(255,255,255,0.84); margin:0;">{comment_html}</p>
      </div>
    </div>
    <div style="margin:0 0 26px;"><a href="{account_url}" style="display:inline-block; background:#fff; color:#000; text-decoration:none; padding:11px 16px; border-radius:8px; font-weight:600; font-size:14px;">Open account in Ida</a></div>
    <div style="border-top: 1px solid rgba(255,255,255,0.08); padding-top: 18px;">
      <p style="font-size: 11px; line-height: 1.5; color: rgba(255,255,255,0.32); margin: 0;">You received this email because you are assigned to this account in Ida. <a href="{settings_url}" style="color: rgba(255,255,255,0.58); text-decoration: underline;">Manage email preferences</a>.</p>
    </div>
  </div>
</body>
</html>"#,
    );
    RenderedEmail {
        subject,
        text,
        html,
    }
}

async fn send_transactional_email(
    recipient_email: &str,
    rendered: RenderedEmail,
) -> Result<(), String> {
    let smtp_host = std::env::var("SMTP_HOST").unwrap_or_else(|_| "smtp.resend.com".to_string());
    let smtp_user = std::env::var("SMTP_USER").map_err(|_| "SMTP_USER is not configured")?;
    let smtp_pass = std::env::var("SMTP_PASS").map_err(|_| "SMTP_PASS is not configured")?;
    let from_email =
        std::env::var("SMTP_FROM").unwrap_or_else(|_| "Ida <hello@example.org>".to_string());
    let message = Message::builder()
        .from(
            from_email
                .parse()
                .map_err(|error| format!("invalid sender: {error}"))?,
        )
        .to(recipient_email
            .parse()
            .map_err(|error| format!("invalid recipient: {error}"))?)
        .subject(rendered.subject)
        .multipart(
            lettre::message::MultiPart::alternative()
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(ContentType::TEXT_PLAIN)
                        .body(rendered.text),
                )
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(ContentType::TEXT_HTML)
                        .body(rendered.html),
                ),
        )
        .map_err(|error| format!("failed to build email: {error}"))?;
    let credentials = Credentials::new(smtp_user, smtp_pass);
    let mailer = AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp_host)
        .map_err(|error| format!("failed to configure SMTP: {error}"))?
        .credentials(credentials)
        .build();
    mailer
        .send(message)
        .await
        .map(|_| ())
        .map_err(|error| format!("SMTP delivery failed: {error}"))
}

async fn deliver_notification(delivery: &EmailNotificationDelivery) -> Result<(), String> {
    match delivery.notification_type.as_str() {
        "task_assigned" => {
            let payload: TaskAssignmentEmailPayload =
                serde_json::from_value(delivery.payload.clone())
                    .map_err(|error| format!("invalid task assignment payload: {error}"))?;
            send_transactional_email(
                &delivery.recipient_email,
                render_task_assignment_email(&payload),
            )
            .await
        }
        "account_comment" => {
            let payload: AccountCommentEmailPayload =
                serde_json::from_value(delivery.payload.clone())
                    .map_err(|error| format!("invalid account comment payload: {error}"))?;
            send_transactional_email(
                &delivery.recipient_email,
                render_account_comment_email(&payload),
            )
            .await
        }
        other => Err(format!("unsupported notification type: {other}")),
    }
}

async fn process_notification_batch(db: &CloudDB) {
    let deliveries = match db.claim_pending_email_notifications(25).await {
        Ok(value) => value,
        Err(error) => {
            tracing::warn!(error = %error, "Failed to claim email notifications");
            return;
        }
    };
    for delivery in deliveries {
        match db.is_email_notification_enabled(&delivery).await {
            Ok(false) => {
                if let Err(error) = db
                    .mark_email_notification_skipped(&delivery.event_key)
                    .await
                {
                    tracing::warn!(error = %error, event_key = %delivery.event_key, "Failed to mark notification skipped");
                }
                continue;
            }
            Err(error) => {
                tracing::warn!(error = %error, event_key = %delivery.event_key, "Failed to load notification preference");
                if let Err(db_error) = db
                    .mark_email_notification_failed(
                        &delivery.event_key,
                        delivery.attempts,
                        &error.to_string(),
                    )
                    .await
                {
                    tracing::warn!(error = %db_error, event_key = %delivery.event_key, "Failed to schedule notification retry");
                }
                continue;
            }
            Ok(true) => {}
        }
        match deliver_notification(&delivery).await {
            Ok(()) => {
                if let Err(error) = db.mark_email_notification_sent(&delivery.event_key).await {
                    tracing::warn!(error = %error, event_key = %delivery.event_key, "Failed to mark notification sent");
                } else {
                    tracing::info!(event_key = %delivery.event_key, notification_type = %delivery.notification_type, "Transactional email sent");
                }
            }
            Err(error) => {
                tracing::warn!(error = %error, event_key = %delivery.event_key, attempt = delivery.attempts, "Transactional email failed");
                if let Err(db_error) = db
                    .mark_email_notification_failed(&delivery.event_key, delivery.attempts, &error)
                    .await
                {
                    tracing::warn!(error = %db_error, event_key = %delivery.event_key, "Failed to schedule notification retry");
                }
            }
        }
    }
}

pub fn spawn_notification_worker(db: Arc<CloudDB>) {
    if !notifications_enabled() {
        tracing::info!("Email notifications disabled; set EMAIL_NOTIFICATIONS_ENABLED=true to enable outside production");
        return;
    }
    tokio::spawn(async move {
        process_notification_batch(&db).await;
        let mut ticker = tokio::time::interval(Duration::from_secs(15));
        loop {
            ticker.tick().await;
            process_notification_batch(&db).await;
        }
    });
}

#[cfg(test)]
mod notification_email_tests {
    use super::*;

    #[test]
    fn access_request_template_includes_and_escapes_lead_details() {
        let rendered = render_access_request_notification_email(
            "lead@example.com",
            Some("We need <pricing> & rollout help.\nPlease follow up."),
        );

        assert_eq!(rendered.subject, "New Ida website lead");
        assert!(rendered.text.contains("Email: lead@example.com"));
        assert!(rendered
            .text
            .contains("We need <pricing> & rollout help.\nPlease follow up."));
        assert!(rendered
            .html
            .contains("We need &lt;pricing&gt; &amp; rollout help.<br>Please follow up."));
        assert!(!rendered.html.contains("We need <pricing>"));
    }

    #[test]
    fn task_assignment_template_escapes_content_and_links_to_task() {
        let rendered = render_task_assignment_email(&TaskAssignmentEmailPayload {
            actor_name: "Ava <Admin>".to_string(),
            task_id: "task-123".to_string(),
            task_title: "Follow up & send <pricing>".to_string(),
            due_date: Some("2026-07-24".to_string()),
            account_name: Some("Acme & Co".to_string()),
            account_domain: Some("acme.com".to_string()),
            vault_name: "Revenue <Team>".to_string(),
            vault_slug: "revenue-team".to_string(),
        });

        assert_eq!(rendered.subject, "Ava <Admin> assigned you a task in Ida");
        assert!(rendered.html.contains("Ava &lt;Admin&gt;"));
        assert!(rendered
            .html
            .contains("Follow up &amp; send &lt;pricing&gt;"));
        assert!(rendered.html.contains("/revenue-team/tasks/task-123"));
        assert!(rendered
            .html
            .contains("/revenue-team/settings/notifications"));
        assert_eq!(
            rendered
                .html
                .contains("favicons?domain=acme.com&amp;sz=128"),
            std::env::var("ENABLE_REMOTE_FAVICONS").as_deref() == Ok("true")
        );
        assert!(!rendered.html.contains("Follow up & send <pricing>"));
        assert!(rendered.text.contains("Open task:"));
        assert!(rendered.text.contains("Manage email preferences:"));
    }

    #[test]
    fn account_comment_template_escapes_content_and_links_to_account() {
        let rendered = render_account_comment_email(&AccountCommentEmailPayload {
            vault_id: "workspace-123".to_string(),
            actor_name: "Ava <Admin>".to_string(),
            account_id: "account-123".to_string(),
            account_name: "Acme & Co".to_string(),
            account_slug: "acme-co".to_string(),
            account_domain: Some("acme.com".to_string()),
            comment_content: "Please review <pricing> & reply.".to_string(),
            vault_name: "Revenue <Team>".to_string(),
            vault_slug: "revenue-team".to_string(),
        });

        assert_eq!(
            rendered.subject,
            "Ava <Admin> commented on Acme & Co in Ida"
        );
        assert!(rendered.html.contains("Ava &lt;Admin&gt;"));
        assert!(rendered
            .html
            .contains("Please review &lt;pricing&gt; &amp; reply."));
        assert!(rendered.html.contains("/revenue-team/accounts/acme-co"));
        assert!(rendered
            .html
            .contains("/revenue-team/settings/notifications"));
        assert_eq!(
            rendered
                .html
                .contains("favicons?domain=acme.com&amp;sz=128"),
            std::env::var("ENABLE_REMOTE_FAVICONS").as_deref() == Ok("true")
        );
        assert!(!rendered.html.contains("Please review <pricing> & reply."));
        assert!(rendered.text.contains("Open account:"));
        assert!(rendered.text.contains("Manage email preferences:"));
    }
}

async fn send_download_link(
    State(state): State<Arc<AuthState>>,
    Json(request): Json<SendDownloadLinkRequest>,
) -> Result<Json<SendDownloadLinkResponse>, StatusCode> {
    let app_home = html_escape(&public_app_url());
    let email = request.email.trim().to_lowercase();

    // Basic email validation
    if !email.contains('@') || !email.contains('.') {
        return Ok(Json(SendDownloadLinkResponse {
            success: false,
            message: "Please enter a valid email address".to_string(),
        }));
    }

    // Get SMTP configuration from environment
    let smtp_host = std::env::var("SMTP_HOST").unwrap_or_else(|_| "smtp.resend.com".to_string());
    let smtp_user = match std::env::var("SMTP_USER") {
        Ok(user) => user,
        Err(_) => {
            tracing::error!("SMTP_USER environment variable not set");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Email service not configured".to_string(),
            }));
        }
    };
    let smtp_pass = match std::env::var("SMTP_PASS") {
        Ok(pass) => pass,
        Err(_) => {
            tracing::error!("SMTP_PASS environment variable not set");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Email service not configured".to_string(),
            }));
        }
    };
    let from_email =
        std::env::var("SMTP_FROM").unwrap_or_else(|_| "Ida <hello@example.org>".to_string());

    // Build the email
    let download_url = html_escape(&public_app_url());
    let arm_url = html_escape(&public_app_url());
    let intel_url = html_escape(&public_app_url());

    let html_body = format!(
        r#"<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 0; background-color: #060606; color: rgba(255, 255, 255, 0.9);">
    <div style="max-width: 560px; margin: 0 auto; padding: 40px 20px;">
        <!-- Logo -->
        <div style="text-align: left; margin-bottom: 32px;">
            <a href="{app_home}" style="text-decoration: none; display: inline-flex; align-items: center; gap: 10px;">
                <svg width="24" height="24" viewBox="0 0 150 150" fill="none" xmlns="http://www.w3.org/2000/svg" aria-hidden="true" style="display: inline-block; color: rgba(255, 255, 255, 0.95);">
                    <path d="M80.085 63.762H69.028C66.1196 63.762 63.762 66.1196 63.762 69.028V80.085C63.762 82.9933 66.1196 85.351 69.028 85.351H80.085C82.9933 85.351 85.351 82.9933 85.351 80.085V69.028C85.351 66.1196 82.9933 63.762 80.085 63.762Z" fill="currentColor"/>
                    <path d="M80.085 28.6639H69.028C66.1196 28.6639 63.762 31.0216 63.762 33.9299V44.9869C63.762 47.8953 66.1196 50.2529 69.028 50.2529H80.085C82.9933 50.2529 85.351 47.8953 85.351 44.9869V33.9299C85.351 31.0216 82.9933 28.6639 80.085 28.6639Z" fill="currentColor"/>
                    <path d="M44.9869 63.762H33.9299C31.0216 63.762 28.6639 66.1196 28.6639 69.028V80.085C28.6639 82.9933 31.0216 85.351 33.9299 85.351H44.9869C47.8953 85.351 50.2529 82.9933 50.2529 80.085V69.028C50.2529 66.1196 47.8953 63.762 44.9869 63.762Z" fill="currentColor"/>
                    <path d="M115.182 63.762H104.125C101.217 63.762 98.8589 66.1196 98.8589 69.028V80.085C98.8589 82.9933 101.217 85.351 104.125 85.351H115.182C118.09 85.351 120.448 82.9933 120.448 80.085V69.028C120.448 66.1196 118.09 63.762 115.182 63.762Z" fill="currentColor"/>
                    <path d="M80.085 98.8589H69.028C66.1196 98.8589 63.762 101.217 63.762 104.125V115.182C63.762 118.09 66.1196 120.448 69.028 120.448H80.085C82.9933 120.448 85.351 118.09 85.351 115.182V104.125C85.351 101.217 82.9933 98.8589 80.085 98.8589Z" fill="currentColor"/>
                    <path d="M36.696 45.334H42.22C43.9398 45.334 45.334 43.9398 45.334 42.22V36.696C45.334 34.9762 43.9398 33.582 42.22 33.582H36.696C34.9762 33.582 33.582 34.9762 33.582 36.696V42.22C33.582 43.9398 34.9762 45.334 36.696 45.334Z" fill="currentColor"/>
                    <path d="M106.891 45.334H112.415C114.135 45.334 115.529 43.9398 115.529 42.22V36.696C115.529 34.9762 114.135 33.582 112.415 33.582H106.891C105.171 33.582 103.777 34.9762 103.777 36.696V42.22C103.777 43.9398 105.171 45.334 106.891 45.334Z" fill="currentColor"/>
                    <path d="M36.696 115.529H42.22C43.9398 115.529 45.334 114.135 45.334 112.415V106.891C45.334 105.171 43.9398 103.777 42.22 103.777H36.696C34.9762 103.777 33.582 105.171 33.582 106.891V112.415C33.582 114.135 34.9762 115.529 36.696 115.529Z" fill="currentColor"/>
                    <path d="M106.891 115.529H112.415C114.135 115.529 115.529 114.135 115.529 112.415V106.891C115.529 105.171 114.135 103.777 112.415 103.777H106.891C105.171 103.777 103.777 105.171 103.777 106.891V112.415C103.777 114.135 105.171 115.529 106.891 115.529Z" fill="currentColor"/>
                    <path d="M5.987 0H2.736C1.22495 0 0 1.22495 0 2.736V5.987C0 7.49805 1.22495 8.723 2.736 8.723H5.987C7.49805 8.723 8.723 7.49805 8.723 5.987V2.736C8.723 1.22495 7.49805 0 5.987 0Z" fill="currentColor"/>
                    <path d="M41.084 0H37.833C36.322 0 35.097 1.22495 35.097 2.736V5.987C35.097 7.49805 36.322 8.723 37.833 8.723H41.084C42.5951 8.723 43.82 7.49805 43.82 5.987V2.736C43.82 1.22495 42.5951 0 41.084 0Z" fill="currentColor"/>
                    <path d="M76.1819 0H72.9309C71.4199 0 70.1949 1.22495 70.1949 2.736V5.987C70.1949 7.49805 71.4199 8.723 72.9309 8.723H76.1819C77.693 8.723 78.9179 7.49805 78.9179 5.987V2.736C78.9179 1.22495 77.693 0 76.1819 0Z" fill="currentColor"/>
                    <path d="M111.279 0H108.028C106.517 0 105.292 1.22495 105.292 2.736V5.987C105.292 7.49805 106.517 8.723 108.028 8.723H111.279C112.79 8.723 114.015 7.49805 114.015 5.987V2.736C114.015 1.22495 112.79 0 111.279 0Z" fill="currentColor"/>
                    <path d="M146.376 0H143.125C141.614 0 140.389 1.22495 140.389 2.736V5.987C140.389 7.49805 141.614 8.723 143.125 8.723H146.376C147.887 8.723 149.112 7.49805 149.112 5.987V2.736C149.112 1.22495 147.887 0 146.376 0Z" fill="currentColor"/>
                    <path d="M5.987 35.097H2.736C1.22495 35.097 0 36.322 0 37.833V41.084C0 42.5951 1.22495 43.82 2.736 43.82H5.987C7.49805 43.82 8.723 42.5951 8.723 41.084V37.833C8.723 36.322 7.49805 35.097 5.987 35.097Z" fill="currentColor"/>
                    <path d="M5.987 70.1949H2.736C1.22495 70.1949 0 71.4199 0 72.9309V76.1819C0 77.693 1.22495 78.9179 2.736 78.9179H5.987C7.49805 78.9179 8.723 77.693 8.723 76.1819V72.9309C8.723 71.4199 7.49805 70.1949 5.987 70.1949Z" fill="currentColor"/>
                    <path d="M146.376 35.097H143.125C141.614 35.097 140.389 36.322 140.389 37.833V41.084C140.389 42.5951 141.614 43.82 143.125 43.82H146.376C147.887 43.82 149.112 42.5951 149.112 41.084V37.833C149.112 36.322 147.887 35.097 146.376 35.097Z" fill="currentColor"/>
                    <path d="M146.376 70.1949H143.125C141.614 70.1949 140.389 71.4199 140.389 72.9309V76.1819C140.389 77.693 141.614 78.9179 143.125 78.9179H146.376C147.887 78.9179 149.112 77.693 149.112 76.1819V72.9309C149.112 71.4199 147.887 70.1949 146.376 70.1949Z" fill="currentColor"/>
                    <path d="M5.987 105.292H2.736C1.22495 105.292 0 106.517 0 108.028V111.279C0 112.79 1.22495 114.015 2.736 114.015H5.987C7.49805 114.015 8.723 112.79 8.723 111.279V108.028C8.723 106.517 7.49805 105.292 5.987 105.292Z" fill="currentColor"/>
                    <path d="M146.376 105.292H143.125C141.614 105.292 140.389 106.517 140.389 108.028V111.279C140.389 112.79 141.614 114.015 143.125 114.015H146.376C147.887 114.015 149.112 112.79 149.112 111.279V108.028C149.112 106.517 147.887 105.292 146.376 105.292Z" fill="currentColor"/>
                    <path d="M5.987 140.389H2.736C1.22495 140.389 0 141.614 0 143.125V146.376C0 147.887 1.22495 149.112 2.736 149.112H5.987C7.49805 149.112 8.723 147.887 8.723 146.376V143.125C8.723 141.614 7.49805 140.389 5.987 140.389Z" fill="currentColor"/>
                    <path d="M41.084 140.389H37.833C36.322 140.389 35.097 141.614 35.097 143.125V146.376C35.097 147.887 36.322 149.112 37.833 149.112H41.084C42.5951 149.112 43.82 147.887 43.82 146.376V143.125C43.82 141.614 42.5951 140.389 41.084 140.389Z" fill="currentColor"/>
                    <path d="M76.1819 140.389H72.9309C71.4199 140.389 70.1949 141.614 70.1949 143.125V146.376C70.1949 147.887 71.4199 149.112 72.9309 149.112H76.1819C77.693 149.112 78.9179 147.887 78.9179 146.376V143.125C78.9179 141.614 77.693 140.389 76.1819 140.389Z" fill="currentColor"/>
                    <path d="M111.279 140.389H108.028C106.517 140.389 105.292 141.614 105.292 143.125V146.376C105.292 147.887 106.517 149.112 108.028 149.112H111.279C112.79 149.112 114.015 147.887 114.015 146.376V143.125C114.015 141.614 112.79 140.389 111.279 140.389Z" fill="currentColor"/>
                    <path d="M146.376 140.389H143.125C141.614 140.389 140.389 141.614 140.389 143.125V146.376C140.389 147.887 141.614 149.112 143.125 149.112H146.376C147.887 149.112 149.112 147.887 149.112 146.376V143.125C149.112 141.614 147.887 140.389 146.376 140.389Z" fill="currentColor"/>
                </svg>
                <span style="font-size: 16.8px; text-transform: uppercase; letter-spacing: 0.1em; font-weight: 600; color: rgba(255, 255, 255, 0.94);">Ida</span>
                <span style="display: inline-flex; align-items: center; justify-content: center; padding: 1px; border-radius: 99px; background: linear-gradient(90deg, rgba(200, 200, 200, 0.7), rgba(200, 200, 200, 0.25));">
                    <span style="font-size: 8.48px; line-height: 1; letter-spacing: 0.08em; text-transform: uppercase; color: rgba(255, 255, 255, 0.84); border-radius: 99px; padding: 4px 7px; background: #09090a;">beta</span>
                </span>
            </a>
        </div>

        <!-- Card -->
        <div>
            <div style="padding: 0;">
                <p style="font-size: 11px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; color: rgba(255, 255, 255, 0.3); margin: 0 0 18px; text-align: left;">Ida for Mac</p>
                <h1 style="font-size: 30px; line-height: 1.1; font-weight: 600; letter-spacing: -0.03em; margin: 0 0 12px; color: #ffffff; text-align: left;">Open Ida</h1>

                <p style="font-size: 15px; line-height: 1.6; color: rgba(255, 255, 255, 0.7); margin: 0 0 32px; text-align: left;">
                    Your AI documentation assistant that surfaces the right docs at the right time.
                </p>

                <!-- Primary CTA -->
                <div style="text-align: left; margin: 0 0 16px;">
                    <a href="{arm_url}" style="display: inline-block; background: #ffffff; color: #000000; text-decoration: none; padding: 14px 28px; border-radius: 999px; font-weight: 600; font-size: 15px; letter-spacing: -0.02em;">
                        Open workspace
                    </a>
                </div>

                <!-- Secondary link -->
                <p style="font-size: 13px; color: rgba(255, 255, 255, 0.3); margin: 0 0 32px; text-align: left;">
                    Using a browser? <a href="{intel_url}" style="color: rgba(255, 255, 255, 0.9); text-decoration: none;">Download Intel version</a>
                </p>

                <!-- Divider -->
                <div style="border-top: 1px solid rgba(255, 255, 255, 0.08); margin: 0 0 24px;"></div>

                <!-- Features -->
                <table width="100%" cellpadding="0" cellspacing="0" style="margin: 0;">
                    <tr><td style="padding: 8px 0; font-size: 13px; color: rgba(255, 255, 255, 0.7);"><span style="color: rgba(255, 255, 255, 0.9); margin-right: 8px;">&#10038;</span> Real-time doc recommendations in meetings</td></tr>
                    <tr><td style="padding: 8px 0; font-size: 13px; color: rgba(255, 255, 255, 0.7);"><span style="color: rgba(255, 255, 255, 0.9); margin-right: 8px;">&#10038;</span> Index your team's documentation</td></tr>
                    <tr><td style="padding: 8px 0; font-size: 13px; color: rgba(255, 255, 255, 0.7);"><span style="color: rgba(255, 255, 255, 0.9); margin-right: 8px;">&#10038;</span> Chat with your docs using AI</td></tr>
                </table>
            </div>
        </div>

        <!-- Footer -->
        <div style="text-align: left; margin-top: 32px;">
            <p style="font-size: 12px; color: rgba(255, 255, 255, 0.3); margin: 0 0 4px;">
                macOS 12+ required · Free to get started
            </p>
            <p style="font-size: 11px; color: rgba(255, 255, 255, 0.18); margin: 0;">
                You received this because you requested a download link from <a href="{download_url}" style="color: rgba(255, 255, 255, 0.3); text-decoration: none;">your workspace</a>
            </p>
        </div>
    </div>
</body>
</html>"#,
        arm_url = arm_url,
        intel_url = intel_url,
        download_url = download_url,
    );

    let text_body = format!(
        r#"Open Ida

You requested a download link for Ida—your AI-powered documentation assistant that surfaces relevant docs during meetings.

Open workspace:
{arm_url}

Open in browser:
{intel_url}

---
macOS 12+ required · Free to get started

You received this email because you requested a download link from your workspace"#,
        arm_url = arm_url,
        intel_url = intel_url,
    );

    let message = match Message::builder()
        .from(from_email.parse().unwrap())
        .to(email.parse().map_err(|_| StatusCode::BAD_REQUEST)?)
        .subject("Your Ida download link")
        .multipart(
            lettre::message::MultiPart::alternative()
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(ContentType::TEXT_PLAIN)
                        .body(text_body),
                )
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(ContentType::TEXT_HTML)
                        .body(html_body),
                ),
        ) {
        Ok(msg) => msg,
        Err(e) => {
            tracing::error!(error = %e, "Failed to build email");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Failed to send email".to_string(),
            }));
        }
    };

    // Send the email
    let creds = Credentials::new(smtp_user, smtp_pass);
    let mailer: AsyncSmtpTransport<Tokio1Executor> =
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp_host)
            .map_err(|e| {
                tracing::error!(error = %e, "Failed to create SMTP transport");
                StatusCode::INTERNAL_SERVER_ERROR
            })?
            .credentials(creds)
            .build();

    match mailer.send(message).await {
        Ok(_) => {
            tracing::info!(email = %request.email, "Download link email sent");

            // Optionally record this for analytics
            if let Err(e) = state.db.record_email_download_request(&request.email).await {
                tracing::warn!(error = %e, "Failed to record email download request");
            }

            Ok(Json(SendDownloadLinkResponse {
                success: true,
                message: "Check your inbox! We've sent the download link.".to_string(),
            }))
        }
        Err(e) => {
            tracing::error!(error = %e, "Failed to send email");
            Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Failed to send email. Please try again.".to_string(),
            }))
        }
    }
}

/// Send a beta invite email with download link (admin only)
/// This grants beta access, sends the email, and removes the access request
async fn send_beta_invite(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<SendBetaInviteRequest>,
) -> Result<Json<SendDownloadLinkResponse>, StatusCode> {
    let app_home = html_escape(&public_app_url());
    // Verify the user is a super admin
    if let Err(e) = check_super_admin(&user, &state.db).await {
        tracing::warn!(error = ?e, "Non-admin tried to send beta invite");
        return Ok(Json(SendDownloadLinkResponse {
            success: false,
            message: "Admin access required".to_string(),
        }));
    }

    let email = request.email.trim().to_lowercase();

    // Basic email validation
    if !email.contains('@') || !email.contains('.') {
        return Ok(Json(SendDownloadLinkResponse {
            success: false,
            message: "Please enter a valid email address".to_string(),
        }));
    }

    // Calculate expiration timestamp (default to 30 days if not specified)
    let days = request.expires_in_days.unwrap_or(30);
    let expires_at = Some(chrono::Utc::now().timestamp() + (days * 24 * 60 * 60));

    // 1. Grant beta access
    if let Err(e) = state.db.grant_beta_access(&email, expires_at).await {
        tracing::error!(error = %e, email = %email, "Failed to grant beta access");
        return Ok(Json(SendDownloadLinkResponse {
            success: false,
            message: "Failed to grant beta access".to_string(),
        }));
    }
    crate::proxy::invalidate_access_cache(&email);

    // Get SMTP configuration from environment
    let smtp_host = std::env::var("SMTP_HOST").unwrap_or_else(|_| "smtp.resend.com".to_string());
    let smtp_user = match std::env::var("SMTP_USER") {
        Ok(user) => user,
        Err(_) => {
            tracing::error!("SMTP_USER environment variable not set");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Email service not configured".to_string(),
            }));
        }
    };
    let smtp_pass = match std::env::var("SMTP_PASS") {
        Ok(pass) => pass,
        Err(_) => {
            tracing::error!("SMTP_PASS environment variable not set");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Email service not configured".to_string(),
            }));
        }
    };
    let from_email =
        std::env::var("SMTP_FROM").unwrap_or_else(|_| "Ida <hello@example.org>".to_string());

    // Build the email
    let download_url = html_escape(&public_app_url());
    let arm_url = html_escape(&public_app_url());
    let intel_url = html_escape(&public_app_url());

    // Custom message section (if provided)
    let custom_message_html = request.custom_message.as_ref().map(|msg| {
        format!(
            r#"
            <!-- Personal Message -->
            <div style="background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 16px; padding: 16px 20px; margin: 0 0 24px;">
                <p style="font-size: 15px; line-height: 1.6; color: rgba(255, 255, 255, 0.72); margin: 0;">
                    {}
                </p>
            </div>
            "#,
            msg.replace('"', "&quot;").replace('<', "&lt;").replace('>', "&gt;")
        )
    }).unwrap_or_default();

    let custom_message_text = request
        .custom_message
        .as_ref()
        .map(|msg| format!("\n{}\n", msg))
        .unwrap_or_default();

    let subject = request
        .custom_subject
        .clone()
        .unwrap_or_else(|| "Your Ida Beta Access".to_string());

    let html_body = format!(
        r#"<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 0; background-color: #060606; color: rgba(255, 255, 255, 0.9);">
    <div style="max-width: 560px; margin: 0 auto; padding: 40px 20px;">
        <!-- Logo -->
        <div style="text-align: left; margin-bottom: 32px;">
            <a href="{app_home}" style="text-decoration: none; display: inline-flex; align-items: center;">
                <img src="{app_home}/logo.png" alt="Ida" width="24" height="24" style="display: inline-block; vertical-align: middle;" />
                <span style="display: inline-block; margin-left: 10px; font-size: 17px; text-transform: uppercase; letter-spacing: 0.1em; font-weight: 600; color: rgba(255, 255, 255, 0.94); vertical-align: middle;">Ida</span>
                <span style="display: inline-block; margin-left: 8px; padding: 1px; border-radius: 999px; background: linear-gradient(90deg, rgba(255, 255, 255, 0.7), rgba(255, 255, 255, 0.25)); vertical-align: middle;">
                    <span style="display: inline-block; font-size: 9px; line-height: 1; letter-spacing: 0.08em; text-transform: uppercase; color: rgba(255, 255, 255, 0.84); border-radius: 999px; padding: 4px 7px; background: #09090a;">beta</span>
                </span>
            </a>
        </div>

        <!-- Card -->
        <div>
            <div style="padding: 0;">
                <p style="font-size: 11px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; color: rgba(255, 255, 255, 0.3); margin: 0 0 18px; text-align: left;">Beta Access</p>
                <h1 style="font-size: 30px; line-height: 1.1; font-weight: 600; letter-spacing: -0.03em; margin: 0 0 8px; color: #ffffff; text-align: left;">Welcome to the Ida Beta</h1>
                <p style="font-size: 15px; line-height: 1.6; color: rgba(255, 255, 255, 0.7); margin: 0 0 28px; text-align: left;">
                    Your access is now active. Download Ida and get started.
                </p>

                {custom_message_html}

                <!-- Primary CTA -->
                <div style="text-align: left; margin: 0 0 16px;">
                    <a href="{arm_url}" style="display: inline-block; background: #ffffff; color: #000000; text-decoration: none; padding: 14px 28px; border-radius: 999px; font-weight: 600; font-size: 15px; letter-spacing: -0.02em;">
                        Open workspace
                    </a>
                </div>

                <!-- Secondary link -->
                <p style="font-size: 13px; color: rgba(255, 255, 255, 0.3); margin: 0 0 32px; text-align: left;">
                    Using a browser? <a href="{intel_url}" style="color: rgba(255, 255, 255, 0.9); text-decoration: none;">Download Intel version</a> · macOS 12+
                </p>

                <!-- Divider -->
                <div style="border-top: 1px solid rgba(255, 255, 255, 0.08); margin: 0 0 24px;"></div>

                <!-- Getting Started -->
                <p style="font-size: 13px; font-weight: 600; color: rgba(255, 255, 255, 0.7); margin: 0 0 14px; letter-spacing: 0.08em; text-transform: uppercase;">Getting Started</p>
                <table width="100%" cellpadding="0" cellspacing="0" style="margin: 0;">
                    <tr><td style="padding: 10px 0; font-size: 14px; color: rgba(255, 255, 255, 0.7);"><span style="display: inline-block; width: 22px; height: 22px; background: rgba(255, 255, 255, 0.06); color: rgba(255, 255, 255, 0.9); border-radius: 6px; text-align: center; line-height: 22px; font-size: 12px; font-weight: 600; margin-right: 10px;">1</span> Download and install Ida</td></tr>
                    <tr><td style="padding: 10px 0; font-size: 14px; color: rgba(255, 255, 255, 0.7);"><span style="display: inline-block; width: 22px; height: 22px; background: rgba(255, 255, 255, 0.06); color: rgba(255, 255, 255, 0.9); border-radius: 6px; text-align: center; line-height: 22px; font-size: 12px; font-weight: 600; margin-right: 10px;">2</span> Sign in with Google</td></tr>
                    <tr><td style="padding: 10px 0; font-size: 14px; color: rgba(255, 255, 255, 0.7);"><span style="display: inline-block; width: 22px; height: 22px; background: rgba(255, 255, 255, 0.06); color: rgba(255, 255, 255, 0.9); border-radius: 6px; text-align: center; line-height: 22px; font-size: 12px; font-weight: 600; margin-right: 10px;">3</span> Index your documentation</td></tr>
                    <tr><td style="padding: 10px 0; font-size: 14px; color: rgba(255, 255, 255, 0.7);"><span style="display: inline-block; width: 22px; height: 22px; background: rgba(255, 255, 255, 0.06); color: rgba(255, 255, 255, 0.9); border-radius: 6px; text-align: center; line-height: 22px; font-size: 12px; font-weight: 600; margin-right: 10px;">4</span> Join a meeting and let Ida work</td></tr>
                </table>
            </div>
        </div>

        <!-- Footer -->
        <div style="text-align: left; margin-top: 32px;">
            <p style="font-size: 12px; color: rgba(255, 255, 255, 0.3); margin: 0 0 8px;">
                Questions? Contact your workspace administrator.
            </p>
            <p style="font-size: 11px; color: rgba(255, 255, 255, 0.18); margin: 0;">
                <a href="{download_url}" style="color: rgba(255, 255, 255, 0.3); text-decoration: none;">your workspace</a>
            </p>
        </div>
    </div>
</body>
</html>"#,
        arm_url = arm_url,
        intel_url = intel_url,
        download_url = download_url,
        custom_message_html = if custom_message_html.is_empty() {
            String::new()
        } else {
            format!(
                r#"<div style="background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 16px; padding: 14px 18px; margin: 0 0 28px;">
                <p style="font-size: 14px; line-height: 1.6; color: rgba(255, 255, 255, 0.72); margin: 0;">{}</p>
            </div>"#,
                request
                    .custom_message
                    .as_ref()
                    .map(|msg| msg
                        .replace('"', "&quot;")
                        .replace('<', "&lt;")
                        .replace('>', "&gt;"))
                    .unwrap_or_default()
            )
        },
    );

    let text_body = format!(
        r#"Welcome to Ida

Your beta access is now active.
{custom_message_text}
Open workspace (M1/M2/M3/M4):
{arm_url}

Open in browser:
{intel_url}

Getting Started:
1. Download and install Ida
2. Sign in with Google
3. Index your documentation
4. Join a meeting

Requires macOS 12+

Questions? Contact your workspace administrator.

---
Ida"#,
        arm_url = arm_url,
        intel_url = intel_url,
        custom_message_text = custom_message_text,
    );

    let message = match Message::builder()
        .from(from_email.parse().unwrap())
        .to(email.parse().map_err(|_| StatusCode::BAD_REQUEST)?)
        .subject(&subject)
        .multipart(
            lettre::message::MultiPart::alternative()
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(ContentType::TEXT_PLAIN)
                        .body(text_body),
                )
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(ContentType::TEXT_HTML)
                        .body(html_body),
                ),
        ) {
        Ok(msg) => msg,
        Err(e) => {
            tracing::error!(error = %e, "Failed to build email");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Failed to send email".to_string(),
            }));
        }
    };

    // Send the email
    let creds = Credentials::new(smtp_user, smtp_pass);
    let mailer: AsyncSmtpTransport<Tokio1Executor> =
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp_host)
            .map_err(|e| {
                tracing::error!(error = %e, "Failed to create SMTP transport");
                StatusCode::INTERNAL_SERVER_ERROR
            })?
            .credentials(creds)
            .build();

    match mailer.send(message).await {
        Ok(_) => {
            tracing::info!(email = %email, admin = %user.email, "Beta invite email sent");

            // 2. Record that the invite was sent
            if let Err(e) = state.db.record_beta_invite_sent(&email).await {
                tracing::warn!(error = %e, "Failed to record beta invite sent timestamp");
            }

            // 3. Delete the access request since we've now invited them
            if let Err(e) = Analytics::delete_access_request(state.db.get_pool(), &email).await {
                tracing::warn!(error = %e, "Failed to delete access request after invite");
            }

            Ok(Json(SendDownloadLinkResponse {
                success: true,
                message: format!("Beta invite sent to {}", email),
            }))
        }
        Err(e) => {
            tracing::error!(error = %e, "Failed to send beta invite email");
            Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Failed to send email. Please try again.".to_string(),
            }))
        }
    }
}

/// Send an organization invite email (org admin only)
/// This adds the user to the org with requested permissions and sends a download/onboarding email.
#[utoipa::path(
    post,
    path = "/send-org-invite",
    operation_id = "product_post_email_send_org_invite",
    summary = "Send org invite",
    request_body = SendOrgInviteRequest,
    responses((status = 200, description = "Success", body = SendDownloadLinkResponse))
)]
async fn send_org_invite(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<SendOrgInviteRequest>,
) -> Result<Json<SendDownloadLinkResponse>, StatusCode> {
    let app_home = html_escape(&public_app_url());
    let email = request.email.trim().to_lowercase();
    let org_id = request.org_id.trim().to_string();

    if org_id.is_empty() {
        return Ok(Json(SendDownloadLinkResponse {
            success: false,
            message: "Organization is required".to_string(),
        }));
    }

    if !email.contains('@') || !email.contains('.') {
        return Ok(Json(SendDownloadLinkResponse {
            success: false,
            message: "Please enter a valid email address".to_string(),
        }));
    }

    let is_org_admin = state
        .db
        .has_admin_permission(&user.email, &org_id)
        .await
        .unwrap_or(false);
    if !is_org_admin {
        return Ok(Json(SendDownloadLinkResponse {
            success: false,
            message: "Org admin access required".to_string(),
        }));
    }

    let (_, org_name) = match state.db.get_organization(&org_id).await {
        Ok(Some(value)) => value,
        Ok(None) => {
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Organization not found".to_string(),
            }))
        }
        Err(error) => {
            tracing::error!(error = %error, org_id = %org_id, "Failed to fetch organization for invite");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Failed to load organization".to_string(),
            }));
        }
    };

    if let Err(error) = state
        .db
        .add_user_permission(&email, &org_id, true, request.can_write, request.can_admin)
        .await
    {
        tracing::error!(error = %error, email = %email, org_id = %org_id, "Failed to add org user permission during invite");
        return Ok(Json(SendDownloadLinkResponse {
            success: false,
            message: "Failed to add user to organization".to_string(),
        }));
    }

    let smtp_host = std::env::var("SMTP_HOST").unwrap_or_else(|_| "smtp.resend.com".to_string());
    let smtp_user = match std::env::var("SMTP_USER") {
        Ok(value) => value,
        Err(_) => {
            tracing::error!("SMTP_USER environment variable not set");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Email service not configured".to_string(),
            }));
        }
    };
    let smtp_pass = match std::env::var("SMTP_PASS") {
        Ok(value) => value,
        Err(_) => {
            tracing::error!("SMTP_PASS environment variable not set");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Email service not configured".to_string(),
            }));
        }
    };
    let from_email =
        std::env::var("SMTP_FROM").unwrap_or_else(|_| "Ida <hello@example.org>".to_string());

    let arm_url = html_escape(&public_app_url());
    let intel_url = html_escape(&public_app_url());
    let org_name_safe = org_name
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");
    let inviter_name_safe = user
        .name
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;");

    let custom_message_html = request
        .custom_message
        .as_ref()
        .map(|msg| {
            format!(
                r#"<div style=\"background: rgba(255, 255, 255, 0.04); border: 1px solid rgba(255, 255, 255, 0.08); border-radius: 16px; padding: 14px 18px; margin: 0 0 20px;\">
                <p style=\"font-size: 14px; line-height: 1.6; color: rgba(255, 255, 255, 0.72); margin: 0;\">{}</p>
            </div>"#,
                msg.replace('&', "&amp;")
                    .replace('<', "&lt;")
                    .replace('>', "&gt;")
            )
        })
        .unwrap_or_default();

    let custom_message_text = request
        .custom_message
        .as_ref()
        .map(|msg| format!("\n{}\n", msg))
        .unwrap_or_default();

    let subject = request
        .custom_subject
        .clone()
        .unwrap_or_else(|| format!("You're invited to {} on Ida", org_name));

    let html_body = format!(
        r#"<!DOCTYPE html>
<html>
<head>
    <meta charset=\"utf-8\">
    <meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">
</head>
<body style=\"font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', Roboto, sans-serif; margin: 0; padding: 0; background-color: #060606; color: rgba(255, 255, 255, 0.9);\">
    <div style=\"max-width: 560px; margin: 0 auto; padding: 40px 20px;\">
        <div style=\"text-align: left; margin-bottom: 32px;\">
            <a href=\"{app_home}\" style=\"text-decoration: none;\">
                <img src=\"{app_home}/ida-full-no-bg-white.png\" alt=\"Ida\" width=\"52\" height=\"52\" style=\"display: inline-block;\" />
            </a>
        </div>

        <div>
            <div style=\"padding: 0;\">
                <p style=\"font-size: 11px; font-weight: 600; letter-spacing: 0.22em; text-transform: uppercase; color: rgba(255, 255, 255, 0.3); margin: 0 0 18px; text-align: left;\">Workspace Invite</p>
                <h1 style=\"font-size: 30px; line-height: 1.1; font-weight: 600; letter-spacing: -0.03em; margin: 0 0 8px; color: #ffffff; text-align: left;\">You’re invited to a shared Ida workspace</h1>
                <p style=\"font-size: 15px; line-height: 1.6; color: rgba(255, 255, 255, 0.7); margin: 0 0 20px; text-align: left;\">
                    <strong style=\"color: #ffffff;\">{inviter_name_safe}</strong> invited you to join <strong style=\"color: #ffffff;\">{org_name_safe}</strong>.
                </p>

                {custom_message_html}

                <div style=\"text-align: left; margin: 0 0 16px;\">
                    <a href=\"{arm_url}\" style=\"display: inline-block; background: #ffffff; color: #000000; text-decoration: none; padding: 14px 28px; border-radius: 999px; font-weight: 600; font-size: 15px; letter-spacing: -0.02em;\">
                        Open Ida
                    </a>
                </div>

                <p style=\"font-size: 13px; color: rgba(255, 255, 255, 0.3); margin: 0 0 24px; text-align: left;\">
                    Using a browser? <a href=\"{intel_url}\" style=\"color: rgba(255, 255, 255, 0.9); text-decoration: none;\">Download Intel version</a> · macOS 12+
                </p>

                <div style=\"border-top: 1px solid rgba(255, 255, 255, 0.08); margin: 0 0 18px;\"></div>

                <p style=\"font-size: 13px; color: rgba(255, 255, 255, 0.7); margin: 0;\">
                    After installing, sign in with this email address and your workspace access will be ready.
                </p>
            </div>
        </div>
    </div>
</body>
</html>"#,
        inviter_name_safe = inviter_name_safe,
        org_name_safe = org_name_safe,
        custom_message_html = custom_message_html,
        arm_url = arm_url,
        intel_url = intel_url,
    );

    let text_body = format!(
        r#"You’re invited to a shared Ida workspace

{inviter_name} invited you to join {org_name}.
{custom_message_text}
Open Ida:
{arm_url}

Open in browser:
{intel_url}

After installing, sign in with this email address and your workspace access will be ready.

Requires macOS 12+"#,
        inviter_name = user.name,
        org_name = org_name,
        custom_message_text = custom_message_text,
        arm_url = arm_url,
        intel_url = intel_url,
    );

    let message = match Message::builder()
        .from(from_email.parse().unwrap())
        .to(email.parse().map_err(|_| StatusCode::BAD_REQUEST)?)
        .subject(&subject)
        .multipart(
            lettre::message::MultiPart::alternative()
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(ContentType::TEXT_PLAIN)
                        .body(text_body),
                )
                .singlepart(
                    lettre::message::SinglePart::builder()
                        .header(ContentType::TEXT_HTML)
                        .body(html_body),
                ),
        ) {
        Ok(msg) => msg,
        Err(error) => {
            tracing::error!(error = %error, "Failed to build org invite email");
            return Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Failed to send email".to_string(),
            }));
        }
    };

    let creds = Credentials::new(smtp_user, smtp_pass);
    let mailer: AsyncSmtpTransport<Tokio1Executor> =
        AsyncSmtpTransport::<Tokio1Executor>::starttls_relay(&smtp_host)
            .map_err(|error| {
                tracing::error!(error = %error, "Failed to create SMTP transport");
                StatusCode::INTERNAL_SERVER_ERROR
            })?
            .credentials(creds)
            .build();

    match mailer.send(message).await {
        Ok(_) => {
            tracing::info!(
                email = %email,
                org_id = %org_id,
                admin = %user.email,
                "Organization invite email sent"
            );
            Ok(Json(SendDownloadLinkResponse {
                success: true,
                message: format!("Invite sent to {}", email),
            }))
        }
        Err(error) => {
            tracing::error!(error = %error, "Failed to send org invite email");
            Ok(Json(SendDownloadLinkResponse {
                success: false,
                message: "Failed to send email. Please try again.".to_string(),
            }))
        }
    }
}

#[cfg(test)]
mod payment_campaign_tests {
    use super::*;

    #[test]
    fn validates_campaign_urls_and_required_copy() {
        let campaign = default_payment_campaign();
        assert!(validate_payment_campaign(&campaign).is_ok());

        let mut unsafe_campaign = campaign.clone();
        unsafe_campaign.cta_url = "javascript:alert(1)".to_string();
        assert_eq!(
            validate_payment_campaign(&unsafe_campaign).unwrap_err(),
            "Button URL must use http or https"
        );

        let mut empty_campaign = campaign;
        empty_campaign.subject = "  ".to_string();
        assert_eq!(
            validate_payment_campaign(&empty_campaign).unwrap_err(),
            "Subject is required"
        );
    }

    #[test]
    fn renders_personalized_escaped_email_with_unsubscribe_link() {
        let mut campaign = default_payment_campaign();
        campaign.headline = "Keep <Ida> moving".to_string();
        campaign.body = "One & two in {{workspace_name}}".to_string();
        campaign.subject = "Return to {{workspace_name}}".to_string();
        let rendered = render_payment_campaign_email(
            &campaign,
            "Alex Rivera",
            Some("Revenue & Ops"),
            "http://localhost:5173/api/email/marketing/unsubscribe/test-token",
        );

        assert!(rendered.text.contains("Hi Alex,"));
        assert!(rendered.html.contains("Keep &lt;Ida&gt; moving"));
        assert!(rendered.html.contains("One &amp; two in Revenue &amp; Ops"));
        assert_eq!(rendered.subject, "Return to Revenue & Ops");
        assert!(rendered.html.contains("Unsubscribe"));
        assert!(rendered.html.contains("/ida-full-no-bg-white.png"));
        assert!(rendered.html.contains(
            "background:#f4f4f3;color:#131313;text-decoration:none;padding:12px 22px;border-radius:999px;font-weight:600"
        ));
        assert!(!rendered.html.contains("Keep <Ida> moving"));
    }

    #[test]
    fn keeps_only_selected_eligible_campaign_recipients() {
        let mut recipients = vec![
            PaymentCampaignRecipient {
                email: "alex@example.com".to_string(),
                name: "Alex".to_string(),
                workspace_name: None,
            },
            PaymentCampaignRecipient {
                email: "sam@example.com".to_string(),
                name: "Sam".to_string(),
                workspace_name: None,
            },
        ];
        let selected = vec![
            " SAM@EXAMPLE.COM ".to_string(),
            "not-eligible@example.com".to_string(),
        ];

        retain_selected_payment_campaign_recipients(&mut recipients, Some(&selected));

        assert_eq!(recipients.len(), 1);
        assert_eq!(recipients[0].email, "sam@example.com");
    }
}
