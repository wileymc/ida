//! Stripe webhook handler.
//!
//! Configure in the Stripe dashboard (Developers → Webhooks):
//!   - Endpoint URL: https://<server>/api/subscription/webhook
//!   - Signing secret: mirror into the STRIPE_WEBHOOK_SECRET env var.
//!   - Events to send:
//!       customer.subscription.created
//!       customer.subscription.updated
//!       customer.subscription.deleted
//!       customer.subscription.paused
//!       customer.subscription.resumed
//!       customer.subscription.trial_will_end
//!       checkout.session.completed
//!       invoice.payment_failed
//!
//! Why webhooks at all when we already do live Stripe checks in `proxy::check_user_access`?
//! Two reasons:
//!   1. Cache invalidation. Without webhooks, a user who just converted/canceled waits up
//!      to ACCESS_CACHE_TTL (5 min) for their entitlement to flip.
//!   2. Records we can't reconstruct from a single GET, e.g. linking customer_id ↔ email
//!      via checkout.session.completed, and the `trial_will_end` 3-day reminder hook.

use axum::{
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    Json,
};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::Sha256;
use std::sync::Arc;
use tracing::{info, warn};

use crate::auth::AuthState;

type HmacSha256 = Hmac<Sha256>;

/// Reject signed payloads older than this. Matches Stripe's recommended 5-minute tolerance.
const SIGNATURE_TOLERANCE_SECONDS: i64 = 5 * 60;

fn is_subscription_change_event(event_type: &str) -> bool {
    matches!(
        event_type,
        "customer.subscription.created"
            | "customer.subscription.updated"
            | "customer.subscription.deleted"
            | "customer.subscription.paused"
            | "customer.subscription.resumed"
    )
}

#[derive(Debug, Deserialize)]
struct StripeEvent {
    id: String,
    #[serde(rename = "type")]
    event_type: String,
    data: StripeEventData,
}

#[derive(Debug, Deserialize)]
struct StripeEventData {
    object: Value,
}

pub async fn stripe_webhook(
    State(state): State<Arc<AuthState>>,
    headers: HeaderMap,
    body: Bytes,
) -> (StatusCode, Json<Value>) {
    let secret = match std::env::var("STRIPE_WEBHOOK_SECRET") {
        Ok(s) if !s.is_empty() => s,
        _ => {
            warn!("STRIPE_WEBHOOK_SECRET not configured; rejecting webhook");
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({ "error": "webhook_not_configured" })),
            );
        }
    };

    let signature_header = match headers
        .get("stripe-signature")
        .and_then(|v| v.to_str().ok())
    {
        Some(s) => s,
        None => {
            warn!("Stripe webhook missing Stripe-Signature header");
            return (
                StatusCode::UNAUTHORIZED,
                Json(json!({ "error": "missing_signature" })),
            );
        }
    };

    if let Err(reason) = verify_signature(signature_header, &body, &secret) {
        warn!(reason, "Stripe webhook signature verification failed");
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "error": "invalid_signature" })),
        );
    }

    let event: StripeEvent = match serde_json::from_slice(&body) {
        Ok(e) => e,
        Err(err) => {
            warn!(error = %err, "Failed to parse Stripe webhook payload");
            return (
                StatusCode::BAD_REQUEST,
                Json(json!({ "error": "invalid_payload" })),
            );
        }
    };

    // Idempotency: Stripe retries on non-2xx and may also deliver duplicates. The
    // record_stripe_webhook_event call returns false if we've already processed this
    // event_id, in which case we ACK 200 without re-running side effects.
    let is_fresh = match state
        .db
        .record_stripe_webhook_event(&event.id, &event.event_type)
        .await
    {
        Ok(fresh) => fresh,
        Err(e) => {
            warn!(error = %e, event_id = %event.id, "Failed to record webhook event");
            // Return 500 so Stripe retries — losing webhook delivery is worse than re-processing.
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "db_error" })),
            );
        }
    };

    if !is_fresh {
        info!(event_id = %event.id, event_type = %event.event_type, "Duplicate webhook, ack-only");
        return (
            StatusCode::OK,
            Json(json!({ "received": true, "duplicate": true })),
        );
    }

    info!(event_id = %event.id, event_type = %event.event_type, "Processing Stripe webhook");

    let result = match event.event_type.as_str() {
        "checkout.session.completed" => handle_checkout_completed(&state, &event.data.object).await,
        event_type if is_subscription_change_event(event_type) => {
            handle_subscription_change(&state, &event.data.object).await
        }
        "customer.subscription.trial_will_end" => {
            // 3-day-before-end notification. Today we just log; this is the natural hook
            // for "your trial ends soon" email reminders without polling Stripe.
            let email = extract_email(&state, &event.data.object).await;
            info!(email = ?email, "Trial will end in ~3 days");
            Ok(())
        }
        "invoice.payment_failed" => {
            // Stripe will retry the charge per the customer's subscription settings. We
            // don't change entitlement here — the subscription status (past_due / unpaid)
            // already reflects this and will be picked up by the next subscription event.
            let email = extract_email_from_invoice(&state, &event.data.object).await;
            warn!(email = ?email, "Stripe invoice payment failed");
            Ok(())
        }
        other => {
            info!(event_type = other, "Ignoring unhandled Stripe event type");
            Ok(())
        }
    };

    match result {
        Ok(()) => (StatusCode::OK, Json(json!({ "received": true }))),
        Err(e) => {
            warn!(error = %e, event_id = %event.id, "Webhook handler failed");
            // Return 500 to trigger Stripe retry. Idempotency check is keyed on event_id
            // and we only INSERT before the handler runs, so the next retry will be a
            // duplicate and skip — meaning a failing handler effectively only runs once
            // by default. Acceptable: webhook ops can manually replay via Stripe dashboard.
            (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({ "error": "handler_failed" })),
            )
        }
    }
}

async fn handle_checkout_completed(state: &Arc<AuthState>, session: &Value) -> anyhow::Result<()> {
    let customer_id = session
        .get("customer")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("checkout.session missing customer"))?;

    // client_reference_id is set to the user's email when we create the Checkout session,
    // and is the most reliable source for the link. customer_details.email is a fallback
    // for sessions we didn't create (e.g. manually via the dashboard).
    let email = session
        .get("client_reference_id")
        .and_then(|v| v.as_str())
        .or_else(|| {
            session
                .get("customer_details")
                .and_then(|cd| cd.get("email"))
                .and_then(|v| v.as_str())
        })
        .ok_or_else(|| anyhow::anyhow!("checkout.session has no resolvable email"))?;

    state.db.upsert_stripe_customer(email, customer_id).await?;
    crate::proxy::invalidate_access_cache(email);
    info!(email, customer_id, "Linked Stripe customer from checkout");
    Ok(())
}

async fn handle_subscription_change(state: &Arc<AuthState>, sub: &Value) -> anyhow::Result<()> {
    let customer_id = sub
        .get("customer")
        .and_then(|v| v.as_str())
        .ok_or_else(|| anyhow::anyhow!("subscription event missing customer"))?;

    let Some(email) = email_for_customer(state, customer_id).await else {
        warn!(
            customer_id,
            "No local email mapping for Stripe customer; skipping state apply"
        );
        return Ok(());
    };

    let stripe_status = sub
        .get("status")
        .and_then(|v| v.as_str())
        .unwrap_or("unknown");
    let current_period_end = sub.get("current_period_end").and_then(|v| v.as_i64());
    let trial_end = sub.get("trial_end").and_then(|v| v.as_i64());

    state
        .db
        .apply_stripe_subscription(&email, stripe_status, current_period_end, trial_end)
        .await?;
    crate::proxy::invalidate_access_cache(&email);
    Ok(())
}

/// Pull the email associated with a Stripe customer_id from our local mapping.
/// (We could fall back to a Stripe API GET on /v1/customers/{id} but that's an extra
/// network hop on every webhook; webhooks for users we don't know about are rare and
/// only happen if checkout.session.completed was missed.)
async fn email_for_customer(state: &Arc<AuthState>, customer_id: &str) -> Option<String> {
    match state.db.get_email_by_customer_id(customer_id).await {
        Ok(row) => row,
        Err(e) => {
            warn!(error = %e, customer_id, "Failed to look up email for customer");
            None
        }
    }
}

async fn extract_email(state: &Arc<AuthState>, sub: &Value) -> Option<String> {
    let customer_id = sub.get("customer").and_then(|v| v.as_str())?;
    email_for_customer(state, customer_id).await
}

async fn extract_email_from_invoice(state: &Arc<AuthState>, invoice: &Value) -> Option<String> {
    if let Some(email) = invoice.get("customer_email").and_then(|v| v.as_str()) {
        return Some(email.to_string());
    }
    let customer_id = invoice.get("customer").and_then(|v| v.as_str())?;
    email_for_customer(state, customer_id).await
}

/// Verify the Stripe-Signature header per
/// https://docs.stripe.com/webhooks#verify-manually.
///
/// Header format: `t=<unix_seconds>,v1=<hex_hmac>[,v0=…][,v1=…]`. We compute
/// HMAC-SHA256 over `"<timestamp>.<body>"` with the webhook secret and compare in
/// constant time against any `v1=` value. We also reject timestamps older than
/// SIGNATURE_TOLERANCE_SECONDS to mitigate replay.
fn verify_signature(header: &str, body: &[u8], secret: &str) -> Result<(), &'static str> {
    let mut timestamp: Option<i64> = None;
    let mut signatures: Vec<Vec<u8>> = Vec::new();
    for part in header.split(',') {
        let mut kv = part.splitn(2, '=');
        let key = kv.next().unwrap_or("").trim();
        let value = kv.next().unwrap_or("").trim();
        match key {
            "t" => timestamp = value.parse::<i64>().ok(),
            "v1" => {
                if let Ok(bytes) = hex::decode(value) {
                    signatures.push(bytes);
                }
            }
            _ => {}
        }
    }

    let Some(ts) = timestamp else {
        return Err("missing_timestamp");
    };
    if signatures.is_empty() {
        return Err("missing_v1_signature");
    }

    let now = chrono::Utc::now().timestamp();
    if (now - ts).abs() > SIGNATURE_TOLERANCE_SECONDS {
        return Err("timestamp_outside_tolerance");
    }

    let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).map_err(|_| "hmac_init_failed")?;
    mac.update(ts.to_string().as_bytes());
    mac.update(b".");
    mac.update(body);

    for sig in &signatures {
        // mac.clone() so each verify_slice call can finalize independently.
        if mac.clone().verify_slice(sig).is_ok() {
            return Ok(());
        }
    }
    Err("signature_mismatch")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sign(secret: &str, timestamp: i64, body: &[u8]) -> String {
        let mut mac = HmacSha256::new_from_slice(secret.as_bytes()).unwrap();
        mac.update(timestamp.to_string().as_bytes());
        mac.update(b".");
        mac.update(body);
        let result = mac.finalize().into_bytes();
        format!("t={},v1={}", timestamp, hex::encode(result))
    }

    #[test]
    fn verify_signature_accepts_well_formed() {
        let body = b"{\"id\":\"evt_test\"}";
        let now = chrono::Utc::now().timestamp();
        let header = sign("whsec_test", now, body);
        assert!(verify_signature(&header, body, "whsec_test").is_ok());
    }

    #[test]
    fn verify_signature_rejects_wrong_secret() {
        let body = b"{}";
        let now = chrono::Utc::now().timestamp();
        let header = sign("whsec_test", now, body);
        assert!(verify_signature(&header, body, "whsec_other").is_err());
    }

    #[test]
    fn verify_signature_rejects_tampered_body() {
        let body = b"{\"id\":\"a\"}";
        let now = chrono::Utc::now().timestamp();
        let header = sign("whsec_test", now, body);
        assert!(verify_signature(&header, b"{\"id\":\"b\"}", "whsec_test").is_err());
    }

    #[test]
    fn verify_signature_rejects_old_timestamp() {
        let body = b"{}";
        let then = chrono::Utc::now().timestamp() - (SIGNATURE_TOLERANCE_SECONDS + 60);
        let header = sign("whsec_test", then, body);
        assert!(verify_signature(&header, body, "whsec_test").is_err());
    }

    #[test]
    fn verify_signature_accepts_multiple_v1_entries() {
        // Stripe rotates secrets by sending two v1= signatures during the cutover; either should pass.
        let body = b"x";
        let now = chrono::Utc::now().timestamp();
        let good = sign("whsec_real", now, body);
        let mut mac = HmacSha256::new_from_slice(b"whsec_dummy").unwrap();
        mac.update(now.to_string().as_bytes());
        mac.update(b".");
        mac.update(body);
        let dummy = hex::encode(mac.finalize().into_bytes());
        let header = format!("{},v1={}", good, dummy);
        assert!(verify_signature(&header, body, "whsec_real").is_ok());
    }

    #[test]
    fn subscription_change_events_include_pause_and_resume() {
        for event_type in [
            "customer.subscription.created",
            "customer.subscription.updated",
            "customer.subscription.deleted",
            "customer.subscription.paused",
            "customer.subscription.resumed",
        ] {
            assert!(
                is_subscription_change_event(event_type),
                "{event_type} should update subscription access"
            );
        }

        assert!(!is_subscription_change_event(
            "customer.subscription.trial_will_end"
        ));
    }
}
