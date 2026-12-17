use crate::profiles;
use crate::sync::SyncConfig;
use axum::{extract::Query, response::IntoResponse, routing::get, Extension, Router};
use oauth2::{EndpointNotSet, EndpointSet};
type InstalledClient =
    BasicClient<EndpointSet, EndpointNotSet, EndpointNotSet, EndpointNotSet, EndpointSet>;
use oauth2::{
    basic::BasicClient, AuthUrl, AuthorizationCode, ClientId, CsrfToken, PkceCodeChallenge,
    PkceCodeVerifier, RedirectUrl, Scope, TokenResponse, TokenUrl,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::net::{SocketAddr, TcpListener};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
#[cfg(unix)]
use std::{
    fs::OpenOptions,
    os::unix::fs::{OpenOptionsExt, PermissionsExt},
};
use tauri::{Emitter, Manager};
use tokio::sync::Mutex as AsyncMutex;

pub use ida_shared::calendar::CalendarEvent;

/// Persisted OAuth session data with refresh token support
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PersistedSession {
    pub access_token: String,
    pub user_info: UserInfo,
    /// Refresh token for obtaining new access tokens (persists across sessions)
    #[serde(default)]
    pub refresh_token: Option<String>,
    /// Unix timestamp when the access token expires (seconds since epoch)
    #[serde(default)]
    pub expires_at: Option<i64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct UserInfo {
    pub email: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    #[serde(default)]
    pub picture: String,
}

#[derive(Debug, Deserialize)]
struct GoogleUserInfo {
    email: String,
    name: String,
    picture: String,
}

#[derive(Clone)]
pub struct AuthState {
    /// Identifier for the installed-app OAuth client.
    pub client_id: String,
    /// Google requires the secret issued with the currently provisioned client
    /// during code exchange and refresh. Native binaries cannot keep it private.
    client_secret: Option<String>,
    pub csrf_token: CsrfToken,
    pub pkce: Arc<(PkceCodeChallenge, String)>,
    pub client: Arc<InstalledClient>,
    pub socket_addr: SocketAddr,
    pub user_info: Arc<Mutex<Option<UserInfo>>>,
    pub access_token: Arc<Mutex<Option<String>>>,
    /// Refresh token for obtaining new access tokens
    pub refresh_token: Arc<Mutex<Option<String>>>,
    /// Unix timestamp when the access token expires
    pub expires_at: Arc<Mutex<Option<i64>>>,
    /// Single-flight guard for refresh operations
    pub refresh_lock: Arc<AsyncMutex<()>>,
    /// Guard to ensure the OAuth callback server is started only once.
    pub callback_server_started: Arc<AtomicBool>,
}

impl AuthState {
    pub fn new(
        client_id: String,
        auth_url: String,
        token_url: String,
        client_secret: Option<String>,
    ) -> Self {
        let (pkce_code_challenge, pkce_code_verifier) = PkceCodeChallenge::new_random_sha256();
        let socket_addr = get_available_addr();
        let redirect_url = format!("http://{socket_addr}/callback");

        let client = Arc::new(create_client(
            client_id.clone(),
            auth_url.clone(),
            token_url.clone(),
            client_secret.clone(),
            RedirectUrl::new(redirect_url.clone()).expect("Invalid redirect URL"),
        ));

        AuthState {
            client_id,
            client_secret,
            csrf_token: CsrfToken::new_random(),
            pkce: Arc::new((
                pkce_code_challenge,
                PkceCodeVerifier::secret(&pkce_code_verifier).to_string(),
            )),
            client,
            socket_addr,
            user_info: Arc::new(Mutex::new(None)),
            access_token: Arc::new(Mutex::new(None)),
            refresh_token: Arc::new(Mutex::new(None)),
            expires_at: Arc::new(Mutex::new(None)),
            refresh_lock: Arc::new(AsyncMutex::new(())),
            callback_server_started: Arc::new(AtomicBool::new(false)),
        }
    }
}

fn ensure_oauth_callback_server(handle: tauri::AppHandle) {
    let Some(auth_state) = handle.try_state::<AuthState>() else {
        return;
    };

    // If already started, do nothing.
    if auth_state
        .callback_server_started
        .swap(true, Ordering::SeqCst)
    {
        return;
    }

    let handle_for_server = handle.clone();
    tauri::async_runtime::spawn(async move {
        if let Err(error) = run_server(handle_for_server.clone()).await {
            eprintln!("[OAuth] Callback server exited: {}", error);
        }

        if let Some(state) = handle_for_server.try_state::<AuthState>() {
            state.callback_server_started.store(false, Ordering::SeqCst);
        }
    });
}

#[tauri::command]
pub fn get_user_info(handle: tauri::AppHandle) -> Result<Option<UserInfo>, String> {
    schedule_background_email_connection(&handle, false);
    if let Some(auth_state) = handle.try_state::<AuthState>() {
        if let Ok(user_info) = auth_state.user_info.lock() {
            return Ok(user_info.clone());
        }
    }
    Ok(None)
}

// Enroll on login/session restoration, independently of account navigation.
// Native OAuth refresh tokens are issued to the installed client, so the server
// must retain that client identity rather than using the browser OAuth client.
fn schedule_background_email_connection(handle: &tauri::AppHandle, explicit: bool) {
    static RECENT: std::sync::LazyLock<
        Mutex<std::collections::HashMap<String, std::time::Instant>>,
    > = std::sync::LazyLock::new(|| Mutex::new(std::collections::HashMap::new()));
    let Some(auth) = handle.try_state::<AuthState>() else {
        return;
    };
    let email = auth
        .user_info
        .lock()
        .ok()
        .and_then(|u| u.as_ref().map(|u| u.email.clone()));
    let Some(email) = email else {
        return;
    };
    let refresh = auth.refresh_token.lock().ok().and_then(|v| v.clone());
    let Some(refresh) = refresh else {
        return;
    };
    let key = format!("{}:{}", SyncConfig::default().server_url, email);
    let Ok(mut recent) = RECENT.lock() else {
        return;
    };
    if !explicit
        && recent
            .get(&key)
            .is_some_and(|at| at.elapsed().as_secs() < 300)
    {
        return;
    }
    recent.insert(key, std::time::Instant::now());
    let client_id = auth.client_id.clone();
    let client_secret = auth.client_secret.clone();
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let Ok(token) = get_valid_access_token(&handle).await else {
            return;
        };
        let result = reqwest::Client::new().post(format!("{}/api/auth/gmail/connection", SyncConfig::default().server_url.trim_end_matches('/')))
            .bearer_auth(token).timeout(std::time::Duration::from_secs(45))
            .json(&serde_json::json!({"client_id":client_id,"client_secret":client_secret,"refresh_token":refresh,"automatic":!explicit}))
            .send().await;
        if !matches!(result, Ok(response) if response.status().is_success()) {
            tracing::warn!("Background Gmail connection could not be registered; will retry");
        }
    });
}

#[tauri::command]
pub async fn get_account_email_sync_status(
    handle: tauri::AppHandle,
    vault_id: String,
    account_identifier: String,
) -> Result<Value, String> {
    schedule_background_email_connection(&handle, false);
    let token = get_valid_access_token(&handle).await?;
    let response = reqwest::Client::new()
        .get(format!(
            "{}/api/auth/gmail/sync-status",
            SyncConfig::default().server_url.trim_end_matches('/')
        ))
        .query(&[
            ("vault_id", vault_id),
            ("account_identifier", account_identifier),
        ])
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|e| e.to_string())?;
    if !response.status().is_success() {
        return Err(format!(
            "Email sync status unavailable ({})",
            response.status()
        ));
    }
    response.json().await.map_err(|e| e.to_string())
}

const MAX_PROFILE_NAME_CHARS: usize = 120;
const MAX_PROFILE_AVATAR_DATA_URL_BYTES: usize = 8 * 1024 * 1024;

fn normalize_username_input(value: &str) -> String {
    value.trim().trim_start_matches('@').to_ascii_lowercase()
}

fn default_username_slug_from_email(email: &str) -> String {
    let local_part = email.split('@').next().unwrap_or(email);
    let normalized: String = normalize_username_input(local_part)
        .chars()
        .map(|ch| {
            if ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '.' || ch == '_' || ch == '-'
            {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let cleaned = normalized.trim_matches('-').to_string();

    if cleaned.is_empty() {
        "user".to_string()
    } else {
        cleaned
    }
}

fn validate_username_slug(slug: &str) -> Result<(), String> {
    if slug.is_empty() {
        return Err("Username is required".to_string());
    }
    if slug.len() > 32 {
        return Err("Username must be 32 characters or fewer".to_string());
    }
    if !slug.chars().all(|ch| {
        ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '.' || ch == '_' || ch == '-'
    }) {
        return Err(
            "Username can only contain lowercase letters, numbers, periods, underscores, and hyphens"
                .to_string(),
        );
    }
    if !slug
        .chars()
        .next()
        .map(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit())
        .unwrap_or(false)
    {
        return Err("Username must start with a letter or number".to_string());
    }

    Ok(())
}

fn validate_profile_avatar_data_url(value: &str) -> Result<(), String> {
    if value.starts_with("data:image/") {
        if value.len() > MAX_PROFILE_AVATAR_DATA_URL_BYTES {
            return Err("Avatar image is too large (max 8MB)".to_string());
        }

        if !value.contains(";base64,") {
            return Err("Avatar must be a valid image".to_string());
        }

        return Ok(());
    }

    if value.starts_with("http://") || value.starts_with("https://") {
        return Ok(());
    }

    Err("Avatar must be an image URL or uploaded image".to_string())
}

fn extract_profile_error_message(body: &str) -> Option<String> {
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }

    serde_json::from_str::<Value>(trimmed)
        .ok()
        .and_then(|value| {
            value
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .or_else(|| Some(trimmed.to_string()))
}

fn format_username_taken_message(username: &str) -> String {
    format!("Username @{} is already taken.", username)
}

#[derive(Debug, Deserialize)]
struct ServerUserProfileResponse {
    email: String,
    name: String,
    #[serde(default)]
    username: Option<String>,
    #[serde(default)]
    role: Option<String>,
    #[serde(default)]
    picture: Option<String>,
}

#[tauri::command]
pub async fn update_user_profile(
    handle: tauri::AppHandle,
    full_name: Option<String>,
    username: Option<String>,
    role: Option<String>,
    picture: Option<String>,
) -> Result<UserInfo, String> {
    let auth_state = handle
        .try_state::<AuthState>()
        .ok_or_else(|| "OAuth not configured".to_string())?;

    let mut updated_user_info = {
        let user_info_guard = auth_state
            .user_info
            .lock()
            .map_err(|_| "Failed to access user profile".to_string())?;

        user_info_guard
            .clone()
            .ok_or_else(|| "Not signed in".to_string())?
    };

    if updated_user_info.username.is_none() {
        updated_user_info.username =
            Some(default_username_slug_from_email(&updated_user_info.email));
    }

    if let Some(next_full_name) = full_name {
        let trimmed = next_full_name.trim();
        if trimmed.is_empty() {
            return Err("Full name is required".to_string());
        }
        if trimmed.chars().count() > MAX_PROFILE_NAME_CHARS {
            return Err(format!(
                "Full name must be {} characters or fewer",
                MAX_PROFILE_NAME_CHARS
            ));
        }
        updated_user_info.name = trimmed.to_string();
    }

    if let Some(next_username) = username {
        let trimmed = next_username.trim();
        if trimmed.is_empty() {
            return Err("Username is required".to_string());
        } else {
            let normalized = normalize_username_input(trimmed);
            validate_username_slug(&normalized)?;
            updated_user_info.username = Some(normalized);
        }
    }

    if let Some(next_picture) = picture {
        let trimmed = next_picture.trim();
        if trimmed.is_empty() {
            updated_user_info.picture.clear();
        } else {
            validate_profile_avatar_data_url(trimmed)?;
            updated_user_info.picture = trimmed.to_string();
        }
    }

    if let Some(next_role) = role {
        let trimmed = next_role.trim();
        updated_user_info.role = if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        };
    }

    let access_token = get_valid_access_token(&handle).await?;
    let sync_config = SyncConfig::default();
    let url = format!("{}/api/sync/profile", sync_config.server_url);

    let profile_payload = serde_json::json!({
        "full_name": updated_user_info.name,
        "username": updated_user_info.username.clone().unwrap_or_default(),
        "role": updated_user_info.role,
        "picture": updated_user_info.picture,
    });
    let http_client = reqwest::Client::new();

    let mut profile_response = match http_client
        .put(&url)
        .bearer_auth(&access_token)
        .json(&profile_payload)
        .send()
        .await
    {
        Ok(response) => Some(response),
        Err(error) => {
            eprintln!(
                "[PROFILE] Failed syncing profile to cloud (continuing with local save): {}",
                error
            );
            None
        }
    };

    if let Some(response) = profile_response.as_mut() {
        if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
            match http_client
                .post(&url)
                .bearer_auth(&access_token)
                .json(&profile_payload)
                .send()
                .await
            {
                Ok(post_response) => {
                    *response = post_response;
                }
                Err(error) => {
                    eprintln!(
                        "[PROFILE] Failed syncing profile via POST fallback (continuing with local save): {}",
                        error
                    );
                    profile_response = None;
                }
            }
        }
    }

    if let Some(response) = profile_response {
        if !response.status().is_success() {
            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            let parsed_message = extract_profile_error_message(&body).unwrap_or_default();
            let message = if status == reqwest::StatusCode::CONFLICT
                && parsed_message.to_ascii_lowercase().contains("username")
                && parsed_message.to_ascii_lowercase().contains("taken")
            {
                format_username_taken_message(
                    updated_user_info.username.as_deref().unwrap_or("username"),
                )
            } else if status.is_client_error() && !parsed_message.is_empty() {
                parsed_message
            } else if parsed_message.is_empty() {
                format!("Failed to update profile: {}", status)
            } else {
                format!("Failed to update profile: {} - {}", status, parsed_message)
            };
            return Err(message);
        }

        let persisted_profile = response
            .json::<ServerUserProfileResponse>()
            .await
            .map_err(|e| format!("Failed to parse profile response: {}", e))?;

        updated_user_info.email = persisted_profile.email;
        updated_user_info.name = persisted_profile.name.trim().to_string();
        updated_user_info.username = persisted_profile.username.and_then(|value| {
            let normalized = value.trim().to_ascii_lowercase();
            if normalized.is_empty() {
                None
            } else {
                Some(normalized)
            }
        });
        updated_user_info.role = persisted_profile.role.and_then(|value| {
            let normalized = value.trim().to_string();
            if normalized.is_empty() {
                None
            } else {
                Some(normalized)
            }
        });
        updated_user_info.picture = persisted_profile.picture.unwrap_or_default();
    }

    let profile_dir = get_active_profile_dir(&handle)
        .ok_or_else(|| "Failed to resolve active profile directory".to_string())?;
    let persisted_session = load_persisted_session(&profile_dir);

    let refresh_token = {
        let stored = auth_state
            .refresh_token
            .lock()
            .map_err(|_| "Failed to access session state".to_string())?;
        stored.clone().or_else(|| {
            persisted_session
                .as_ref()
                .and_then(|session| session.refresh_token.clone())
        })
    };

    let expires_at = {
        let stored = auth_state
            .expires_at
            .lock()
            .map_err(|_| "Failed to access session state".to_string())?;
        stored.to_owned().or_else(|| {
            persisted_session
                .as_ref()
                .and_then(|session| session.expires_at)
        })
    };

    let session = PersistedSession {
        access_token,
        user_info: updated_user_info.clone(),
        refresh_token,
        expires_at,
    };

    persist_session(&profile_dir, &session)
        .map_err(|e| format!("Failed to save updated profile: {}", e))?;

    {
        let mut user_info_guard = auth_state
            .user_info
            .lock()
            .map_err(|_| "Failed to update profile state".to_string())?;
        *user_info_guard = Some(updated_user_info.clone());
    }

    handle.emit("user-info-updated", &updated_user_info).ok();

    Ok(updated_user_info)
}

/// Get the current access token (for debugging/testing sync server)
#[tauri::command]
pub fn get_access_token(handle: tauri::AppHandle) -> Result<Option<String>, String> {
    if let Some(auth_state) = handle.try_state::<AuthState>() {
        if let Ok(token) = auth_state.access_token.lock() {
            return Ok(token.clone());
        }
    }
    Ok(None)
}

/// Get a valid (refreshed if needed) access token for Google APIs.
#[tauri::command]
pub async fn get_valid_access_token_command(handle: tauri::AppHandle) -> Result<String, String> {
    get_valid_access_token(&handle).await
}

fn get_available_addr() -> SocketAddr {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    drop(listener);
    addr
}

fn create_client(
    client_id: String,
    auth_url: String,
    token_url: String,
    client_secret: Option<String>,
    redirect_url: RedirectUrl,
) -> InstalledClient {
    let client_id = ClientId::new(client_id);
    let auth_url = AuthUrl::new(auth_url).expect("Invalid authorization URL");
    let token_url = TokenUrl::new(token_url).expect("Invalid token URL");
    let client_secret = client_secret.map(oauth2::ClientSecret::new);

    let client = BasicClient::new(client_id)
        .set_auth_uri(auth_url)
        .set_token_uri(token_url)
        .set_redirect_uri(redirect_url);
    match client_secret {
        Some(secret) => client.set_client_secret(secret),
        None => client,
    }
}

fn get_active_profile_dir(handle: &tauri::AppHandle) -> Option<std::path::PathBuf> {
    crate::get_base_app_data_dir(handle).map(|base| profiles::resolve_active_profile_dir(&base))
}

#[tauri::command]
pub async fn authenticate(handle: tauri::AppHandle) -> Result<String, String> {
    authenticate_with_prompt(handle, "consent").await
}

#[tauri::command]
pub async fn authenticate_add_account(handle: tauri::AppHandle) -> Result<String, String> {
    // Show an explicit account picker so the user can add a second Google account
    // while keeping existing sessions persisted per profile.
    authenticate_with_prompt(handle, "consent select_account").await
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GooglePickerSelectionEvent {
    picked_file_ids: Vec<String>,
}

#[tauri::command]
pub async fn start_google_doc_picker_flow(handle: tauri::AppHandle) -> Result<String, String> {
    let auth = match handle.try_state::<AuthState>() {
        Some(state) => state,
        None => {
            return Err("OAuth not configured. Set DESKTOP_OAUTH2_CLIENT_ID for this installed application.".to_string());
        }
    };

    // Google OnePick desktop beta requires drive.file and trigger_onepick=true.
    // Force account chooser to reduce wrong-account selection when multiple Google
    // sessions are active in the default browser.
    let mut auth_request = auth
        .client
        .authorize_url(|| auth.csrf_token.clone())
        .add_scope(Scope::new(
            "https://www.googleapis.com/auth/drive.file".to_string(),
        ))
        .set_pkce_challenge(auth.pkce.0.clone())
        .add_extra_param("access_type", "offline")
        .add_extra_param("prompt", "consent select_account")
        .add_extra_param("trigger_onepick", "true")
        .add_extra_param("mimetypes", "application/vnd.google-apps.document");

    if let Ok(user_info_guard) = auth.user_info.lock() {
        if let Some(user_info) = user_info_guard.as_ref() {
            if !user_info.email.trim().is_empty() {
                auth_request = auth_request.add_extra_param("login_hint", user_info.email.clone());
            }
        }
    }

    let (auth_url, _) = auth_request.url();

    ensure_oauth_callback_server(handle.clone());

    let auth_url_str = auth_url.to_string();
    if let Err(e) = open::that(&auth_url_str) {
        return Err(format!("Failed to open browser: {}", e));
    }

    Ok("Google picker flow started".to_string())
}

async fn authenticate_with_prompt(
    handle: tauri::AppHandle,
    prompt: &'static str,
) -> Result<String, String> {
    // Try to get AuthState, return error if not configured
    let auth = match handle.try_state::<AuthState>() {
        Some(state) => state,
        None => {
            return Err("OAuth not configured. Set DESKTOP_OAUTH2_CLIENT_ID for this installed application.".to_string());
        }
    };

    // Create the authorization URL with offline access for refresh tokens.
    let auth_request = auth
        .client
        .authorize_url(|| auth.csrf_token.clone())
        .add_scope(Scope::new("openid".to_string()))
        .add_scope(Scope::new("email".to_string()))
        .add_scope(Scope::new("profile".to_string()))
        .add_scope(Scope::new(
            "https://www.googleapis.com/auth/calendar.events.readonly".to_string(),
        ))
        .add_scope(Scope::new(
            "https://www.googleapis.com/auth/drive.file".to_string(),
        ))
        .add_scope(Scope::new(
            "https://www.googleapis.com/auth/gmail.readonly".to_string(),
        ))
        .set_pkce_challenge(auth.pkce.0.clone())
        .add_extra_param("access_type", "offline")
        .add_extra_param("prompt", prompt);

    let (auth_url, _) = auth_request.url();

    // Spawn the server to listen for the callback
    ensure_oauth_callback_server(handle.clone());

    // Open in system browser (Chrome if default) for existing session access
    let auth_url_str = auth_url.to_string();
    if let Err(e) = open::that(&auth_url_str) {
        return Err(format!("Failed to open browser: {}", e));
    }

    Ok("Authentication started".to_string())
}

#[derive(Deserialize)]
struct CallbackQuery {
    #[serde(default)]
    code: Option<AuthorizationCode>,
    state: CsrfToken,
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    picked_file_ids: Option<String>,
}

async fn authorize(
    handle: Extension<tauri::AppHandle>,
    query: Query<CallbackQuery>,
) -> impl IntoResponse {
    let auth = handle.state::<AuthState>();

    if let Some(error) = &query.error {
        handle.emit("google-picker-error", error).ok();
        return (axum::http::StatusCode::OK, axum::response::Html(ERROR_HTML)).into_response();
    }

    if let Some(raw_ids) = &query.picked_file_ids {
        let picked_ids = raw_ids
            .split(',')
            .map(|id| id.trim())
            .filter(|id| !id.is_empty())
            .map(|id| id.to_string())
            .collect::<Vec<_>>();

        handle
            .emit(
                "google-picker-selection",
                GooglePickerSelectionEvent {
                    picked_file_ids: picked_ids,
                },
            )
            .ok();

        // OnePick callbacks can include an auth code scoped only for file picking.
        // Do not exchange/store it as the app's primary OAuth session token.
        return (
            axum::http::StatusCode::OK,
            axum::response::Html(SUCCESS_HTML),
        )
            .into_response();
    }

    // Verify CSRF token
    if query.state.secret() != auth.csrf_token.secret() {
        return (
            axum::http::StatusCode::OK,
            axum::response::Html(SUCCESS_HTML),
        )
            .into_response();
    }

    // Exchange the code for a token
    let code = match query.code.clone() {
        Some(code) => code,
        None => {
            return (
                axum::http::StatusCode::OK,
                axum::response::Html(SUCCESS_HTML),
            )
                .into_response();
        }
    };

    let Ok(http) = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(30))
        .build()
    else {
        return axum::http::StatusCode::INTERNAL_SERVER_ERROR.into_response();
    };
    match auth
        .client
        .exchange_code(code)
        .set_pkce_verifier(PkceCodeVerifier::new(auth.pkce.1.clone()))
        .request_async(&http)
        .await
    {
        Ok(token) => {
            let access_token = token.access_token().secret();

            // Extract refresh token if present. Google may omit refresh_token on re-auth,
            // so preserve an existing one instead of clearing it.
            let refresh_token_from_response =
                token.refresh_token().map(|rt| rt.secret().to_string());
            let existing_refresh_token = auth
                .refresh_token
                .lock()
                .ok()
                .and_then(|stored| stored.clone());
            let refresh_token_str = refresh_token_from_response
                .clone()
                .or(existing_refresh_token.clone());

            // Calculate expiration time (default to 1 hour if not provided)
            let expires_at = token
                .expires_in()
                .map(|dur| chrono::Utc::now().timestamp() + dur.as_secs() as i64)
                .unwrap_or_else(|| chrono::Utc::now().timestamp() + 3600);

            // Store access token
            if let Ok(mut stored_token) = auth.access_token.lock() {
                *stored_token = Some(access_token.to_string());
            }

            // Also set the global proxy auth token
            crate::proxy::set_auth_token(Some(access_token.to_string()));

            // Store refresh token
            if let Ok(mut stored_refresh) = auth.refresh_token.lock() {
                *stored_refresh = refresh_token_str.clone();
            }

            // Store expiration time
            if let Ok(mut stored_expires) = auth.expires_at.lock() {
                *stored_expires = Some(expires_at);
            }

            println!(
                "[OAuth] Token obtained, expires at: {}, has refresh token: {}, refresh token updated: {}",
                expires_at,
                refresh_token_str.is_some(),
                refresh_token_from_response.is_some()
            );

            // Fetch user info from Google
            let client = reqwest::Client::new();
            match client
                .get("https://www.googleapis.com/oauth2/v2/userinfo")
                .bearer_auth(access_token)
                .send()
                .await
            {
                Ok(response) => {
                    match response.json::<GoogleUserInfo>().await {
                        Ok(google_user_info) => {
                            // Fetch the avatar image and convert to base64
                            let picture_data_url =
                                match client.get(&google_user_info.picture).send().await {
                                    Ok(img_response) => match img_response.bytes().await {
                                        Ok(bytes) => {
                                            let base64 = base64_encode(&bytes);
                                            format!("data:image/jpeg;base64,{}", base64)
                                        }
                                        Err(_) => google_user_info.picture.clone(),
                                    },
                                    Err(_) => google_user_info.picture.clone(),
                                };

                            let user_info = UserInfo {
                                email: google_user_info.email,
                                name: google_user_info.name,
                                username: None,
                                role: None,
                                picture: picture_data_url,
                            };

                            // Store user info
                            if let Ok(mut stored_user_info) = auth.user_info.lock() {
                                *stored_user_info = Some(user_info.clone());
                            }

                            // Persist the session to disk (including refresh token)
                            if let Some(base_dir) = crate::get_base_app_data_dir(&handle) {
                                let profile_dir = match profiles::save_active_profile(
                                    &base_dir,
                                    &user_info.email,
                                ) {
                                    Ok(_) => profiles::resolve_active_profile_dir(&base_dir),
                                    Err(e) => {
                                        eprintln!("[OAuth] Failed to set active profile: {}", e);
                                        profiles::get_profile_dir(&base_dir, &user_info.email)
                                    }
                                };

                                let session = PersistedSession {
                                    access_token: access_token.to_string(),
                                    user_info: user_info.clone(),
                                    refresh_token: refresh_token_str.clone(),
                                    expires_at: Some(expires_at),
                                };
                                if let Err(e) = persist_session(&profile_dir, &session) {
                                    eprintln!("[OAuth] Failed to persist session: {}", e);
                                }
                            }

                            // Emit event to frontend with user info
                            schedule_background_email_connection(&handle, true);
                            handle.emit("oauth-success", &user_info).ok();

                            // Refresh tray menu (meetings section depends on calendar auth).
                            crate::refresh_tray_menu(handle.0.clone());

                            // Close the OAuth window
                            if let Some(window) = handle.get_webview_window("oauth") {
                                let _ = window.close();
                            }
                        }
                        Err(e) => {
                            handle
                                .emit("oauth-error", format!("Failed to get user info: {}", e))
                                .ok();
                        }
                    }
                }
                Err(e) => {
                    handle
                        .emit("oauth-error", format!("Failed to fetch user info: {}", e))
                        .ok();
                }
            }

            (
                axum::http::StatusCode::OK,
                axum::response::Html(SUCCESS_HTML),
            )
                .into_response()
        }
        Err(e) => {
            handle.emit("oauth-error", format!("{}", e)).ok();
            (axum::http::StatusCode::OK, axum::response::Html(ERROR_HTML)).into_response()
        }
    }
}

/// Static HTML for successful OAuth callback (dark theme)
const SUCCESS_HTML: &str = r#"<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Sign In Successful</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', sans-serif;
            display: flex;
            align-items: center;
            justify-content: center;
            height: 100vh;
            background: linear-gradient(135deg, #0a0c10 0%, #0d1117 100%);
            color: #f0f6fc;
        }
        .container {
            text-align: center;
            max-width: 400px;
            padding: 48px;
            background: rgb(9, 9, 9);
            backdrop-filter: blur(10px);
            border-radius: 16px;
            border: 1px solid rgba(255, 255, 255, 0.1);
            box-shadow: 0 8px 32px rgba(0, 0, 0, 0.3);
        }
        .app-icon {
            width: 48px;
            height: 48px;
            margin: 0 auto 20px;
        }
        h1 {
            font-size: 24px;
            font-weight: 600;
            margin: 0 0 12px 0;
            color: #f0f6fc;
        }
        p {
            font-size: 15px;
            color: #c9d1d9;
            margin: 0;
            line-height: 1.6;
        }
        .close-hint {
            margin-top: 28px;
            font-size: 13px;
            color: #c9d1d9;
            padding: 10px 20px;
            background: #6b8afc1a;
            border-radius: 8px;
            border: 1px solid #6b8afc33;
            display: inline-block;
        }
        @keyframes scale-in {
            from { transform: scale(0) rotate(-180deg); opacity: 0; }
            to { transform: scale(1) rotate(0deg); opacity: 1; }
        }
        @keyframes pulse {
            0%, 100% { box-shadow: 0 0 0 0 #6b8afc66; }
            50% { box-shadow: 0 0 0 10px #6b8afc00; }
        }
    </style>
    <script>
        // Redirect back to the Tauri app via deep link
        window.onload = function() {
            window.location.href = 'ida-community://oauth/callback?success=true';

            // Attempt to close the tab (may be blocked by browser policies)
            const tryClose = function() {
                window.open("", "_self");
                window.close();
            };

            setTimeout(tryClose, 800);
            setTimeout(tryClose, 2000);
        };
    </script>
</head>
<body>
    <div class="container">
        <img class="app-icon" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEUAAABFCAYAAAAcjSspAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAHwSURBVHgB7dvRTcNADAZghwkYISN0BDagG5AN6AYVEzBCYQJggnSDlgnSDcoGxlZTWpClnu+Eq5z+Tzr6ksbJDzz4nBAFYuZbWUtZe75Mj1nJaqlWYyAD+2k4M6qR3NiC8/VUI7mxDZdpKcgNxbmliYgMZTIQigGhGBCKAaEYEIoBoRimFMoXBYkM5ZXy7ZqmCQslDKMhtGn/IuuF07YOVF91IAAAAAAA/6LRH9qXyMejrC7hO9qYbWU9SZO2IyeptZSPOV3e3S+t08nHg6yWvHUKGrVhDNNzoTmzn4GdMx85/pn9To0nH+a1uVaOC+04X/KEsLDO5niSgfPtHRdbOiFM+quU4964zEw3mVrK5/n3KZ0Qpn6/uA72aA0IxYBQDAjFgFAMCMWAUAwaSm1DpuL70VC2lG/tOPaD8u0cTeEn5dM66+OAKnU4dU6/06ZW4/zGU82D6izOT6TBeHqTnjMmd2Od3lFHr+mOnPg0iUylv+CfQJo/J9O+4WLvkLO/UXMdAAAAALiihoLxYXJ3T2m77vqY6XuVj4secd7gbeBaX67koAnhpLCvO7aEvW4XuR3ZUpkqQ5kMhGJAKAaEYkAoBoRiQCgGhGKIDCVqQjgdnD+JVB3VagxmcITxa3IXJXw/RfFh5JryxPVVXr39BjKRY+7W+yqiAAAAAElFTkSuQmCC" alt="Ida">
        <h1>Successfully Signed In</h1>
        <p>Returning to Ida...</p>
        <div class="close-hint">Feel free to close this tab.</div>
    </div>
</body>
</html>"#;

/// Static HTML for failed OAuth callback (dark theme)
const ERROR_HTML: &str = r#"<!DOCTYPE html>
<html>
<head>
    <meta charset="utf-8">
    <title>Sign In Failed</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'Roboto', sans-serif;
            display: flex;
            align-items: center;
            justify-content: center;
            height: 100vh;
            background: linear-gradient(135deg, #0a0c10 0%, #0d1117 100%);
            color: #f0f6fc;
        }
        .container {
            text-align: center;
            width: 400px;
            padding: 48px;
            background: rgb(9, 9, 9);
            backdrop-filter: blur(10px);
            border-radius: 16px;
            border: 1px solid rgba(255, 255, 255, 0.1);
            box-shadow: 0 8px 32px rgba(0, 0, 0, 0.3);
        }
        .app-icon {
            width: 48px;
            height: 48px;
            margin: 0 auto 20px;
        }
        .error-container {
            width: 80px;
            height: 80px;
            margin: 0 auto 24px;
            border-radius: 50%;
            background: #ef444433;
            border: 2px solid #ef444480;
            display: flex;
            align-items: center;
            justify-content: center;
        }
        .icon {
            font-size: 48px;
            color: #ef4444;
            animation: shake 0.5s ease-in-out;
        }
        h1 {
            font-size: 24px;
            font-weight: 600;
            margin: 0 0 12px 0;
            color: #f0f6fc;
        }
        p {
            font-size: 15px;
            color: #c9d1d9;
            margin: 0;
            line-height: 1.6;
        }
        .close-hint {
            margin-top: 28px;
            font-size: 13px;
            color: #c9d1d9;
            padding: 10px 20px;
            background: #ef44441a;
            border-radius: 8px;
            border: 1px solid #ef444433;
            display: inline-block;
        }
        @keyframes shake {
            0%, 100% { transform: translateX(0); }
            25% { transform: translateX(-10px); }
            75% { transform: translateX(10px); }
        }
    </style>
</head>
<body>
    <div class="container">
        <img class="app-icon" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEUAAABFCAYAAAAcjSspAAAACXBIWXMAAAsTAAALEwEAmpwYAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAHwSURBVHgB7dvRTcNADAZghwkYISN0BDagG5AN6AYVEzBCYQJggnSDlgnSDcoGxlZTWpClnu+Eq5z+Tzr6ksbJDzz4nBAFYuZbWUtZe75Mj1nJaqlWYyAD+2k4M6qR3NiC8/VUI7mxDZdpKcgNxbmliYgMZTIQigGhGBCKAaEYEIoBoRimFMoXBYkM5ZXy7ZqmCQslDKMhtGn/IuuF07YOVF91IAAAAAAA/6LRH9qXyMejrC7hO9qYbWU9SZO2IyeptZSPOV3e3S+t08nHg6yWvHUKGrVhDNNzoTmzn4GdMx85/pn9To0nH+a1uVaOC+04X/KEsLDO5niSgfPtHRdbOiFM+quU4964zEw3mVrK5/n3KZ0Qpn6/uA72aA0IxYBQDAjFgFAMCMWAUAwaSm1DpuL70VC2lG/tOPaD8u0cTeEn5dM66+OAKnU4dU6/06ZW4/zGU82D6izOT6TBeHqTnjMmd2Od3lFHr+mOnPg0iUylv+CfQJo/J9O+4WLvkLO/UXMdAAAAALiihoLxYXJ3T2m77vqY6XuVj4secd7gbeBaX67koAnhpLCvO7aEvW4XuR3ZUpkqQ5kMhGJAKAaEYkAoBoRiQCgGhGKIDCVqQjgdnD+JVB3VagxmcITxa3IXJXw/RfFh5JryxPVVXr39BjKRY+7W+yqiAAAAAElFTkSuQmCC" alt="Ida">
        <div class="error-container">
            <div class="icon">✕</div>
        </div>
        <h1>Sign In Failed</h1>
        <p>Authentication failed. Please try again.</p>
        <div class="close-hint">You can close this tab now</div>
    </div>
</body>
</html>"#;

async fn run_server(handle: tauri::AppHandle) -> Result<(), String> {
    let app = Router::new()
        .route("/callback", get(authorize))
        .layer(Extension(handle.clone()));

    let addr = handle.state::<AuthState>().socket_addr;

    axum::Server::try_bind(&addr)
        .map_err(|e| format!("Failed to bind OAuth callback server on {}: {}", addr, e))?
        .serve(app.into_make_service())
        .await
        .map_err(|e| format!("OAuth callback server failed: {}", e))?;

    Ok(())
}

fn base64_encode(bytes: &[u8]) -> String {
    const CHARS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut result = String::new();
    let mut i = 0;

    while i < bytes.len() {
        let b1 = bytes[i];
        let b2 = if i + 1 < bytes.len() { bytes[i + 1] } else { 0 };
        let b3 = if i + 2 < bytes.len() { bytes[i + 2] } else { 0 };

        result.push(CHARS[(b1 >> 2) as usize] as char);
        result.push(CHARS[(((b1 & 0x03) << 4) | (b2 >> 4)) as usize] as char);
        result.push(if i + 1 < bytes.len() {
            CHARS[(((b2 & 0x0f) << 2) | (b3 >> 6)) as usize] as char
        } else {
            '='
        });
        result.push(if i + 2 < bytes.len() {
            CHARS[(b3 & 0x3f) as usize] as char
        } else {
            '='
        });

        i += 3;
    }

    result
}

// ==================== Token Refresh Logic ====================

/// Buffer time before expiration to trigger refresh (5 minutes)
const TOKEN_REFRESH_BUFFER_SECS: i64 = 300;

/// Check if the access token is expired or about to expire
fn is_token_expired(expires_at: Option<i64>) -> bool {
    match expires_at {
        Some(exp) => {
            let now = chrono::Utc::now().timestamp();
            now >= (exp - TOKEN_REFRESH_BUFFER_SECS)
        }
        // If no expiration is set, assume it might be expired
        None => true,
    }
}

/// Response from Google's token refresh endpoint
#[derive(Debug, Deserialize)]
struct GoogleTokenRefreshResponse {
    access_token: String,
    expires_in: u64,
    #[allow(dead_code)]
    token_type: String,
    #[serde(default)]
    refresh_token: Option<String>, // Sometimes a new refresh token is returned
}

/// Refresh the access token using the refresh token
async fn refresh_access_token(
    auth_state: &AuthState,
    handle: &tauri::AppHandle,
) -> Result<String, String> {
    // Get the current refresh token
    let refresh_token = {
        auth_state
            .refresh_token
            .lock()
            .map_err(|_| "Failed to lock refresh token")?
            .clone()
    };

    let refresh_token = match refresh_token {
        Some(rt) => rt,
        None => return Err("No refresh token available. Please sign in again.".to_string()),
    };

    println!("[OAuth] Refreshing access token...");

    // Refresh as the same installed-app client used for authorization.
    let client_id = auth_state.client_id.clone();
    let client = reqwest::Client::new();
    let mut params = vec![
        ("grant_type", "refresh_token".to_string()),
        ("refresh_token", refresh_token.clone()),
        ("client_id", client_id),
    ];

    if let Some(client_secret) = auth_state.client_secret.clone() {
        params.push(("client_secret", client_secret));
    }

    let response = client
        .post("https://oauth2.googleapis.com/token")
        .form(&params)
        .send()
        .await
        .map_err(|e| format!("Failed to send refresh request: {}", e))?;

    let status = response.status();
    if !status.is_success() {
        let error_text = response
            .text()
            .await
            .unwrap_or_else(|_| "Unknown error".to_string());

        // Check if the refresh token is invalid/revoked
        if status.as_u16() == 400 || status.as_u16() == 401 {
            println!("[OAuth] Refresh token is invalid or revoked. User needs to re-authenticate.");
            // Clear the invalid session
            if let Some(app_data_dir) = get_active_profile_dir(handle) {
                let _ = clear_persisted_session(&app_data_dir);
            }
            // Clear from memory
            if let Ok(mut token) = auth_state.access_token.lock() {
                *token = None;
            }
            if let Ok(mut refresh) = auth_state.refresh_token.lock() {
                *refresh = None;
            }
            // Emit auth expired event
            handle
                .emit(
                    "auth-expired",
                    "Your session has expired. Please sign in again.",
                )
                .ok();
            return Err("Session expired. Please sign in again.".to_string());
        }

        return Err(format!("Token refresh failed ({}): {}", status, error_text));
    }

    let token_response: GoogleTokenRefreshResponse = response
        .json()
        .await
        .map_err(|e| format!("Failed to parse refresh response: {}", e))?;

    let new_expires_at = chrono::Utc::now().timestamp() + token_response.expires_in as i64;

    // Update the access token in memory
    if let Ok(mut stored_token) = auth_state.access_token.lock() {
        *stored_token = Some(token_response.access_token.clone());
    }

    // Also update the global proxy auth token
    crate::proxy::set_auth_token(Some(token_response.access_token.clone()));

    // Update expiration
    if let Ok(mut stored_expires) = auth_state.expires_at.lock() {
        *stored_expires = Some(new_expires_at);
    }

    // If a new refresh token was provided, update it
    if let Some(new_refresh) = &token_response.refresh_token {
        if let Ok(mut stored_refresh) = auth_state.refresh_token.lock() {
            *stored_refresh = Some(new_refresh.clone());
        }
    }

    // Persist the updated session
    if let Some(app_data_dir) = get_active_profile_dir(handle) {
        let user_info = auth_state
            .user_info
            .lock()
            .ok()
            .and_then(|u| u.clone())
            .unwrap_or_else(|| UserInfo {
                email: "unknown".to_string(),
                name: "Unknown".to_string(),
                username: None,
                role: None,
                picture: String::new(),
            });

        let session = PersistedSession {
            access_token: token_response.access_token.clone(),
            user_info,
            refresh_token: Some(token_response.refresh_token.unwrap_or(refresh_token)),
            expires_at: Some(new_expires_at),
        };

        if let Err(e) = persist_session(&app_data_dir, &session) {
            eprintln!("[OAuth] Failed to persist refreshed session: {}", e);
        }
    }

    println!(
        "[OAuth] Access token refreshed successfully, expires at: {}",
        new_expires_at
    );
    Ok(token_response.access_token)
}

/// Refresh the access token with single-flight protection
async fn refresh_access_token_singleflight(
    auth_state: &AuthState,
    handle: &tauri::AppHandle,
) -> Result<String, String> {
    let _guard = auth_state.refresh_lock.lock().await;

    // Another task might have refreshed while we waited; re-check token state
    let (current_token, expires_at) = {
        let token = auth_state
            .access_token
            .lock()
            .map_err(|_| "Failed to access token state")?
            .clone();
        let expires = auth_state
            .expires_at
            .lock()
            .map_err(|_| "Failed to access expiration state")?
            .clone();
        (token, expires)
    };

    if let Some(token) = current_token {
        if !is_token_expired(expires_at) {
            return Ok(token);
        }
    }

    refresh_access_token(auth_state, handle).await
}

/// Get a valid access token, refreshing if necessary
/// This is the main entry point for getting tokens for API calls
pub async fn get_valid_access_token(handle: &tauri::AppHandle) -> Result<String, String> {
    let auth_state = handle
        .try_state::<AuthState>()
        .ok_or_else(|| "OAuth not configured.".to_string())?;

    // Get current token state
    let (current_token, expires_at, has_refresh_token) = {
        let token = auth_state
            .access_token
            .lock()
            .map_err(|_| "Failed to access token state")?
            .clone();
        let expires = auth_state
            .expires_at
            .lock()
            .map_err(|_| "Failed to access expiration state")?
            .clone();
        let has_refresh = auth_state
            .refresh_token
            .lock()
            .map_err(|_| "Failed to access refresh token state")?
            .is_some();
        (token, expires, has_refresh)
    };

    match current_token {
        Some(token) => {
            // Check if token is expired or about to expire
            if is_token_expired(expires_at) {
                if has_refresh_token {
                    println!("[OAuth] Access token expired, attempting refresh...");
                    refresh_access_token_singleflight(&auth_state, handle).await
                } else {
                    // No refresh token, need to re-authenticate
                    handle
                        .emit(
                            "auth-expired",
                            "Your session has expired. Please sign in again.",
                        )
                        .ok();
                    Err("Session expired. Please sign in again.".to_string())
                }
            } else {
                // Token is still valid
                Ok(token)
            }
        }
        None => Err("Not authenticated. Please sign in first.".to_string()),
    }
}

fn is_calendar_api_enabled(handle: &tauri::AppHandle) -> bool {
    handle
        .try_state::<crate::sync::SyncManagerState>()
        .map(|state| state.calendar_sync_enabled.load(Ordering::Relaxed))
        .unwrap_or_else(crate::db_config::default_calendar_sync_enabled)
}

async fn get_calendar_events_from_server(
    handle: &tauri::AppHandle,
    max_results: Option<u32>,
    lookback_hours: i64,
    future_days: i64,
) -> Result<Vec<CalendarEvent>, String> {
    if !is_calendar_api_enabled(handle) {
        return Ok(Vec::new());
    }

    let access_token = get_valid_access_token(handle).await?;
    let server_url = SyncConfig::default().server_url;
    let mut url = reqwest::Url::parse(&format!(
        "{}/api/auth/calendar/upcoming",
        server_url.trim_end_matches("/")
    ))
    .map_err(|e| format!("Failed to build calendar server URL: {}", e))?;
    url.query_pairs_mut()
        .append_pair("max_results", &max_results.unwrap_or(10).to_string())
        .append_pair("lookback_hours", &lookback_hours.to_string())
        .append_pair("future_days", &future_days.to_string());

    let response = reqwest::Client::new()
        .get(url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch calendar events from server: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "Calendar server events error ({}): {}",
            status, body
        ));
    }

    response
        .json::<Vec<CalendarEvent>>()
        .await
        .map_err(|e| format!("Failed to parse calendar events response: {}", e))
}

#[tauri::command]
pub async fn get_upcoming_calendar_events(
    handle: tauri::AppHandle,
    max_results: Option<u32>,
) -> Result<Vec<CalendarEvent>, String> {
    get_calendar_events_from_server(&handle, max_results, 0, 30).await
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountEmailPreview {
    pub id: String,
    pub thread_id: String,
    #[serde(default = "default_account_email_direction")]
    pub direction: String,
    pub subject: String,
    pub from_name: Option<String>,
    pub from_email: String,
    pub to_emails: Vec<String>,
    pub sent_at: i64,
    pub body_preview: String,
    pub gmail_url: String,
    #[serde(default)]
    pub cc_emails: Vec<String>,
    #[serde(default)]
    pub body_text: Option<String>,
    #[serde(default)]
    pub body_markdown: Option<String>,
    #[serde(default)]
    pub original_text: Option<String>,
    #[serde(default)]
    pub attachments: Vec<String>,
    #[serde(default)]
    pub inline_images: Vec<AccountEmailInlineImage>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountEmailInlineImage {
    pub attachment_id: String,
    pub content_id: String,
    pub file_name: String,
    pub content_type: String,
    pub alt_text: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountEmailInlineImageData {
    pub file_name: String,
    pub content_type: String,
    pub data_base64: String,
}

fn default_account_email_direction() -> String {
    "incoming".to_string()
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountEmailPage {
    pub messages: Vec<AccountEmailPreview>,
    pub next_page_token: Option<String>,
    pub failed_thread_ids: Vec<String>,
    #[serde(default)]
    pub sync_error: Option<String>,
}

#[tauri::command]
pub async fn get_account_email_page(
    handle: tauri::AppHandle,
    vault_id: String,
    account_identifier: String,
    page_token: Option<String>,
) -> Result<AccountEmailPage, String> {
    let access_token = get_valid_access_token(&handle).await?;
    let mut url = reqwest::Url::parse(&format!(
        "{}/api/auth/gmail/account-email-page",
        SyncConfig::default().server_url.trim_end_matches("/")
    ))
    .map_err(|error| error.to_string())?;
    url.query_pairs_mut()
        .append_pair("vault_id", &vault_id)
        .append_pair("account_identifier", &account_identifier);
    if let Some(token) = page_token {
        url.query_pairs_mut().append_pair("page_token", &token);
    }
    let response = reqwest::Client::new()
        .get(url)
        .bearer_auth(access_token)
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!("Gmail conversation error ({}): {}", status, body));
    }
    response
        .json()
        .await
        .map_err(|error| format!("Failed to read Gmail conversations: {}", error))
}

#[tauri::command]
pub async fn get_account_email_inline_image(
    handle: tauri::AppHandle,
    vault_id: String,
    account_identifier: String,
    thread_id: String,
    message_id: String,
    attachment_id: String,
    content_id: String,
) -> Result<AccountEmailInlineImageData, String> {
    let access_token = get_valid_access_token(&handle).await?;
    let mut url = reqwest::Url::parse(&format!(
        "{}/api/auth/gmail/account-email-inline-image",
        SyncConfig::default().server_url.trim_end_matches("/")
    ))
    .map_err(|error| error.to_string())?;
    url.query_pairs_mut()
        .append_pair("vault_id", &vault_id)
        .append_pair("account_identifier", &account_identifier)
        .append_pair("thread_id", &thread_id)
        .append_pair("message_id", &message_id)
        .append_pair("attachment_id", &attachment_id)
        .append_pair("content_id", &content_id);
    let response = reqwest::Client::new()
        .get(url)
        .bearer_auth(access_token)
        .timeout(std::time::Duration::from_secs(60))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!("Gmail inline image error ({}): {}", status, body));
    }
    response
        .json()
        .await
        .map_err(|error| format!("Failed to read Gmail inline image: {}", error))
}

#[tauri::command]
pub async fn get_account_emails(
    handle: tauri::AppHandle,
    vault_id: String,
    account_identifier: String,
    max_results: Option<u32>,
    thread_id: Option<String>,
) -> Result<Vec<AccountEmailPreview>, String> {
    let access_token = get_valid_access_token(&handle).await?;
    let server_url = SyncConfig::default().server_url;
    let mut url = reqwest::Url::parse(&format!(
        "{}/api/auth/gmail/account-emails",
        server_url.trim_end_matches("/")
    ))
    .map_err(|error| format!("Failed to build Gmail server URL: {}", error))?;
    url.query_pairs_mut()
        .append_pair("vault_id", vault_id.trim())
        .append_pair("account_identifier", account_identifier.trim())
        .append_pair(
            "max_results",
            &max_results.unwrap_or(8).clamp(1, 8).to_string(),
        );

    if let Some(thread_id) = thread_id {
        url.query_pairs_mut()
            .append_pair("thread_id", thread_id.trim());
    }
    let response = reqwest::Client::new()
        .get(url)
        .bearer_auth(access_token)
        .send()
        .await
        .map_err(|error| format!("Failed to fetch account emails: {}", error))?;
    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        tracing::warn!(%status, %vault_id, %account_identifier, error = %body, "Account email request failed");
        return Err(format!("Gmail account email error ({}): {}", status, body));
    }

    response
        .json::<Vec<AccountEmailPreview>>()
        .await
        .map_err(|error| format!("Failed to parse account emails response: {}", error))
}

/// Calendar events for tray rendering.
pub async fn get_calendar_events_for_tray(
    handle: tauri::AppHandle,
    max_results: Option<u32>,
) -> Result<Vec<CalendarEvent>, String> {
    get_calendar_events_from_server(&handle, max_results, 12, 3).await
}

#[tauri::command]
pub async fn get_calendar_event_by_id(
    handle: tauri::AppHandle,
    event_id: String,
) -> Result<Option<CalendarEvent>, String> {
    if !is_calendar_api_enabled(&handle) {
        return Ok(None);
    }

    let trimmed_event_id = event_id.trim();
    if trimmed_event_id.is_empty() {
        return Ok(None);
    }

    let access_token = get_valid_access_token(&handle).await?;
    let server_url = SyncConfig::default().server_url;
    let url = format!(
        "{}/api/auth/calendar/event/{}",
        server_url.trim_end_matches("/"),
        urlencoding::encode(trimmed_event_id)
    );

    let response = reqwest::Client::new()
        .get(&url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch calendar event from server: {}", e))?;

    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!(
            "Calendar server event error ({}): {}",
            status, body
        ));
    }

    response
        .json::<Option<CalendarEvent>>()
        .await
        .map_err(|e| format!("Failed to parse calendar event response: {}", e))
}

#[derive(Debug, Deserialize)]
struct ServerCalendarWatchResponse {
    #[serde(default)]
    expiration_ms: Option<i64>,
}

/// Register a Google Calendar push notification channel through the sync server.
#[tauri::command]
pub async fn register_calendar_watch(handle: tauri::AppHandle) -> Result<Option<i64>, String> {
    if !is_calendar_api_enabled(&handle) {
        return Ok(None);
    }

    let access_token = get_valid_access_token(&handle).await?;
    let server_url = SyncConfig::default().server_url;
    let url = format!(
        "{}/api/auth/calendar/watch",
        server_url.trim_end_matches("/")
    );

    let response = reqwest::Client::new()
        .post(&url)
        .bearer_auth(&access_token)
        .send()
        .await
        .map_err(|e| format!("Failed to register calendar watch: {}", e))?;

    if !response.status().is_success() {
        let status = response.status();
        let body = response.text().await.unwrap_or_default();
        return Err(format!("Calendar watch error ({}): {}", status, body));
    }

    let parsed = response
        .json::<ServerCalendarWatchResponse>()
        .await
        .map_err(|e| format!("Failed to parse calendar watch response: {}", e))?;
    Ok(parsed.expiration_ms)
}

// ==================== Email Notification Preferences ====================

#[derive(Debug, Serialize, Deserialize)]
pub struct EmailNotificationPreferences {
    pub enabled: bool,
    pub task_assigned: bool,
    pub account_comments: bool,
}

async fn email_notification_preferences_request(
    handle: &tauri::AppHandle,
    preferences: Option<EmailNotificationPreferences>,
) -> Result<EmailNotificationPreferences, String> {
    let token = get_valid_access_token(handle).await?;
    let url = format!(
        "{}/api/email/notification-preferences",
        SyncConfig::default().server_url.trim_end_matches('/')
    );
    let client = reqwest::Client::new();
    let request = match preferences {
        Some(preferences) => client.put(&url).json(&preferences),
        None => client.get(&url),
    };
    let response = request
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(20))
        .send()
        .await
        .map_err(|error| format!("Email preferences request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "Email preferences request failed ({})",
            response.status()
        ));
    }
    response
        .json()
        .await
        .map_err(|error| format!("Failed to read email preferences: {error}"))
}

#[tauri::command]
pub async fn get_email_notification_preferences(
    handle: tauri::AppHandle,
) -> Result<EmailNotificationPreferences, String> {
    email_notification_preferences_request(&handle, None).await
}

#[tauri::command]
pub async fn update_email_notification_preferences(
    handle: tauri::AppHandle,
    preferences: EmailNotificationPreferences,
) -> Result<EmailNotificationPreferences, String> {
    email_notification_preferences_request(&handle, Some(preferences)).await
}

// ==================== Session Persistence ====================

const SESSION_FILE: &str = "oauth_session.json";
const DEVELOPMENT_SESSION_FILE: &str = "oauth_session.development.json";
const OAUTH_KEYRING_SERVICE: &str = "org.idacommunity.desktop.oauth";
const CREDENTIAL_STORE_STORAGE: &str = "os-credential-store-v1";
const DEVELOPMENT_FILE_STORAGE: &str = "development-file-v1";
const SIGNED_OUT_STORAGE: &str = "signed-out-v1";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum OAuthSessionStorage {
    CredentialStore,
    DevelopmentFile,
}

fn oauth_session_storage() -> OAuthSessionStorage {
    match option_env!("IDA_OAUTH_SESSION_STORAGE") {
        Some("development-file") => OAuthSessionStorage::DevelopmentFile,
        _ => OAuthSessionStorage::CredentialStore,
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedSessionMetadata {
    storage: String,
    user_info: UserInfo,
    expires_at: Option<i64>,
}

#[derive(Debug, Serialize, Deserialize)]
struct PersistedSessionStorageMarker {
    storage: String,
}

fn oauth_keyring_entry(app_data_dir: &Path) -> anyhow::Result<keyring::Entry> {
    let profile_key = format!(
        "{:x}",
        Sha256::digest(app_data_dir.to_string_lossy().as_bytes())
    );
    keyring::Entry::new(OAUTH_KEYRING_SERVICE, &profile_key)
        .map_err(|error| anyhow::anyhow!("Failed to open OS credential store: {error}"))
}

fn write_private_file(path: &Path, contents: &[u8]) -> anyhow::Result<()> {
    use std::io::Write;

    #[cfg(unix)]
    {
        let mut file = OpenOptions::new()
            .create(true)
            .truncate(true)
            .write(true)
            .mode(0o600)
            .open(path)?;
        file.write_all(contents)?;
        file.sync_all()?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }

    #[cfg(not(unix))]
    std::fs::write(path, contents)?;

    Ok(())
}

fn write_session_metadata(
    session_path: &Path,
    storage: &str,
    session: &PersistedSession,
) -> anyhow::Result<()> {
    let metadata = PersistedSessionMetadata {
        storage: storage.to_string(),
        user_info: session.user_info.clone(),
        expires_at: session.expires_at,
    };
    write_private_file(
        session_path,
        serde_json::to_string_pretty(&metadata)?.as_bytes(),
    )
}

fn load_development_session(app_data_dir: &Path) -> Option<PersistedSession> {
    let path = app_data_dir.join(DEVELOPMENT_SESSION_FILE);
    let json = std::fs::read_to_string(&path).ok()?;
    match serde_json::from_str(&json) {
        Ok(session) => Some(session),
        Err(error) => {
            eprintln!("[OAuth] Failed to parse development OAuth session: {error}");
            None
        }
    }
}

fn load_keyring_session(app_data_dir: &Path) -> Option<PersistedSession> {
    let entry = match oauth_keyring_entry(app_data_dir) {
        Ok(entry) => entry,
        Err(error) => {
            eprintln!("[OAuth] {error}");
            return None;
        }
    };

    match entry.get_password() {
        Ok(json) => match serde_json::from_str::<PersistedSession>(&json) {
            Ok(session) => Some(session),
            Err(error) => {
                eprintln!("[OAuth] Failed to parse secure persisted session: {error}");
                None
            }
        },
        Err(keyring::Error::NoEntry) => None,
        Err(error) => {
            eprintln!("[OAuth] Failed to load secure persisted session: {error}");
            None
        }
    }
}

/// Save OAuth secrets to the configured session backend. Stable builds use the
/// operating system credential store; ad-hoc macOS builds use a private
/// development-only file because their Keychain identity changes on rebuild.
pub fn persist_session(app_data_dir: &Path, session: &PersistedSession) -> anyhow::Result<()> {
    use anyhow::Context;

    std::fs::create_dir_all(app_data_dir)?;
    let session_path = app_data_dir.join(SESSION_FILE);
    let credential_json = serde_json::to_string(session)?;

    match oauth_session_storage() {
        OAuthSessionStorage::CredentialStore => {
            oauth_keyring_entry(app_data_dir)?
                .set_password(&credential_json)
                .map_err(|error| {
                    anyhow::anyhow!("Failed to store OAuth session securely: {error}")
                })?;
            write_session_metadata(&session_path, CREDENTIAL_STORE_STORAGE, session)
                .with_context(|| format!("Failed to write OAuth metadata to {:?}", session_path))?;
            let development_path = app_data_dir.join(DEVELOPMENT_SESSION_FILE);
            if development_path.exists() {
                std::fs::remove_file(development_path)?;
            }
            println!(
                "[OAuth] Session persisted securely for {}",
                session.user_info.email
            );
        }
        OAuthSessionStorage::DevelopmentFile => {
            let development_path = app_data_dir.join(DEVELOPMENT_SESSION_FILE);
            write_private_file(&development_path, credential_json.as_bytes()).with_context(
                || {
                    format!(
                        "Failed to write development OAuth session to {:?}",
                        development_path
                    )
                },
            )?;
            write_session_metadata(&session_path, DEVELOPMENT_FILE_STORAGE, session)
                .with_context(|| format!("Failed to write OAuth metadata to {:?}", session_path))?;
            println!(
                "[OAuth] Session persisted for ad-hoc development build for {}",
                session.user_info.email
            );
        }
    }
    Ok(())
}

/// Load the OAuth session from the configured backend. Legacy plaintext session
/// files are migrated in place and are never accepted unless the new write
/// succeeds.
pub fn load_persisted_session(app_data_dir: &Path) -> Option<PersistedSession> {
    let session_path = app_data_dir.join(SESSION_FILE);
    if !session_path.exists() {
        return match oauth_session_storage() {
            OAuthSessionStorage::CredentialStore => load_keyring_session(app_data_dir),
            OAuthSessionStorage::DevelopmentFile => None,
        };
    }

    let json = match std::fs::read_to_string(&session_path) {
        Ok(json) => json,
        Err(error) => {
            eprintln!("[OAuth] Failed to read persisted session metadata: {error}");
            return None;
        }
    };

    if let Ok(marker) = serde_json::from_str::<PersistedSessionStorageMarker>(&json) {
        if marker.storage == SIGNED_OUT_STORAGE {
            return None;
        }
        match oauth_session_storage() {
            OAuthSessionStorage::DevelopmentFile => {
                // Never touch Keychain from an ad-hoc build. Its changing code
                // requirement is what causes macOS to prompt after rebuilds.
                if marker.storage != DEVELOPMENT_FILE_STORAGE {
                    return None;
                }
                let session = load_development_session(app_data_dir)?;
                println!(
                    "[OAuth] Loaded development session for {}",
                    session.user_info.email
                );
                return Some(session);
            }
            OAuthSessionStorage::CredentialStore => {
                if marker.storage == DEVELOPMENT_FILE_STORAGE {
                    let session = load_development_session(app_data_dir)?;
                    if let Err(error) = persist_session(app_data_dir, &session) {
                        eprintln!("[OAuth] Failed to migrate development OAuth session: {error}");
                        return None;
                    }
                    return Some(session);
                }
                if marker.storage == CREDENTIAL_STORE_STORAGE {
                    let session = load_keyring_session(app_data_dir)?;
                    println!(
                        "[OAuth] Loaded secure persisted session for {}",
                        session.user_info.email
                    );
                    return Some(session);
                }
                return None;
            }
        }
    }

    let session = match serde_json::from_str::<PersistedSession>(&json) {
        Ok(session) => session,
        Err(error) => {
            eprintln!("[OAuth] Failed to parse legacy persisted session: {error}");
            return None;
        }
    };

    if let Err(error) = persist_session(app_data_dir, &session) {
        eprintln!("[OAuth] Failed to migrate legacy OAuth session securely: {error}");
        return None;
    }

    println!(
        "[OAuth] Migrated legacy OAuth session for {} to the configured session store",
        session.user_info.email
    );
    Some(session)
}

/// Clear the persisted OAuth session
pub fn clear_persisted_session(app_data_dir: &Path) -> anyhow::Result<()> {
    let session_path = app_data_dir.join(SESSION_FILE);
    let development_path = app_data_dir.join(DEVELOPMENT_SESSION_FILE);
    match oauth_session_storage() {
        OAuthSessionStorage::CredentialStore => {
            match oauth_keyring_entry(app_data_dir)?.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(error) => {
                    return Err(anyhow::anyhow!(
                        "Failed to remove OAuth session from OS credential store: {error}"
                    ));
                }
            }
            if session_path.exists() {
                std::fs::remove_file(&session_path)?;
            }
        }
        OAuthSessionStorage::DevelopmentFile => {
            // Do not touch an old Keychain item from an ad-hoc build: doing so
            // would recreate the password prompt this backend is designed to avoid.
            let marker = PersistedSessionStorageMarker {
                storage: SIGNED_OUT_STORAGE.to_string(),
            };
            write_private_file(
                &session_path,
                serde_json::to_string_pretty(&marker)?.as_bytes(),
            )?;
        }
    }
    if development_path.exists() {
        std::fs::remove_file(development_path)?;
    }
    println!("[OAuth] Cleared persisted session");
    Ok(())
}

/// Restore session into AuthState (called on app startup)
/// Includes refresh token and expiration for automatic token refresh
pub fn restore_session_to_state(auth_state: &AuthState, session: &PersistedSession) {
    if let Ok(mut token) = auth_state.access_token.lock() {
        *token = Some(session.access_token.clone());
    }
    if let Ok(mut user_info) = auth_state.user_info.lock() {
        *user_info = Some(session.user_info.clone());
    }
    // Restore refresh token for automatic token refresh
    if let Ok(mut refresh) = auth_state.refresh_token.lock() {
        *refresh = session.refresh_token.clone();
    }
    // Restore expiration time
    if let Ok(mut expires) = auth_state.expires_at.lock() {
        *expires = session.expires_at;
    }

    // Also set the global proxy auth token
    crate::proxy::set_auth_token(Some(session.access_token.clone()));

    let has_refresh = session.refresh_token.is_some();
    let is_expired = is_token_expired(session.expires_at);
    println!(
        "[OAuth] Session restored for {}, has_refresh_token: {}, is_expired: {}",
        session.user_info.email, has_refresh, is_expired
    );
}

/// Sign out - clear session from memory and disk
#[tauri::command]
pub async fn sign_out(handle: tauri::AppHandle) -> Result<(), String> {
    // Clear from memory
    if let Some(auth_state) = handle.try_state::<AuthState>() {
        if let Ok(mut token) = auth_state.access_token.lock() {
            *token = None;
        }
        if let Ok(mut user_info) = auth_state.user_info.lock() {
            *user_info = None;
        }
        if let Ok(mut refresh) = auth_state.refresh_token.lock() {
            *refresh = None;
        }
        if let Ok(mut expires) = auth_state.expires_at.lock() {
            *expires = None;
        }
    }

    // Clear the global proxy auth token
    crate::proxy::set_auth_token(None);

    // Clear from disk
    if let Some(app_data_dir) = get_active_profile_dir(&handle) {
        let _ = clear_persisted_session(&app_data_dir);
    }

    // Emit event to frontend
    handle.emit("oauth-signed-out", ()).ok();

    // Refresh tray menu to clear meetings section.
    crate::refresh_tray_menu(handle.clone());

    Ok(())
}
