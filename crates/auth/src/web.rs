//! Google web sign-in using IDA's shared identity validation. Storage and credentials
//! belong to the consuming application; no IDA users, scopes or credentials are imported.
use axum::{
    extract::{Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Redirect, Response},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::{collections::BTreeSet, sync::Arc};

#[derive(Clone)]
pub struct GoogleConfig {
    pub client_id: String,
    pub client_secret: String,
    pub origin: String,
    pub workspace: String,
    pub scope: String,
    pub allowed_emails: BTreeSet<String>,
}
impl GoogleConfig {
    pub fn validate(&self) -> anyhow::Result<()> {
        let origin = url::Url::parse(&self.origin)?;
        anyhow::ensure!(
            origin.origin().ascii_serialization() == self.origin,
            "AUTH_ORIGIN must be an origin without path/trailing slash"
        );
        let local = matches!(origin.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        anyhow::ensure!(
            origin.scheme() == "https" || (origin.scheme() == "http" && local),
            "HTTPS required outside localhost"
        );
        anyhow::ensure!(
            !self.client_id.is_empty()
                && !self.client_secret.is_empty()
                && !self.scope.is_empty()
                && !self.allowed_emails.is_empty(),
            "OAuth credentials, scope and explicit allowed emails required"
        );
        anyhow::ensure!(
            self.allowed_emails
                .iter()
                .all(|e| e == &e.trim().to_lowercase() && e.contains('@')),
            "Allowed emails must be normalized"
        );
        Ok(())
    }
    fn secure(&self) -> bool {
        self.origin.starts_with("https://")
    }
    fn redirect(&self) -> String {
        format!("{}/api/auth/callback", self.origin)
    }
}
#[derive(Clone)]
pub struct WebAuth {
    pool: PgPool,
    config: Arc<GoogleConfig>,
    pub workspaces: crate::workspace::WorkspaceStore,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Identity {
    pub email: String,
    pub name: String,
    pub picture: Option<String>,
    pub workspace: String,
    pub scope: String,
}
impl WebAuth {
    pub async fn new(pool: PgPool, config: GoogleConfig) -> anyhow::Result<Self> {
        config.validate()?;
        sqlx::raw_sql("CREATE TABLE IF NOT EXISTS foundation_auth_sessions (token_hash TEXT PRIMARY KEY, identity JSONB NOT NULL, expires_at TIMESTAMPTZ NOT NULL); CREATE TABLE IF NOT EXISTS foundation_auth_states (token_hash TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL)").execute(&pool).await?;
        let workspaces = crate::workspace::WorkspaceStore::new(pool.clone());
        workspaces
            .initialize(
                &config.scope,
                &config.workspace,
                &config.allowed_emails.iter().cloned().collect::<Vec<_>>(),
            )
            .await?;
        Ok(Self {
            workspaces,
            pool,
            config: Arc::new(config),
        })
    }
    pub async fn identity(&self, headers: &HeaderMap) -> Result<Identity, StatusCode> {
        let token = cookie(headers, "ida_session").ok_or(StatusCode::UNAUTHORIZED)?;
        let identity:Option<serde_json::Value>=sqlx::query_scalar("SELECT identity FROM foundation_auth_sessions WHERE token_hash=$1 AND expires_at>NOW()")
            .bind(hash(&token)).fetch_optional(&self.pool).await.map_err(internal)?;
        let mut identity: Identity =
            serde_json::from_value(identity.ok_or(StatusCode::UNAUTHORIZED)?).map_err(internal)?;
        if identity.scope != self.config.scope {
            return Err(StatusCode::FORBIDDEN);
        }
        let member = self
            .workspaces
            .membership(&identity.scope, &identity.email)
            .await
            .map_err(|_| StatusCode::FORBIDDEN)?;
        identity.workspace = self
            .workspaces
            .name(&identity.scope)
            .await
            .map_err(|_| StatusCode::INTERNAL_SERVER_ERROR)?;
        if !member.name.is_empty() {
            identity.name = member.name;
        }
        Ok(identity)
    }
    pub fn check_write_origin(&self, headers: &HeaderMap) -> Result<(), StatusCode> {
        if headers.get(header::ORIGIN).and_then(|v| v.to_str().ok())
            != Some(self.config.origin.as_str())
        {
            return Err(StatusCode::FORBIDDEN);
        }
        Ok(())
    }
    pub fn router(&self) -> Router {
        Router::new()
            .route("/api/auth/login", get(login))
            .route("/api/auth/callback", get(callback))
            .route("/api/auth/logout", post(logout))
            .route("/api/auth/me", get(me))
            .route(
                "/api/auth/config",
                get(|| async { Json(serde_json::json!({"mode":"google"})) }),
            )
            .with_state(self.clone())
    }
}
fn internal(error: impl std::fmt::Display) -> StatusCode {
    tracing::error!(%error,"Authentication storage failure");
    StatusCode::INTERNAL_SERVER_ERROR
}
fn random() -> String {
    format!(
        "{}{}",
        uuid::Uuid::new_v4().simple(),
        uuid::Uuid::new_v4().simple()
    )
}
fn hash(value: &str) -> String {
    format!("{:x}", Sha256::digest(value.as_bytes()))
}
fn cookie(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|p| {
            let (k, v) = p.trim().split_once('=')?;
            (k == name && !v.is_empty()).then(|| v.to_owned())
        })
}
fn set_cookie(name: &str, value: &str, path: &str, age: u32, secure: bool) -> String {
    format!(
        "{name}={value}; Path={path}; HttpOnly; SameSite=Lax; Max-Age={age}{}",
        if secure { "; Secure" } else { "" }
    )
}
async fn login(State(auth): State<WebAuth>) -> Result<Response, StatusCode> {
    let state = random();
    sqlx::query("DELETE FROM foundation_auth_states WHERE expires_at<=NOW()")
        .execute(&auth.pool)
        .await
        .map_err(internal)?;
    sqlx::query("INSERT INTO foundation_auth_states(token_hash,expires_at) VALUES($1,NOW()+INTERVAL '10 minutes')").bind(hash(&state)).execute(&auth.pool).await.map_err(internal)?;
    let mut url = url::Url::parse("https://accounts.google.com/o/oauth2/v2/auth").unwrap();
    url.query_pairs_mut().extend_pairs([
        ("client_id", auth.config.client_id.as_str()),
        ("redirect_uri", &auth.config.redirect()),
        ("response_type", "code"),
        ("scope", "openid email profile"),
        ("state", &state),
        ("prompt", "select_account"),
    ]);
    let mut response = Redirect::temporary(url.as_str()).into_response();
    response.headers_mut().insert(
        header::SET_COOKIE,
        set_cookie(
            "ida_oauth_state",
            &state,
            "/api/auth/callback",
            600,
            auth.config.secure(),
        )
        .parse()
        .unwrap(),
    );
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    Ok(response)
}
#[derive(Deserialize)]
struct Callback {
    code: Option<String>,
    state: Option<String>,
}
#[derive(Deserialize)]
struct Token {
    access_token: String,
}
async fn callback(
    State(auth): State<WebAuth>,
    headers: HeaderMap,
    Query(query): Query<Callback>,
) -> Result<Response, StatusCode> {
    let state = query.state.ok_or(StatusCode::BAD_REQUEST)?;
    if cookie(&headers, "ida_oauth_state").as_deref() != Some(state.as_str()) {
        return Err(StatusCode::BAD_REQUEST);
    }
    let consumed =
        sqlx::query("DELETE FROM foundation_auth_states WHERE token_hash=$1 AND expires_at>NOW()")
            .bind(hash(&state))
            .execute(&auth.pool)
            .await
            .map_err(internal)?
            .rows_affected();
    if consumed != 1 {
        return Err(StatusCode::BAD_REQUEST);
    }
    let code = query.code.ok_or(StatusCode::BAD_REQUEST)?;
    let response = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(internal)?
        .post("https://oauth2.googleapis.com/token")
        .form(&[
            ("code", code.as_str()),
            ("client_id", auth.config.client_id.as_str()),
            ("client_secret", auth.config.client_secret.as_str()),
            ("redirect_uri", &auth.config.redirect()),
            ("grant_type", "authorization_code"),
        ])
        .send()
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    if !response.status().is_success() {
        return Err(StatusCode::UNAUTHORIZED);
    }
    let token: Token = response.json().await.map_err(|_| StatusCode::BAD_GATEWAY)?;
    let (email, name, picture) = crate::validate_google_token(&token.access_token)
        .await
        .map_err(|_| StatusCode::UNAUTHORIZED)?;
    auth.workspaces
        .membership(&auth.config.scope, &email)
        .await
        .map_err(|_| StatusCode::FORBIDDEN)?;
    let identity = Identity {
        email,
        name,
        picture,
        scope: auth.config.scope.clone(),
        workspace: auth.config.workspace.clone(),
    };
    let session = random();
    sqlx::query("INSERT INTO foundation_auth_sessions(token_hash,identity,expires_at) VALUES($1,$2,NOW()+INTERVAL '12 hours')").bind(hash(&session)).bind(serde_json::to_value(identity).map_err(internal)?).execute(&auth.pool).await.map_err(internal)?;
    let mut response = Redirect::to("/").into_response();
    for c in [
        set_cookie("ida_session", &session, "/", 43200, auth.config.secure()),
        set_cookie(
            "ida_oauth_state",
            "",
            "/api/auth/callback",
            0,
            auth.config.secure(),
        ),
    ] {
        response
            .headers_mut()
            .append(header::SET_COOKIE, c.parse().unwrap());
    }
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "no-store".parse().unwrap());
    response
        .headers_mut()
        .insert(header::REFERRER_POLICY, "no-referrer".parse().unwrap());
    Ok(response)
}
async fn me(
    State(auth): State<WebAuth>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, StatusCode> {
    let identity = auth.identity(&headers).await?;
    let member = auth
        .workspaces
        .membership(&identity.scope, &identity.email)
        .await
        .map_err(|_| StatusCode::FORBIDDEN)?;
    let mut profile = serde_json::to_value(identity).map_err(internal)?;
    profile["can_write"] = serde_json::json!(member.role.can_write());
    Ok(([(header::CACHE_CONTROL, "no-store")], Json(profile)))
}
async fn logout(
    State(auth): State<WebAuth>,
    headers: HeaderMap,
) -> Result<impl IntoResponse, StatusCode> {
    auth.check_write_origin(&headers)?;
    if let Some(token) = cookie(&headers, "ida_session") {
        sqlx::query("DELETE FROM foundation_auth_sessions WHERE token_hash=$1")
            .bind(hash(&token))
            .execute(&auth.pool)
            .await
            .map_err(internal)?;
    }
    Ok((
        [
            (
                header::SET_COOKIE,
                set_cookie("ida_session", "", "/", 0, auth.config.secure()),
            ),
            (header::CACHE_CONTROL, "no-store".into()),
        ],
        StatusCode::NO_CONTENT,
    ))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn config_requires_explicit_customer_boundary() {
        let mut c = GoogleConfig {
            client_id: "client".into(),
            client_secret: "secret".into(),
            origin: "https://customer.example".into(),
            workspace: "Trades".into(),
            scope: "customer".into(),
            allowed_emails: BTreeSet::from(["trader@example.com".into()]),
        };
        assert!(c.validate().is_ok());
        c.origin = "http://customer.example".into();
        assert!(c.validate().is_err());
        c.origin = "http://127.0.0.1:4310".into();
        assert!(c.validate().is_ok());
        c.allowed_emails.clear();
        assert!(c.validate().is_err());
    }
    #[test]
    fn cookies_are_host_only_and_do_not_accept_prefixes() {
        let mut h = HeaderMap::new();
        h.insert(
            header::COOKIE,
            "other_ida_session=bad; ida_session=good".parse().unwrap(),
        );
        assert_eq!(cookie(&h, "ida_session"), Some("good".into()));
        let c = set_cookie("ida_session", "token", "/", 43200, true);
        assert!(c.contains("HttpOnly; SameSite=Lax"));
        assert!(c.ends_with("; Secure"));
        assert!(!c.contains("Domain="));
    }
    #[tokio::test]
    #[ignore = "requires FOUNDATION_AUTH_TEST_DATABASE_URL"]
    async fn csrf_and_session_expiry_and_revocation() {
        let url = std::env::var("FOUNDATION_AUTH_TEST_DATABASE_URL")
            .expect("explicit disposable auth test database required");
        let pool = PgPool::connect(&url).await.unwrap();
        let auth = WebAuth::new(
            pool.clone(),
            GoogleConfig {
                client_id: "client".into(),
                client_secret: "secret".into(),
                origin: "https://customer.example".into(),
                workspace: "Trades".into(),
                scope: "customer".into(),
                allowed_emails: BTreeSet::from(["trader@example.com".into()]),
            },
        )
        .await
        .unwrap();
        let mut h = HeaderMap::new();
        assert!(auth.identity(&h).await.is_err());
        assert!(auth.check_write_origin(&h).is_err());
        h.insert(header::ORIGIN, "https://evil.example".parse().unwrap());
        assert!(auth.check_write_origin(&h).is_err());
        h.insert(header::ORIGIN, "https://customer.example".parse().unwrap());
        assert!(auth.check_write_origin(&h).is_ok());
        let token = random();
        h.insert(
            header::COOKIE,
            format!("ida_session={token}").parse().unwrap(),
        );
        let identity = Identity {
            email: "trader@example.com".into(),
            name: "Trader".into(),
            picture: None,
            workspace: "Trades".into(),
            scope: "customer".into(),
        };
        sqlx::query("INSERT INTO foundation_auth_sessions VALUES($1,$2,NOW()+INTERVAL '1 hour')")
            .bind(hash(&token))
            .bind(serde_json::to_value(identity).unwrap())
            .execute(&pool)
            .await
            .unwrap();
        assert_eq!(auth.identity(&h).await.unwrap().email, "trader@example.com");
        sqlx::query("UPDATE foundation_auth_sessions SET expires_at=NOW()-INTERVAL '1 second' WHERE token_hash=$1").bind(hash(&token)).execute(&pool).await.unwrap();
        assert!(auth.identity(&h).await.is_err());
        logout(State(auth.clone()), h.clone()).await.unwrap();
        assert!(auth.identity(&h).await.is_err());
        let state = random();
        sqlx::query("INSERT INTO foundation_auth_states VALUES($1,NOW()+INTERVAL '1 minute')")
            .bind(hash(&state))
            .execute(&pool)
            .await
            .unwrap();
        h.insert(
            header::COOKIE,
            format!("ida_oauth_state={state}").parse().unwrap(),
        );
        assert!(callback(
            State(auth.clone()),
            h.clone(),
            Query(Callback {
                code: None,
                state: Some(state.clone())
            })
        )
        .await
        .is_err());
        let count: i64 =
            sqlx::query_scalar("SELECT COUNT(*) FROM foundation_auth_states WHERE token_hash=$1")
                .bind(hash(&state))
                .fetch_one(&pool)
                .await
                .unwrap();
        assert_eq!(count, 0);
        assert!(callback(
            State(auth),
            h,
            Query(Callback {
                code: Some("replay".into()),
                state: Some(state)
            })
        )
        .await
        .is_err());
    }
}
