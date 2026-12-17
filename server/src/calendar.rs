use axum::{
    extract::State,
    http::{HeaderMap, StatusCode},
    routing::post,
    Router,
};
use std::sync::Arc;
use tracing::{debug, warn};

use crate::auth::AuthState;
use crate::oauth::spawn_calendar_sync_job_processor;
use crate::realtime::RealtimeHub;
use chrono::Utc;
use ida_sync::SyncMessage;

#[derive(Clone)]
pub struct CalendarState {
    pub hub: Arc<RealtimeHub>,
    pub auth: Arc<AuthState>,
}

fn header_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(name)
        .and_then(|value| value.to_str().ok())
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_string)
}

fn google_webhook_headers_json(headers: &HeaderMap) -> String {
    let mut payload = serde_json::Map::new();
    for name in [
        "x-goog-channel-id",
        "x-goog-channel-token",
        "x-goog-resource-id",
        "x-goog-resource-state",
        "x-goog-message-number",
        "x-goog-resource-uri",
        "x-goog-channel-expiration",
    ] {
        if let Some(value) = header_value(headers, name) {
            payload.insert(name.to_string(), serde_json::Value::String(value));
        }
    }
    serde_json::Value::Object(payload).to_string()
}

async fn calendar_notifications(
    State(state): State<CalendarState>,
    headers: HeaderMap,
) -> StatusCode {
    let channel_token =
        header_value(&headers, "x-goog-channel-token").map(|value| value.to_ascii_lowercase());
    let resource_state = header_value(&headers, "x-goog-resource-state").unwrap_or_default();
    let channel_id = header_value(&headers, "x-goog-channel-id").unwrap_or_default();
    let resource_id = header_value(&headers, "x-goog-resource-id");
    let message_number = header_value(&headers, "x-goog-message-number");
    let raw_headers = google_webhook_headers_json(&headers);
    let received_at = Utc::now().timestamp();

    let mut owner_email = channel_token
        .as_deref()
        .filter(|value| value.contains('@'))
        .map(str::to_string);
    let mut calendar_id = "primary".to_string();
    let mut selected_vault_id = None;

    if owner_email.is_none() && !channel_id.is_empty() {
        match state
            .auth
            .db
            .get_calendar_sync_owner_by_channel("google", &channel_id)
            .await
        {
            Ok(Some((resolved_owner, resolved_calendar_id, resolved_vault_id))) => {
                owner_email = Some(resolved_owner);
                calendar_id = resolved_calendar_id;
                selected_vault_id = resolved_vault_id;
            }
            Ok(None) => {}
            Err(error) => {
                warn!(
                    error = %error,
                    channel_id = %channel_id,
                    "Failed to resolve Google Calendar webhook channel owner"
                );
                return StatusCode::INTERNAL_SERVER_ERROR;
            }
        }
    }

    debug!(
        resource_state = %resource_state,
        channel_id = %channel_id,
        owner_email = ?owner_email,
        has_channel_token = channel_token.is_some(),
        "Calendar webhook received"
    );

    let receipt_id = match state
        .auth
        .db
        .record_calendar_webhook_receipt(
            "google",
            owner_email.as_deref(),
            Some(calendar_id.as_str()),
            if channel_id.is_empty() {
                None
            } else {
                Some(channel_id.as_str())
            },
            resource_id.as_deref(),
            Some(resource_state.as_str()),
            message_number.as_deref(),
            &raw_headers,
            received_at,
        )
        .await
    {
        Ok(id) => id,
        Err(error) => {
            warn!(
                error = %error,
                channel_id = %channel_id,
                owner_email = ?owner_email,
                "Failed to persist Google Calendar webhook receipt"
            );
            return StatusCode::INTERNAL_SERVER_ERROR;
        }
    };

    if resource_state != "sync" {
        if let Some(email) = owner_email {
            let state_vault_id = match state
                .auth
                .db
                .record_calendar_webhook_state(
                    &email,
                    "google",
                    &calendar_id,
                    if channel_id.is_empty() {
                        None
                    } else {
                        Some(channel_id.as_str())
                    },
                    resource_id.as_deref(),
                    received_at,
                )
                .await
            {
                Ok(vault_id) => vault_id,
                Err(error) => {
                    warn!(
                        error = %error,
                        email = %email,
                        channel_id = %channel_id,
                        "Failed to update Google Calendar sync state from webhook"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR;
                }
            };

            let vault_id = state_vault_id.or(selected_vault_id);
            match state
                .auth
                .db
                .enqueue_calendar_sync_job(
                    &email,
                    "google",
                    &calendar_id,
                    vault_id.as_deref(),
                    "webhook",
                    Some(receipt_id),
                    received_at,
                )
                .await
            {
                Ok(job_id) => {
                    spawn_calendar_sync_job_processor(state.auth.clone(), job_id);
                }
                Err(error) => {
                    warn!(
                        error = %error,
                        email = %email,
                        channel_id = %channel_id,
                        "Failed to enqueue Google Calendar sync job"
                    );
                    return StatusCode::INTERNAL_SERVER_ERROR;
                }
            }

            state
                .hub
                .broadcast_to_user(&email, SyncMessage::CalendarChanged)
                .await;
        } else {
            // Fallback path: if Google webhook token is missing, fan out to all connected users.
            // Client-side sync still uses owner-scoped tokens and local DB filters.
            warn!(resource_state = %resource_state, channel_id = %channel_id, "Calendar webhook missing channel token, broadcasting to all users");
            state
                .hub
                .broadcast_to_all_users(SyncMessage::CalendarChanged)
                .await;
        }
    }

    StatusCode::OK
}

pub fn calendar_router(
    hub: Arc<RealtimeHub>,
    auth: Arc<AuthState>,
) -> Router<Arc<crate::auth::AuthState>> {
    let state = CalendarState { hub, auth };
    Router::new()
        .route("/api/calendar/notifications", post(calendar_notifications))
        .with_state(state)
}
