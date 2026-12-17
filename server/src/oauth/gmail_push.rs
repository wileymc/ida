//! Authenticated Pub/Sub notifications only schedule work. The Gmail history
//! checkpoint, never the untrusted notification historyId, drives ingestion.
use super::*;
use jsonwebtoken::{decode, decode_header, jwk::JwkSet, Algorithm, DecodingKey, Validation};
use std::time::{Duration as StdDuration, Instant};

static GOOGLE_KEYS: LazyLock<TokioMutex<Option<(Instant, JwkSet)>>> =
    LazyLock::new(|| TokioMutex::new(None));

#[derive(Deserialize)]
struct Claims {
    email: String,
    email_verified: bool,
}

async fn authenticated(headers: &HeaderMap) -> Result<(), StatusCode> {
    let audience =
        std::env::var("GMAIL_PUSH_AUDIENCE").map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    let service_account =
        std::env::var("GMAIL_PUSH_SERVICE_ACCOUNT").map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
    if audience.is_empty() || service_account.is_empty() {
        return Err(StatusCode::SERVICE_UNAVAILABLE);
    }
    let token = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .filter(|token| token.len() <= 16384)
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let header = decode_header(token).map_err(|_| StatusCode::UNAUTHORIZED)?;
    if header.alg != Algorithm::RS256 {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let kid = header.kid.ok_or(StatusCode::UNAUTHORIZED)?;
    let mut cache = GOOGLE_KEYS.lock().await;
    let reload = cache.as_ref().is_none_or(|(at, keys)| {
        at.elapsed() > StdDuration::from_secs(3600)
            || (keys.find(&kid).is_none() && at.elapsed() > StdDuration::from_secs(60))
    });
    if reload {
        let response = GOOGLE_API_CLIENT
            .get("https://www.googleapis.com/oauth2/v3/certs")
            .send()
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?
            .error_for_status()
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        let keys = response
            .json::<JwkSet>()
            .await
            .map_err(|_| StatusCode::SERVICE_UNAVAILABLE)?;
        *cache = Some((Instant::now(), keys));
    }
    let key = cache
        .as_ref()
        .and_then(|(_, keys)| keys.find(&kid))
        .ok_or(StatusCode::UNAUTHORIZED)?;
    let key = DecodingKey::from_jwk(key).map_err(|_| StatusCode::UNAUTHORIZED)?;
    verify(token, &key, &audience, &service_account)
}

fn verify(
    token: &str,
    key: &DecodingKey,
    audience: &str,
    service_account: &str,
) -> Result<(), StatusCode> {
    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_audience(&[audience]);
    validation.set_issuer(&["https://accounts.google.com", "accounts.google.com"]);
    let claims = decode::<Claims>(token, key, &validation)
        .map_err(|_| StatusCode::UNAUTHORIZED)?
        .claims;
    if !claims.email_verified || claims.email != service_account {
        return Err(StatusCode::UNAUTHORIZED);
    }
    Ok(())
}

#[derive(Deserialize)]
struct Envelope {
    message: PushMessage,
    subscription: String,
}
#[derive(Deserialize)]
struct PushMessage {
    data: String,
}
#[derive(Deserialize)]
struct Notification {
    #[serde(rename = "emailAddress")]
    email: String,
    #[serde(rename = "historyId")]
    _history_id: String,
}

async fn notifications(
    State(state): State<Arc<AuthState>>,
    headers: HeaderMap,
    Json(envelope): Json<Envelope>,
) -> StatusCode {
    if let Err(status) = authenticated(&headers).await {
        return status;
    }
    if std::env::var("GMAIL_PUBSUB_SUBSCRIPTION").ok().as_deref()
        != Some(envelope.subscription.as_str())
    {
        return StatusCode::FORBIDDEN;
    }
    let notification = base64::engine::general_purpose::STANDARD
        .decode(&envelope.message.data)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Notification>(&bytes).ok());
    let Some(notification) = notification else {
        return StatusCode::BAD_REQUEST;
    };
    // At-least-once and out-of-order delivery are harmless; do not advance a
    // checkpoint, release a worker's lease, or reconnect a disconnected mailbox.
    match sqlx::query("UPDATE gmail_connections SET next_sync_at=0 WHERE mailbox_email=$1 AND status NOT IN ('disconnected','reconnect_required')")
        .bind(notification.email.trim().to_ascii_lowercase()).execute(state.db.get_pool()).await {
        Ok(_) => StatusCode::NO_CONTENT,
        Err(_) => StatusCode::SERVICE_UNAVAILABLE,
    }
}

pub fn router() -> Router<Arc<AuthState>> {
    Router::new().route("/api/gmail/notifications", post(notifications))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn push_requires_valid_signature_expiry_audience_issuer_and_verified_service_account() {
        use jsonwebtoken::{encode, EncodingKey, Header};
        let pair = openssl::rsa::Rsa::generate(2048).unwrap();
        let signing = EncodingKey::from_rsa_pem(&pair.private_key_to_pem().unwrap()).unwrap();
        let key = DecodingKey::from_rsa_pem(&pair.public_key_to_pem().unwrap()).unwrap();
        let mut claims = serde_json::json!({"aud":"https://ida.test/api/gmail/notifications","iss":"https://accounts.google.com",
            "email":"push@example.iam.gserviceaccount.com","email_verified":true,"exp":Utc::now().timestamp()+3600});
        let sign = |claims: &serde_json::Value| {
            encode(&Header::new(Algorithm::RS256), claims, &signing).unwrap()
        };
        let audience = "https://ida.test/api/gmail/notifications";
        let email = "push@example.iam.gserviceaccount.com";
        assert!(verify(&sign(&claims), &key, audience, email).is_ok());
        assert!(verify(&sign(&claims), &key, "wrong-audience", email).is_err());
        assert!(verify(
            &sign(&claims),
            &key,
            audience,
            "other@example.iam.gserviceaccount.com"
        )
        .is_err());
        claims["email_verified"] = serde_json::json!(false);
        assert!(verify(&sign(&claims), &key, audience, email).is_err());
        claims["email_verified"] = serde_json::json!(true);
        claims["iss"] = serde_json::json!("https://attacker.test");
        assert!(verify(&sign(&claims), &key, audience, email).is_err());
        claims["iss"] = serde_json::json!("https://accounts.google.com");
        claims["exp"] = serde_json::json!(Utc::now().timestamp() - 3600);
        assert!(verify(&sign(&claims), &key, audience, email).is_err());
        let forged = encode(
            &Header::new(Algorithm::HS256),
            &claims,
            &EncodingKey::from_secret(b"wrong-key"),
        )
        .unwrap();
        assert!(verify(&forged, &key, audience, email).is_err());
    }

    #[tokio::test]
    async fn missing_authorization_is_never_accepted() {
        assert!(authenticated(&HeaderMap::new()).await.is_err());
    }
}
