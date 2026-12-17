use super::ApiError;
use crate::{
    auth::{AuthState, AuthenticatedUser},
    db::CloudDB,
};
use axum::{
    extract::{FromRequestParts, Path, Request, State},
    http::StatusCode,
    middleware::Next,
    response::{IntoResponse, Response},
    routing::{delete, get},
    Extension, Json, Router,
};
use rand::RngCore;
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::Arc;

pub async fn initialize_schema(db: &CloudDB) -> anyhow::Result<()> {
    sqlx::raw_sql(
        "CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, owner_email TEXT NOT NULL,
      name TEXT NOT NULL, scopes TEXT[] NOT NULL, created_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL, revoked_at BIGINT
    ); CREATE INDEX IF NOT EXISTS api_tokens_owner ON api_tokens(owner_email);
    CREATE TABLE IF NOT EXISTS api_device_grants (
      device_hash TEXT PRIMARY KEY,user_code TEXT NOT NULL UNIQUE,name TEXT NOT NULL,
      scopes TEXT[] NOT NULL,token_days BIGINT NOT NULL,expires_at BIGINT NOT NULL,
      csrf_hash TEXT,csrf_email TEXT,approved_email TEXT,last_poll_at BIGINT NOT NULL DEFAULT 0
    );
    REVOKE ALL ON api_tokens,api_device_grants FROM ida_workspace_runtime;",
    )
    .execute(db.get_pool())
    .await?;
    Ok(())
}

#[derive(Clone)]
pub struct TokenIdentity {
    pub id: String,
    pub scopes: Vec<String>,
}
pub fn token_hash(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}
fn secret() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    format!("ida_pat_{}", hex::encode(bytes))
}

pub async fn authenticate(
    State(state): State<Arc<AuthState>>,
    request: Request,
    next: Next,
) -> Response {
    match authenticate_request(&state, request).await {
        Ok(request) => next.run(request).await,
        Err(e) => e.into_response(),
    }
}
async fn authenticate_request(
    state: &Arc<AuthState>,
    request: Request,
) -> Result<Request, ApiError> {
    let (mut parts, body) = request.into_parts();
    let token = parts
        .headers
        .get("authorization")
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.strip_prefix("Bearer "));
    if let Some(token) = token.filter(|t| t.starts_with("ida_pat_")) {
        let row: Option<(String,String,Vec<String>)> = sqlx::query_as("SELECT id, owner_email, scopes FROM api_tokens WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at>$2")
            .bind(token_hash(token)).bind(chrono::Utc::now().timestamp()).fetch_optional(state.db.get_pool()).await?;
        let (id, email, scopes) = row.ok_or_else(|| {
            ApiError(
                StatusCode::UNAUTHORIZED,
                "invalid_token",
                "Token expired, revoked, or invalid".into(),
            )
        })?;
        super::limits::check(format!("user:{email}"), 600)?;
        let user = state
            .db
            .get_user_by_email(&email)
            .await
            .map_err(ApiError::internal)?
            .filter(|u| !u.blocked)
            .ok_or_else(ApiError::forbidden)?;
        let original = parts
            .extensions
            .get::<axum::extract::OriginalUri>()
            .map(|v| v.0.path())
            .unwrap_or(parts.uri.path())
            .to_string();
        let path = original.as_str();
        let required = if parts.method == axum::http::Method::DELETE
            && path.ends_with(&format!("/tokens/{id}"))
        {
            vec!["read"]
        } else {
            required_scopes(&parts.method, path)
        };
        if required
            .iter()
            .any(|scope| !scopes.iter().any(|s| s == scope))
        {
            return Err(ApiError::forbidden());
        }
        if path.contains("/google/") {
            if !scopes.iter().any(|s| s == "integrations") {
                return Err(ApiError::forbidden());
            }
            // A PAT must never be forwarded to Google as an OAuth credential.
            // Resolve the caller's own connected session, then use the existing
            // refresh-token path in the product integration handlers.
            let session = state
                .db
                .get_latest_calendar_web_session_token_for_email(&email)
                .await
                .map_err(ApiError::internal)?
                .ok_or_else(|| {
                    ApiError(
                        StatusCode::CONFLICT,
                        "integration_not_connected",
                        "Sign in to IDA with Google to connect Gmail and Calendar".into(),
                    )
                })?;
            parts.headers.remove("authorization");
            parts.headers.insert(
                "cookie",
                format!("ida_session={session}")
                    .parse()
                    .map_err(ApiError::internal)?,
            );
        }
        let org_ids = state
            .db
            .get_user_organizations(&email)
            .await
            .map_err(ApiError::internal)?;
        let mut writable_orgs = Vec::new();
        for org in &org_ids {
            if state
                .db
                .has_write_permission(&email, org)
                .await
                .map_err(ApiError::internal)?
            {
                writable_orgs.push(org.clone());
            }
        }
        parts.extensions.insert(AuthenticatedUser {
            email,
            name: user.name,
            username: user.username,
            role: user.role,
            picture: user.picture,
            org_ids,
            writable_orgs,
        });
        parts.extensions.insert(TokenIdentity { id, scopes });
    } else {
        let user = AuthenticatedUser::from_request_parts(&mut parts, state)
            .await
            .map_err(|_| {
                ApiError(
                    StatusCode::UNAUTHORIZED,
                    "unauthorized",
                    "Sign in with an IDA API token or Google bearer token".into(),
                )
            })?;
        if state
            .db
            .get_user_by_email(&user.email)
            .await
            .map_err(ApiError::internal)?
            .is_some_and(|u| u.blocked)
        {
            return Err(ApiError::forbidden());
        }
        super::limits::check(format!("user:{}", user.email), 600)?;
        parts.extensions.insert(user);
    }
    Ok(Request::from_parts(parts, body))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateToken {
    pub name: String,
    #[serde(default = "default_scopes")]
    pub scopes: Vec<String>,
    #[serde(default = "default_days")]
    pub expires_in_days: i64,
}
fn default_scopes() -> Vec<String> {
    vec!["read".into(), "write".into()]
}
fn default_days() -> i64 {
    90
}
pub fn validate_token_request(request: &CreateToken) -> Result<(), ApiError> {
    if request.name.trim().is_empty() || request.name.len() > 100 {
        return Err(ApiError::bad("name must contain 1–100 characters"));
    }
    if !(1..=365).contains(&request.expires_in_days) {
        return Err(ApiError::bad("expires_in_days must be 1–365"));
    }
    if request.scopes.is_empty()
        || request
            .scopes
            .iter()
            .any(|s| !matches!(s.as_str(), "read" | "write" | "admin" | "integrations"))
    {
        return Err(ApiError::bad(
            "scopes must contain read, write, admin, or integrations",
        ));
    }
    Ok(())
}
async fn create_token(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    identity: Option<Extension<TokenIdentity>>,
    Json(request): Json<CreateToken>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    // A delegated agent credential cannot mint replacement or more powerful credentials.
    if identity.is_some() {
        return Err(ApiError::forbidden());
    }
    validate_token_request(&request)?;
    let token = secret();
    let id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp();
    let expires_at = now + request.expires_in_days * 86400;
    sqlx::query("INSERT INTO api_tokens (id,token_hash,owner_email,name,scopes,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)")
        .bind(&id).bind(token_hash(&token)).bind(&user.email).bind(request.name.trim()).bind(&request.scopes).bind(now).bind(expires_at).execute(state.db.get_pool()).await?;
    Ok((
        StatusCode::CREATED,
        Json(
            json!({"data":{"id":id,"token":token,"name":request.name.trim(),"scopes":request.scopes,"expires_at":expires_at}}),
        ),
    ))
}
async fn list_tokens(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<Value>, ApiError> {
    let rows:Vec<(String,String,Vec<String>,i64,i64,Option<i64>)>=sqlx::query_as("SELECT id,name,scopes,created_at,expires_at,revoked_at FROM api_tokens WHERE owner_email=$1 ORDER BY created_at DESC,id").bind(&user.email).fetch_all(state.db.get_pool()).await?;
    Ok(Json(
        json!({"data":rows.into_iter().map(|(id,name,scopes,created_at,expires_at,revoked_at)|json!({"id":id,"name":name,"scopes":scopes,"created_at":created_at,"expires_at":expires_at,"revoked_at":revoked_at})).collect::<Vec<_>>()}),
    ))
}
async fn revoke_token(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let result = sqlx::query(
        "UPDATE api_tokens SET revoked_at=COALESCE(revoked_at,$3) WHERE id=$1 AND owner_email=$2",
    )
    .bind(&id)
    .bind(&user.email)
    .bind(chrono::Utc::now().timestamp())
    .execute(state.db.get_pool())
    .await?;
    if result.rows_affected() == 0 {
        return Err(ApiError::missing());
    }
    Ok(Json(json!({"data":{"id":id,"revoked":true}})))
}
pub fn token_router() -> Router<Arc<AuthState>> {
    Router::new()
        .route("/tokens", get(list_tokens).post(create_token))
        .route("/tokens/{id}", delete(revoke_token))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct DevicePoll {
    device_code: String,
}
#[derive(Deserialize)]
struct DeviceQuery {
    user_code: String,
}
#[derive(Deserialize)]
struct DeviceApproval {
    user_code: String,
    csrf: String,
}

pub fn device_router() -> Router<Arc<AuthState>> {
    Router::new()
        .route("/auth/device", axum::routing::post(start_device))
        .route("/auth/device/poll", axum::routing::post(poll_device))
        .route(
            "/auth/device/approve",
            get(show_device).post(approve_device),
        )
}
async fn start_device(
    State(state): State<Arc<AuthState>>,
    Json(request): Json<CreateToken>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    validate_token_request(&request)?;
    let device_code = secret();
    let user_code = hex::encode(rand::random::<[u8; 6]>()).to_uppercase();
    let expires_at = chrono::Utc::now().timestamp() + 600;
    sqlx::query("DELETE FROM api_device_grants WHERE expires_at<$1")
        .bind(chrono::Utc::now().timestamp())
        .execute(state.db.get_pool())
        .await?;
    sqlx::query("INSERT INTO api_device_grants(device_hash,user_code,name,scopes,token_days,expires_at) VALUES($1,$2,$3,$4,$5,$6)")
        .bind(token_hash(&device_code)).bind(&user_code).bind(request.name.trim()).bind(&request.scopes).bind(request.expires_in_days).bind(expires_at).execute(state.db.get_pool()).await?;
    Ok((
        StatusCode::CREATED,
        Json(
            json!({"device_code":device_code,"user_code":user_code,"verification_uri":format!("/api/v1/auth/device/approve?user_code={user_code}"),"expires_in":600,"interval":3}),
        ),
    ))
}
fn html_escape(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
fn approval_html(title: &str, body: String) -> Response {
    let nonce = secret();
    let html = include_str!("device_approval.html")
        .replace("{{STYLE_NONCE}}", &nonce)
        .replace("{{TITLE}}", &html_escape(title))
        .replacen("{{CONTENT}}", &body, 1);
    let mut response = axum::response::Html(html).into_response();
    response.headers_mut().insert(
        "content-security-policy",
        format!("default-src 'none'; style-src 'nonce-{nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'")
            .parse()
            .unwrap(),
    );
    response
        .headers_mut()
        .insert("x-frame-options", "DENY".parse().unwrap());
    response
        .headers_mut()
        .insert("referrer-policy", "no-referrer".parse().unwrap());
    response
}
async fn show_device(
    State(state): State<Arc<AuthState>>,
    user: Result<AuthenticatedUser, crate::auth::AuthError>,
    axum::extract::Query(query): axum::extract::Query<DeviceQuery>,
) -> Result<Response, ApiError> {
    if query.user_code.len() != 12 || !query.user_code.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ApiError::bad("Invalid approval code"));
    }
    let user = match user {
        Ok(user) => user,
        Err(_) => {
            let destination = format!("/api/v1/auth/device/approve?user_code={}", query.user_code);
            let encoded = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("return_to", &destination)
                .finish();
            return Ok(
                axum::response::Redirect::to(&format!("/api/auth/login?{encoded}")).into_response(),
            );
        }
    };
    let csrf = secret();
    let grant:Option<(String,i64)>=sqlx::query_as("UPDATE api_device_grants SET csrf_hash=$2,csrf_email=$3 WHERE user_code=$1 AND expires_at>$4 AND approved_email IS NULL RETURNING name,token_days")
        .bind(&query.user_code).bind(token_hash(&csrf)).bind(&user.email).bind(chrono::Utc::now().timestamp()).fetch_optional(state.db.get_pool()).await?;
    let (name, days) = grant.ok_or_else(ApiError::missing)?;
    Ok(approval_html(
        &format!("Connect {name}"),
        format!(
            r#"<p class="instruction">Confirm this code matches your terminal.</p>
            <p class="code">{user_code}</p>
            <form method="post">
              <input type="hidden" name="user_code" value="{user_code}">
              <input type="hidden" name="csrf" value="{csrf}">
              <button type="submit" class="btn-primary">Authorize CLI</button>
            </form>
            <p class="account">{email}<span class="duration">{days}-day access</span></p>"#,
            email = html_escape(&user.email),
            user_code = query.user_code,
        ),
    ))
}
async fn approve_device(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    axum::Form(request): axum::Form<DeviceApproval>,
) -> Result<Response, ApiError> {
    if state
        .db
        .get_user_by_email(&user.email)
        .await
        .map_err(ApiError::internal)?
        .is_none_or(|u| u.blocked)
    {
        return Err(ApiError::forbidden());
    }
    let result=sqlx::query("UPDATE api_device_grants SET approved_email=$4,csrf_hash=NULL WHERE user_code=$1 AND csrf_hash=$2 AND csrf_email=$4 AND expires_at>$3 AND approved_email IS NULL")
        .bind(&request.user_code).bind(token_hash(&request.csrf)).bind(chrono::Utc::now().timestamp()).bind(&user.email).execute(state.db.get_pool()).await?;
    if result.rows_affected() != 1 {
        return Err(ApiError::forbidden());
    }
    Ok(approval_html(
        "You're connected",
        "<p>Return to your terminal. You can close this tab.</p>".into(),
    ))
}
async fn poll_device(
    State(state): State<Arc<AuthState>>,
    Json(request): Json<DevicePoll>,
) -> Result<Json<Value>, ApiError> {
    let now = chrono::Utc::now().timestamp();
    let hash = token_hash(&request.device_code);
    let mut tx = state.db.get_pool().begin().await?;
    let row:Option<(String,Vec<String>,i64,Option<String>,i64)>=sqlx::query_as("SELECT name,scopes,token_days,approved_email,last_poll_at FROM api_device_grants WHERE device_hash=$1 AND expires_at>$2 FOR UPDATE")
        .bind(&hash).bind(now).fetch_optional(&mut *tx).await?;
    let (name, scopes, days, email, last_poll) = row.ok_or_else(|| {
        ApiError(
            StatusCode::BAD_REQUEST,
            "expired_token",
            "Device login expired or already consumed; start again".into(),
        )
    })?;
    if now - last_poll < 3 {
        return Err(ApiError(
            StatusCode::TOO_MANY_REQUESTS,
            "slow_down",
            "Poll no more than once every three seconds".into(),
        ));
    }
    sqlx::query("UPDATE api_device_grants SET last_poll_at=$2 WHERE device_hash=$1")
        .bind(&hash)
        .bind(now)
        .execute(&mut *tx)
        .await?;
    let Some(email) = email else {
        tx.commit().await?;
        return Err(ApiError(
            StatusCode::BAD_REQUEST,
            "authorization_pending",
            "Waiting for browser approval".into(),
        ));
    };
    let blocked: bool =
        sqlx::query_scalar("SELECT blocked FROM users WHERE LOWER(email)=LOWER($1)")
            .bind(&email)
            .fetch_one(&mut *tx)
            .await?;
    if blocked {
        return Err(ApiError::forbidden());
    }
    let token = secret();
    let id = uuid::Uuid::new_v4().to_string();
    let expires_at = now + days * 86400;
    sqlx::query("INSERT INTO api_tokens(id,token_hash,owner_email,name,scopes,created_at,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)")
        .bind(&id).bind(token_hash(&token)).bind(&email).bind(&name).bind(&scopes).bind(now).bind(expires_at).execute(&mut *tx).await?;
    sqlx::query("DELETE FROM api_device_grants WHERE device_hash=$1")
        .bind(&hash)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(Json(
        json!({"data":{"id":id,"token":token,"name":name,"scopes":scopes,"expires_at":expires_at}}),
    ))
}

pub async fn me(
    user: AuthenticatedUser,
    identity: Option<Extension<TokenIdentity>>,
) -> Json<Value> {
    let mut value = serde_json::to_value(user).expect("Serializable user");
    if let Some(Extension(identity)) = identity {
        value["api_token"] = json!({"id":identity.id,"scopes":identity.scopes});
    }
    Json(value)
}

pub fn required_scopes(method: &axum::http::Method, path: &str) -> Vec<&'static str> {
    let read = matches!(*method, axum::http::Method::GET | axum::http::Method::HEAD);
    let mut scopes = vec![if read { "read" } else { "write" }];
    if !read && (path.ends_with("/send-org-invite") || path.ends_with("/comment-imports")) {
        scopes.push("admin");
    }
    if path.contains("/google/") || path.contains("/integrations/") || path.contains("/enrichment/")
    {
        scopes.push("integrations");
    }
    scopes
}
