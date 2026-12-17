//! Server-owned Gmail ingestion. Provider cursors only advance after durable
//! queue writes; archive writes and attachment imports are idempotent on retry.
use super::gmail_credentials::CredentialCipher;
use super::*;
use std::time::Duration as StdDuration;

const POLL_SECONDS: i64 = 60;
const RUN_SECONDS: u64 = 240;
const LEASE_SECONDS: i64 = 600;

#[derive(PartialEq, Serialize, Deserialize)]
pub(super) struct ConnectionCredentials {
    pub client_id: String,
    pub client_secret: Option<String>,
    pub refresh_token: String,
}

#[derive(Deserialize)]
struct GmailProfile {
    #[serde(rename = "emailAddress")]
    email: String,
    #[serde(rename = "historyId")]
    history_id: String,
}

#[derive(Clone)]
struct Target {
    vault: String,
    account: String,
    // Domains and exact external contact addresses; persisted in the legacy domains key.
    domains: Vec<String>,
}

fn failure(kind: &str, message: &str) -> AuthError {
    AuthError {
        error: kind.into(),
        message: message.into(),
    }
}

async fn refresh(credentials: &mut ConnectionCredentials) -> Result<String, AuthError> {
    let mut form = vec![
        ("client_id", credentials.client_id.as_str()),
        ("refresh_token", credentials.refresh_token.as_str()),
        ("grant_type", "refresh_token"),
    ];
    if let Some(secret) = &credentials.client_secret {
        form.push(("client_secret", secret));
    }
    let token_url = reqwest::Url::parse("https://oauth2.googleapis.com/token").unwrap();
    #[cfg(test)]
    let token_url = gmail_test_url(token_url);
    let response = GOOGLE_API_CLIENT
        .post(token_url)
        .form(&form)
        .send()
        .await
        .map_err(|_| failure("gmail_api_error", "Google is unavailable"))?;
    let status = response.status();
    // Never log or return provider responses from a credential exchange.
    if !status.is_success() {
        return Err(failure(
            if status.is_client_error() && status != reqwest::StatusCode::TOO_MANY_REQUESTS {
                "missing_auth"
            } else {
                "gmail_api_error"
            },
            "Could not refresh Gmail authorization",
        ));
    }
    let token: GoogleRefreshTokenResponse = response
        .json()
        .await
        .map_err(|_| failure("gmail_api_error", "Invalid Google token response"))?;
    if let Some(next) = token.refresh_token {
        credentials.refresh_token = next;
    }
    Ok(token.access_token)
}

fn bearer(token: &str) -> Result<HeaderMap, AuthError> {
    let mut headers = HeaderMap::new();
    headers.insert(
        header::AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {token}"))
            .map_err(|_| failure("missing_auth", "Invalid Gmail authorization"))?,
    );
    Ok(headers)
}

async fn profile(state: &Arc<AuthState>, headers: &HeaderMap) -> Result<GmailProfile, AuthError> {
    let body = request_google_gmail_json(
        state,
        headers,
        reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/profile").unwrap(),
    )
    .await?;
    serde_json::from_str(&body)
        .map_err(|_| failure("gmail_api_error", "Invalid Gmail profile response"))
}

/// Authenticate the *refresh* token too. A caller cannot register somebody
/// else's mailbox by supplying its own bearer token and a different refresh token.
async fn enroll(
    state: &Arc<AuthState>,
    email: &str,
    mut credentials: ConnectionCredentials,
) -> Result<(), AuthError> {
    let cipher = CredentialCipher::from_env()?;
    let token = refresh(&mut credentials).await?;
    let mailbox = profile(state, &bearer(&token)?).await?;
    if !mailbox.email.eq_ignore_ascii_case(email) {
        return Err(failure(
            "forbidden",
            "Gmail connection must belong to the signed-in user",
        ));
    }
    let email = email.trim().to_ascii_lowercase();
    let sealed = cipher.seal(
        &email,
        &serde_json::to_string(&credentials).map_err(db_error)?,
    )?;
    sqlx::query(
        "INSERT INTO gmail_connections(mailbox_email, credentials, updated_at) VALUES($1,$2,$3)
        ON CONFLICT(mailbox_email) DO UPDATE SET credentials=EXCLUDED.credentials, status='pending',
        last_error=NULL, next_sync_at=0, updated_at=EXCLUDED.updated_at",
    )
    .bind(&email)
    .bind(sealed)
    .bind(Utc::now().timestamp())
    .execute(state.db.get_pool())
    .await
    .map_err(db_error)?;
    Ok(())
}

pub(super) async fn enroll_web(
    state: &Arc<AuthState>,
    email: &str,
    refresh_token: &str,
) -> Result<(), AuthError> {
    enroll(
        state,
        email,
        ConnectionCredentials {
            client_id: oauth_client_id()?,
            client_secret: Some(oauth_client_secret()?),
            refresh_token: refresh_token.into(),
        },
    )
    .await
}

#[derive(Deserialize)]
struct ConnectRequest {
    #[serde(flatten)]
    credentials: ConnectionCredentials,
    #[serde(default)]
    automatic: bool,
}

async fn connect(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<ConnectRequest>,
) -> Result<StatusCode, AuthError> {
    let credentials = request.credentials;
    if request.automatic {
        let existing: Option<(String, Vec<u8>)> = sqlx::query_as(
            "SELECT status,credentials FROM gmail_connections WHERE mailbox_email=$1",
        )
        .bind(&user.email)
        .fetch_optional(state.db.get_pool())
        .await
        .map_err(db_error)?;
        if let Some((status, sealed)) = existing {
            if status == "disconnected" {
                return Ok(StatusCode::NO_CONTENT);
            }
            let saved = CredentialCipher::from_env()?.open(&user.email, &sealed)?;
            if serde_json::from_str::<ConnectionCredentials>(&saved)
                .ok()
                .as_ref()
                == Some(&credentials)
            {
                return Ok(StatusCode::NO_CONTENT);
            }
        }
    }
    if credentials.refresh_token.is_empty()
        || credentials.refresh_token.len() > 8192
        || credentials.client_id.len() > 1024
        || credentials
            .client_secret
            .as_ref()
            .is_some_and(|s| s.len() > 1024)
    {
        return Err(failure(
            "invalid_request",
            "Invalid Gmail connection credentials",
        ));
    }
    enroll(&state, &user.email, credentials).await?;
    Ok(StatusCode::NO_CONTENT)
}

async fn disconnect(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<StatusCode, AuthError> {
    // Keep a tombstone so migration from older browser sessions cannot reconnect.
    sqlx::query("UPDATE gmail_connections SET credentials=''::bytea, status='disconnected', next_sync_at=0, lease_token=NULL, lease_until=0, updated_at=$2 WHERE mailbox_email=$1")
        .bind(&user.email).bind(Utc::now().timestamp()).execute(state.db.get_pool()).await.map_err(db_error)?;
    Ok(StatusCode::NO_CONTENT)
}

#[derive(Serialize)]
struct SyncStatus {
    status: String,
    last_success_at: Option<i64>,
    last_error: Option<String>,
    backfill_complete: bool,
    pending_threads: i64,
}

async fn status(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<GmailAccountEmailPageQuery>,
) -> Result<impl IntoResponse, AuthError> {
    let (account, domains) =
        authorized_email_account(&state, &user, &query.vault_id, &query.account_identifier).await?;
    let connection: Option<(String, Option<i64>, Option<String>)> = sqlx::query_as(
        "SELECT status,last_success_at,last_error FROM gmail_connections WHERE mailbox_email=$1",
    )
    .bind(&user.email)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(db_error)?;
    let (status, last_success_at, last_error) =
        connection.unwrap_or(("not_connected".into(), None, None));
    let complete: bool = !domains.is_empty()
        && sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM gmail_account_backfill WHERE mailbox_email=$1 AND vault_id=$2 AND account_id=$3 AND domains=$4 AND completed)")
            .bind(&user.email).bind(&query.vault_id).bind(account).bind(domain_key(&domains)).fetch_one(state.db.get_pool()).await.map_err(db_error)?;
    let pending: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM gmail_thread_jobs WHERE mailbox_email=$1")
            .bind(&user.email)
            .fetch_one(state.db.get_pool())
            .await
            .map_err(db_error)?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(SyncStatus {
            status,
            last_success_at,
            last_error,
            backfill_complete: domains.is_empty() || (complete && pending == 0),
            pending_threads: pending,
        }),
    ))
}

pub(super) fn router() -> Router<Arc<AuthState>> {
    Router::new()
        .route("/gmail/connection", post(connect).delete(disconnect))
        .route("/gmail/sync-status", get(status))
}

// Includes exact contact addresses so contact changes restart historical backfills.
fn domain_key(domains: &[String]) -> String {
    let mut domains = domains.to_vec();
    domains.sort();
    domains.dedup();
    domains.join(",")
}

async fn targets(state: &Arc<AuthState>, email: &str) -> Result<Vec<Target>, AuthError> {
    let candidates: Vec<(String, String, Option<String>)> = sqlx::query_as(
        "SELECT a.vault_id,a.id,a.domain FROM vault_accounts a
         JOIN vaults v ON v.vault_id=a.vault_id AND v.deleted_at IS NULL
         JOIN workspace_features f ON f.vault_id=a.vault_id AND f.account_email_enabled
         WHERE NOT a.deleted",
    )
    .fetch_all(state.db.get_pool())
    .await
    .map_err(db_error)?;
    let mut targets = vec![];
    for (vault, account, raw) in candidates {
        if !state
            .db
            .can_access_account_for_user(&vault, &account, email)
            .await
            .map_err(db_error)?
        {
            continue;
        }
        let domains =
            account_email_matchers(state, &vault, &account, raw.as_deref(), email).await?;
        if !domains.is_empty() {
            targets.push(Target {
                vault,
                account,
                domains,
            });
        }
    }
    Ok(targets)
}

async fn enqueue(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    email: &str,
    threads: &[String],
    priority: i32,
) -> Result<(), AuthError> {
    sqlx::query("INSERT INTO gmail_thread_jobs(mailbox_email,thread_id,priority) SELECT $1,unnest($2::text[]),$3
        ON CONFLICT(mailbox_email,thread_id) DO UPDATE SET revision=gmail_thread_jobs.revision+1, priority=GREATEST(gmail_thread_jobs.priority,EXCLUDED.priority), next_attempt_at=0")
        .bind(email).bind(threads).bind(priority).execute(&mut **tx).await.map_err(db_error)?;
    Ok(())
}

/// Enqueue before checkpointing, including label-only changes and deletions.
/// History IDs are opaque decimal strings and must never be compared as floats.
fn history_threads(page: &serde_json::Value) -> Vec<String> {
    let mut ids = HashSet::new();
    if let Some(history) = page.get("history").and_then(|v| v.as_array()) {
        for event in history {
            for field in [
                "messages",
                "messagesAdded",
                "messagesDeleted",
                "labelsAdded",
                "labelsRemoved",
            ] {
                if let Some(items) = event.get(field).and_then(|v| v.as_array()) {
                    for item in items {
                        let message = item.get("message").unwrap_or(item);
                        if let Some(id) = message.get("threadId").and_then(|v| v.as_str()) {
                            ids.insert(id.to_string());
                        }
                    }
                }
            }
        }
    }
    let mut ids: Vec<_> = ids.into_iter().collect();
    ids.sort();
    ids
}

async fn discover_history(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    email: &str,
    history_id: Option<String>,
) -> Result<(), AuthError> {
    let Some(start) = history_id else {
        let current = profile(state, headers).await?;
        sqlx::query("UPDATE gmail_connections SET history_id=$2,history_page_token=NULL WHERE mailbox_email=$1")
            .bind(email)
            .bind(current.history_id)
            .execute(state.db.get_pool())
            .await
            .map_err(db_error)?;
        return Ok(());
    };
    let mut page_token: Option<String> = sqlx::query_scalar(
        "SELECT history_page_token FROM gmail_connections WHERE mailbox_email=$1",
    )
    .bind(email)
    .fetch_one(state.db.get_pool())
    .await
    .map_err(db_error)?;
    for _ in 0..5 {
        let mut url =
            reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/history").unwrap();
        url.query_pairs_mut()
            .append_pair("startHistoryId", &start)
            .append_pair("maxResults", "100");
        if let Some(token) = &page_token {
            url.query_pairs_mut().append_pair("pageToken", token);
        }
        let body = match request_google_gmail_json(state, headers, url).await {
            Ok(body) => body,
            Err(error) if error.error == "gmail_not_found" => {
                // An expired history cursor requires another full backfill. The
                // archive is retained and first-copy semantics prevent rewrites.
                let current = profile(state, headers).await?;
                let mut tx = state.db.get_pool().begin().await.map_err(db_error)?;
                sqlx::query("UPDATE gmail_account_backfill SET completed=false,page_token=NULL WHERE mailbox_email=$1").bind(email).execute(&mut *tx).await.map_err(db_error)?;
                sqlx::query("UPDATE gmail_connections SET history_id=$2,history_page_token=NULL WHERE mailbox_email=$1")
                    .bind(email)
                    .bind(current.history_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(db_error)?;
                tx.commit().await.map_err(db_error)?;
                return Ok(());
            }
            Err(error) if error.error == "gmail_invalid_request" && page_token.is_some() => {
                sqlx::query(
                    "UPDATE gmail_connections SET history_page_token=NULL WHERE mailbox_email=$1",
                )
                .bind(email)
                .execute(state.db.get_pool())
                .await
                .map_err(db_error)?;
                return Ok(());
            }
            Err(error) => return Err(error),
        };
        let page: serde_json::Value = serde_json::from_str(&body).map_err(db_error)?;
        let history = page
            .get("historyId")
            .and_then(|v| v.as_str())
            .ok_or_else(|| failure("gmail_api_error", "Gmail history cursor is missing"))?;
        page_token = page
            .get("nextPageToken")
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let mut tx = state.db.get_pool().begin().await.map_err(db_error)?;
        enqueue(&mut tx, email, &history_threads(&page), 100).await?;
        sqlx::query("UPDATE gmail_connections SET history_page_token=$2 WHERE mailbox_email=$1")
            .bind(email)
            .bind(&page_token)
            .execute(&mut *tx)
            .await
            .map_err(db_error)?;
        if page_token.is_none() {
            sqlx::query("UPDATE gmail_connections SET history_id=$2,history_page_token=NULL WHERE mailbox_email=$1")
                .bind(email)
                .bind(history)
                .execute(&mut *tx)
                .await
                .map_err(db_error)?;
        }
        tx.commit().await.map_err(db_error)?;
        if page_token.is_none() {
            return Ok(());
        }
    }
    Ok(())
}

async fn discover_backfill(
    state: &Arc<AuthState>,
    headers: &HeaderMap,
    email: &str,
    targets: &[Target],
) -> Result<(), AuthError> {
    for target in targets {
        sqlx::query("INSERT INTO gmail_account_backfill(mailbox_email,vault_id,account_id,domains) VALUES($1,$2,$3,$4)
            ON CONFLICT(mailbox_email,vault_id,account_id) DO UPDATE SET domains=EXCLUDED.domains, page_token=NULL,completed=false,updated_at=0
            WHERE gmail_account_backfill.domains<>EXCLUDED.domains")
            .bind(email).bind(&target.vault).bind(&target.account).bind(domain_key(&target.domains)).execute(state.db.get_pool()).await.map_err(db_error)?;
    }
    // Fair round-robin backfill; a large old mailbox cannot monopolize a run.
    // Drop stale discovery state when access is revoked. Re-granting access
    // starts a fresh backfill, including messages received while inaccessible.
    let allowed: Vec<String> = targets
        .iter()
        .map(|t| format!("{}:{}", t.vault, t.account))
        .collect();
    sqlx::query("DELETE FROM gmail_account_backfill WHERE mailbox_email=$1 AND NOT ((vault_id || ':' || account_id)=ANY($2))")
        .bind(email).bind(allowed).execute(state.db.get_pool()).await.map_err(db_error)?;
    let rows: Vec<(String, String, String, Option<String>)> = sqlx::query_as("SELECT vault_id,account_id,domains,page_token FROM gmail_account_backfill WHERE mailbox_email=$1 AND NOT completed ORDER BY updated_at,vault_id,account_id LIMIT 4")
        .bind(email).fetch_all(state.db.get_pool()).await.map_err(db_error)?;
    for (vault, account, domains, token) in rows {
        let Some(target) = targets
            .iter()
            .find(|t| t.vault == vault && t.account == account)
        else {
            continue;
        };
        let mut url =
            reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/threads").unwrap();
        url.query_pairs_mut()
            .append_pair(
                "q",
                &format!("{} -in:spam", gmail_search_query(&target.domains)),
            )
            .append_pair("includeSpamTrash", "true")
            .append_pair("maxResults", "25");
        if let Some(token) = &token {
            url.query_pairs_mut().append_pair("pageToken", token);
        }
        let body = match request_google_gmail_json(state, headers, url).await {
            Err(error) if error.error == "gmail_invalid_request" && token.is_some() => {
                // Gmail page tokens can expire during a lengthy backfill.
                sqlx::query("UPDATE gmail_account_backfill SET page_token=NULL WHERE mailbox_email=$1 AND vault_id=$2 AND account_id=$3")
                    .bind(email).bind(&vault).bind(&account).execute(state.db.get_pool()).await.map_err(db_error)?;
                continue;
            }
            result => result?,
        };
        let page: GmailThreadListResponse = serde_json::from_str(&body).map_err(db_error)?;
        let mut tx = state.db.get_pool().begin().await.map_err(db_error)?;
        enqueue(
            &mut tx,
            email,
            &page.threads.into_iter().map(|t| t.id).collect::<Vec<_>>(),
            0,
        )
        .await?;
        sqlx::query("UPDATE gmail_account_backfill SET page_token=$4,completed=$5,updated_at=$6 WHERE mailbox_email=$1 AND vault_id=$2 AND account_id=$3 AND domains=$7")
            .bind(email).bind(&vault).bind(&account).bind(&page.next_page_token).bind(page.next_page_token.is_none()).bind(Utc::now().timestamp()).bind(domains)
            .execute(&mut *tx).await.map_err(db_error)?;
        tx.commit().await.map_err(db_error)?;
    }
    Ok(())
}

async fn capture_thread(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    headers: &HeaderMap,
    thread: &str,
    targets: &[Target],
) -> Result<(), AuthError> {
    let mut url =
        reqwest::Url::parse("https://gmail.googleapis.com/gmail/v1/users/me/threads").unwrap();
    url.path_segments_mut().unwrap().push(thread);
    url.query_pairs_mut().append_pair("format", "full");
    let body = match request_google_gmail_json(state, headers, url).await {
        Err(error) if error.error == "gmail_not_found" => return Ok(()),
        result => result?,
    };
    let thread: GmailThread = serde_json::from_str(&body).map_err(db_error)?;
    let mut attachment_failure = false;
    for target in targets {
        // Avoid an ACL round trip for every unrelated account in a mailbox.
        // Authorization and account email matching are repeated before writing.
        if !thread
            .messages
            .iter()
            .any(|m| message_matches_account(m, &target.domains))
        {
            continue;
        }
        let active: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM gmail_connections WHERE mailbox_email=$1 AND status<>'disconnected')")
            .bind(&user.email).fetch_one(state.db.get_pool()).await.map_err(db_error)?;
        if !active {
            return Err(failure("missing_auth", "Background email is disconnected"));
        }
        // Recheck capabilities and ACLs immediately before persisting, including
        // when the workspace or account was removed during a long backfill.
        let current_domains =
            match authorized_email_account(state, user, &target.vault, &target.account).await {
                Ok((_, domains)) => domains,
                Err(error)
                    if matches!(
                        error.error.as_str(),
                        "not_found" | "forbidden" | "feature_disabled"
                    ) =>
                {
                    continue
                }
                Err(error) => return Err(error),
            };
        let mut messages = match account_thread_messages_for_capture(
            thread.messages.clone(),
            &user.email,
            &current_domains,
        ) {
            Ok(messages) => messages,
            Err(error) if error.error == "not_found" => continue,
            Err(error) => return Err(error),
        };
        let scopes = [target.vault.clone()];
        state
            .db
            .with_workspace_context(&user.email, &scopes, async {
                // Save bodies first so attachment storage availability cannot lose mail.
                state
                    .db
                    .archive_account_emails(&target.vault, &target.account, &user.email, &messages)
                    .await
                    .map_err(db_error)?;
                attachments::import(
                    state,
                    user,
                    headers,
                    &target.vault,
                    &target.account,
                    &mut messages,
                )
                .await?;
                attachment_failure |= messages.iter().any(|m| m.attachment_import_error.is_some());
                Ok::<_, AuthError>(())
            })
            .await?;
    }
    if attachment_failure {
        return Err(failure(
            "attachment_import_error",
            "Some email attachments are waiting to retry",
        ));
    }
    Ok(())
}

async fn process_threads(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    headers: &HeaderMap,
    targets: &[Target],
) -> Result<(), AuthError> {
    let jobs: Vec<(String, i64)> = sqlx::query_as("SELECT thread_id,revision FROM gmail_thread_jobs WHERE mailbox_email=$1 AND next_attempt_at<=$2 ORDER BY priority DESC,next_attempt_at,thread_id DESC LIMIT 20")
        .bind(&user.email).bind(Utc::now().timestamp()).fetch_all(state.db.get_pool()).await.map_err(db_error)?;
    let mut had_failure = false;
    for (thread, revision) in jobs {
        match capture_thread(state, user, headers, &thread, targets).await {
            Ok(()) => {
                sqlx::query("DELETE FROM gmail_thread_jobs WHERE mailbox_email=$1 AND thread_id=$2 AND revision=$3")
                    .bind(&user.email).bind(thread).bind(revision).execute(state.db.get_pool()).await.map_err(db_error)?;
            }
            Err(error) if matches!(error.error.as_str(), "missing_auth" | "forbidden") => {
                return Err(error)
            }
            Err(error) => {
                had_failure = true;
                // Keep failures durable, with bounded exponential backoff.
                sqlx::query("UPDATE gmail_thread_jobs SET attempts=attempts+1,next_attempt_at=$4 + LEAST(3600, 60 * power(2,LEAST(attempts,6))::bigint) WHERE mailbox_email=$1 AND thread_id=$2 AND revision=$3")
                    .bind(&user.email).bind(&thread).bind(revision).bind(Utc::now().timestamp()).execute(state.db.get_pool()).await.map_err(db_error)?;
                warn!(kind=%error.error, "Background email thread will retry");
            }
        }
    }
    let retry_pending: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM gmail_thread_jobs WHERE mailbox_email=$1 AND attempts>0)",
    )
    .bind(&user.email)
    .fetch_one(state.db.get_pool())
    .await
    .map_err(db_error)?;
    if had_failure || retry_pending {
        return Err(failure(
            "thread_retry_pending",
            "Some email is waiting to retry",
        ));
    }
    Ok(())
}

async fn renew_watch(
    state: &Arc<AuthState>,
    email: &str,
    headers: &HeaderMap,
) -> Result<(), AuthError> {
    let Ok(topic) = std::env::var("GMAIL_PUBSUB_TOPIC") else {
        return Ok(());
    };
    if topic.trim().is_empty() {
        return Ok(());
    }
    let expires: Option<i64> =
        sqlx::query_scalar("SELECT watch_expires_at FROM gmail_connections WHERE mailbox_email=$1")
            .bind(email)
            .fetch_one(state.db.get_pool())
            .await
            .map_err(db_error)?;
    if expires.is_some_and(|expires| expires > Utc::now().timestamp() + 86_400) {
        return Ok(());
    }
    let token = headers
        .get(header::AUTHORIZATION)
        .unwrap()
        .to_str()
        .map_err(db_error)?;
    let response = GOOGLE_API_CLIENT
        .post("https://gmail.googleapis.com/gmail/v1/users/me/watch")
        .header(header::AUTHORIZATION, token)
        .json(&serde_json::json!({"topicName":topic}))
        .send()
        .await
        .map_err(|_| failure("gmail_api_error", "Gmail watch is unavailable"))?;
    if !response.status().is_success() {
        return Err(failure(
            "gmail_api_error",
            "Could not renew Gmail notifications",
        ));
    }
    let watch: serde_json::Value = response.json().await.map_err(db_error)?;
    let expiration = watch
        .get("expiration")
        .and_then(|v| v.as_str())
        .and_then(|s| s.parse::<i64>().ok())
        .ok_or_else(|| failure("gmail_api_error", "Gmail watch expiration is missing"))?
        / 1000;
    // A watch's historyId is NOT a synchronization checkpoint.
    sqlx::query("UPDATE gmail_connections SET watch_expires_at=$2 WHERE mailbox_email=$1")
        .bind(email)
        .bind(expiration)
        .execute(state.db.get_pool())
        .await
        .map_err(db_error)?;
    Ok(())
}

async fn run_mailbox(state: &Arc<AuthState>, email: &str) -> Result<(), AuthError> {
    let targets = targets(state, email).await?;
    if targets.is_empty() {
        sqlx::query("DELETE FROM gmail_account_backfill WHERE mailbox_email=$1")
            .bind(email)
            .execute(state.db.get_pool())
            .await
            .map_err(db_error)?;
        return Ok(());
    }
    let sealed: Vec<u8> = sqlx::query_scalar("SELECT credentials FROM gmail_connections WHERE mailbox_email=$1 AND status<>'disconnected'")
        .bind(email).fetch_one(state.db.get_pool()).await.map_err(db_error)?;
    let cipher = CredentialCipher::from_env()?;
    let mut credentials: ConnectionCredentials =
        serde_json::from_str(&cipher.open(email, &sealed)?)
            .map_err(|_| failure("server_config", "Stored Gmail credentials are invalid"))?;
    let token = refresh(&mut credentials).await?;
    let next = cipher.seal(
        email,
        &serde_json::to_string(&credentials).map_err(db_error)?,
    )?;
    // Don't overwrite a connection replaced or disconnected during refresh.
    sqlx::query("UPDATE gmail_connections SET credentials=$3 WHERE mailbox_email=$1 AND credentials=$2 AND status<>'disconnected'")
        .bind(email).bind(sealed).bind(next).execute(state.db.get_pool()).await.map_err(db_error)?;
    let headers = bearer(&token)?;
    let user = authenticated_user_for_calendar_owner(state, email).await?;
    if let Err(error) = renew_watch(state, email, &headers).await {
        warn!(kind=%error.error, "Gmail push unavailable; polling continues");
    }
    let history: Option<String> =
        sqlx::query_scalar("SELECT history_id FROM gmail_connections WHERE mailbox_email=$1")
            .bind(email)
            .fetch_one(state.db.get_pool())
            .await
            .map_err(db_error)?;
    discover_history(state, &headers, email, history).await?;
    discover_backfill(state, &headers, email, &targets).await?;
    process_threads(state, &user, &headers, &targets).await
}

/// Upgrade existing browser connections without requiring an account-page visit.
async fn migrate_web_sessions(state: &Arc<AuthState>) -> Result<(), AuthError> {
    let sessions: Vec<(String, String)> = sqlx::query_as("SELECT DISTINCT ON (s.email) s.email,s.refresh_token FROM web_sessions s
        WHERE s.expires_at>$1 AND s.gmail_connection_attempt_at<$1-3600 AND s.refresh_token IS NOT NULL AND NOT EXISTS(SELECT 1 FROM gmail_connections c WHERE c.mailbox_email=s.email)
        ORDER BY s.email,s.created_at DESC LIMIT 10")
        .bind(Utc::now().timestamp()).fetch_all(state.db.get_pool()).await.map_err(db_error)?;
    for (email, refresh) in sessions {
        sqlx::query("UPDATE web_sessions SET gmail_connection_attempt_at=$2 WHERE email=$1")
            .bind(&email)
            .bind(Utc::now().timestamp())
            .execute(state.db.get_pool())
            .await
            .map_err(db_error)?;
        if let Err(error) = enroll_web(state, &email, &refresh).await {
            warn!(kind=%error.error, "Existing Gmail connection needs reconnection");
        }
    }
    Ok(())
}

async fn claim_mailbox(
    pool: &sqlx::PgPool,
    now: i64,
    lease: &str,
) -> Result<Option<String>, sqlx::Error> {
    sqlx::query_scalar("UPDATE gmail_connections SET lease_token=$2,lease_until=$3,status='syncing',next_sync_at=$1+60
        WHERE mailbox_email=(SELECT mailbox_email FROM gmail_connections WHERE status NOT IN ('disconnected','reconnect_required') AND next_sync_at<=$1 AND lease_until<$1 ORDER BY next_sync_at FOR UPDATE SKIP LOCKED LIMIT 1)
        RETURNING mailbox_email")
        .bind(now).bind(lease).bind(now + LEASE_SECONDS).fetch_optional(pool).await
}

async fn finish_mailbox(
    pool: &sqlx::PgPool,
    email: &str,
    lease: &str,
    error: Option<&str>,
    now: i64,
) -> Result<bool, sqlx::Error> {
    let reconnect = error.is_some_and(|kind| matches!(kind, "missing_auth" | "forbidden"));
    let status = if reconnect {
        "reconnect_required"
    } else if error.is_some() {
        "retrying"
    } else {
        "connected"
    };
    let result = sqlx::query("UPDATE gmail_connections SET status=$3,last_error=$4,
                        last_success_at=CASE WHEN $4::text IS NULL THEN $5 ELSE last_success_at END,
                        failure_count=CASE WHEN $4::text IS NULL OR $4='thread_retry_pending' THEN 0 ELSE failure_count+1 END,
                        next_sync_at=CASE WHEN $4='thread_retry_pending' THEN $5+$6
                          WHEN $4::text IS NOT NULL THEN $5+LEAST(3600,60*power(2,LEAST(failure_count,6))::bigint)
                          WHEN next_sync_at=0 OR history_page_token IS NOT NULL OR EXISTS(SELECT 1 FROM gmail_thread_jobs WHERE mailbox_email=$1 AND next_attempt_at<=$5)
                          OR EXISTS(SELECT 1 FROM gmail_account_backfill WHERE mailbox_email=$1 AND NOT completed) THEN $5+10 ELSE $5+$6 END,
                        lease_token=NULL,lease_until=0 WHERE mailbox_email=$1 AND lease_token=$2 AND status<>'disconnected'")
                        .bind(email).bind(lease).bind(status).bind(error).bind(now).bind(POLL_SECONDS).execute(pool).await?;
    Ok(result.rows_affected() == 1)
}

pub fn spawn_worker(state: Arc<AuthState>) {
    tokio::spawn(async move {
        if let Err(error) = CredentialCipher::from_env() {
            warn!(kind=%error.error, "Background email is unavailable: configure INTEGRATION_CREDENTIALS_KEY");
            return;
        }
        let mut ticker = tokio::time::interval(StdDuration::from_secs(10));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        let mut migration_at = 0;
        let mut migration: Option<tokio::task::JoinHandle<()>> = None;
        let mut tasks = tokio::task::JoinSet::new();
        loop {
            ticker.tick().await;
            while tasks.try_join_next().is_some() {}
            let now = Utc::now().timestamp();
            if now >= migration_at && migration.as_ref().is_none_or(|task| task.is_finished()) {
                let state = state.clone();
                migration = Some(tokio::spawn(async move {
                    if let Err(error) = migrate_web_sessions(&state).await {
                        warn!(kind=%error.error, "Gmail session migration will retry");
                    }
                }));
                migration_at = now + 300;
            }
            while tasks.len() < 2 {
                let lease = uuid::Uuid::new_v4().to_string();
                let claimed = claim_mailbox(state.db.get_pool(), now, &lease).await;
                let email = match claimed {
                    Ok(Some(email)) => email,
                    Ok(None) => break,
                    Err(error) => {
                        warn!(%error, "Could not claim Gmail sync");
                        break;
                    }
                };
                let state = state.clone();
                tasks.spawn(async move {
                    let outcome = tokio::time::timeout(
                        StdDuration::from_secs(RUN_SECONDS),
                        run_mailbox(&state, &email),
                    )
                    .await;
                    let error = match outcome {
                        Ok(Ok(())) => None,
                        Ok(Err(error)) => Some(error.error),
                        Err(_) => Some("sync_timeout".into()),
                    };
                    if let Err(error) = finish_mailbox(
                        state.db.get_pool(),
                        &email,
                        &lease,
                        error.as_deref(),
                        Utc::now().timestamp(),
                    )
                    .await
                    {
                        warn!(%error, "Could not finish Gmail sync; lease will expire");
                    }
                });
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_queues_all_changes_without_duplicates_or_numeric_conversion() {
        let page = serde_json::json!({"historyId":"18446744073709551615", "history":[
            {"messages":[{"threadId":"a"}],"messagesAdded":[{"message":{"threadId":"a"}}]},
            {"labelsAdded":[{"message":{"threadId":"b"},"labelIds":["TRASH"]}]},
            {"messagesDeleted":[{"message":{"threadId":"c"}}]},
            {"labelsRemoved":[{"message":{"threadId":"d"}}]}
        ]});
        assert_eq!(history_threads(&page), vec!["a", "b", "c", "d"]);
        assert!(history_threads(&serde_json::json!({})).is_empty());
    }
}

#[cfg(test)]
mod integration_tests {
    use super::*;
    use axum::extract::OriginalUri;
    use std::sync::atomic::{AtomicBool, Ordering};

    #[derive(Clone)]
    struct FakeGmail {
        email: String,
        incremental: Arc<AtomicBool>,
        fail_thread: Arc<AtomicBool>,
        fail_history_page: Arc<AtomicBool>,
        expired_history: Arc<AtomicBool>,
        include_oversized: Arc<AtomicBool>,
    }

    fn message(id: &str, labels: &[&str], from: &str) -> serde_json::Value {
        serde_json::json!({"id":id,"threadId":id,"internalDate":"1700000000000","labelIds":labels,
            "payload":{"mimeType":"text/plain","headers":[{"name":"From","value":from},
                {"name":"To","value":"Rep <rep@example.test>"},{"name":"Subject","value":"Important account mail"}],
                "body":{"data":base64::engine::general_purpose::URL_SAFE_NO_PAD.encode("Keep this email even after deletion")}}})
    }

    async fn fake_google(State(fake): State<FakeGmail>, OriginalUri(uri): OriginalUri) -> Response {
        let query: HashMap<String, String> =
            url::form_urlencoded::parse(uri.query().unwrap_or("").as_bytes())
                .into_owned()
                .collect();
        let path = uri.path();
        let value = if path == "/token" {
            serde_json::json!({"access_token":"worker-access-token","expires_in":3600})
        } else if path.ends_with("/profile") {
            serde_json::json!({"emailAddress":fake.email,"historyId":"100"})
        } else if path.ends_with("/history") {
            if fake.expired_history.load(Ordering::Relaxed) {
                return StatusCode::NOT_FOUND.into_response();
            }
            if fake.incremental.load(Ordering::Relaxed) {
                if query.contains_key("pageToken") {
                    if fake.fail_history_page.load(Ordering::Relaxed) {
                        return StatusCode::SERVICE_UNAVAILABLE.into_response();
                    }
                    serde_json::json!({"historyId":"105","history":[{"messagesAdded":[{"message":{"threadId":"d"}}]}]})
                } else {
                    serde_json::json!({"historyId":"105","nextPageToken":"history-page-2","history":[{"labelsAdded":[{"message":{"threadId":"c"}}]}]})
                }
            } else {
                serde_json::json!({"historyId":"100"})
            }
        } else if path.ends_with("/threads") {
            assert_eq!(
                query.get("includeSpamTrash").map(String::as_str),
                Some("true")
            );
            assert!(query["q"].contains("@customer.test"));
            if query.contains_key("pageToken") {
                serde_json::json!({"threads":[{"id":"b"}]})
            } else {
                serde_json::json!({"threads":[{"id":"a"}],"nextPageToken":"backfill-page-2"})
            }
        } else if let Some(id) = path.strip_prefix("/gmail/v1/users/me/threads/") {
            if id == "rate-limited" {
                return (StatusCode::FORBIDDEN, Json(serde_json::json!({"error":{"errors":[{"reason":"userRateLimitExceeded"}]}}))).into_response();
            }
            if id == "permission-denied" {
                return StatusCode::FORBIDDEN.into_response();
            }
            if id == "c" && fake.fail_thread.load(Ordering::Relaxed) {
                return StatusCode::SERVICE_UNAVAILABLE.into_response();
            }
            if id == "deleted" {
                return StatusCode::NOT_FOUND.into_response();
            }
            let labels = if id == "a" {
                vec!["TRASH"]
            } else {
                vec!["SENT"]
            };
            let mut mail = message(id, &labels, "Buyer <buyer@customer.test>");
            if fake.include_oversized.load(Ordering::Relaxed) && id == "oversized" {
                mail["payload"]["parts"] = serde_json::json!([{"mimeType":"application/pdf","filename":"too-large.pdf",
                    "body":{"attachmentId":"attachment","size":20971521},"headers":[{"name":"Content-Disposition","value":"attachment"}]}]);
            }
            serde_json::json!({"messages":[mail,message("spam", &["SPAM"], "spam@customer.test"),message("draft", &["DRAFT"], "draft@customer.test")]})
        } else {
            return StatusCode::NOT_FOUND.into_response();
        };
        Json(value).into_response()
    }

    async fn account(db: &crate::db::CloudDB, vault: &str, id: &str, owner: &str) {
        sqlx::query("INSERT INTO vault_accounts(id,owner_email,vault_id,name,domain,created_at,updated_at) VALUES($1,$2,$3,'Customer','customer.test',1,1)")
            .bind(id).bind(owner).bind(vault).execute(db.get_pool()).await.unwrap();
    }

    async fn archived(
        db: &crate::db::CloudDB,
        vault: &str,
        account: &str,
        email: &str,
    ) -> Vec<AccountEmailPreview> {
        db.archived_email_page(vault, account, email, None)
            .await
            .unwrap()
            .0
    }

    #[tokio::test]
    #[ignore = "requires disposable IDA_TEST_DATABASE_URL and INTEGRATION_CREDENTIALS_KEY"]
    async fn background_capture_backfills_trash_retries_resumes_and_enforces_access() {
        let database = std::env::var("IDA_TEST_DATABASE_URL").unwrap();
        let db = Arc::new(crate::db::CloudDB::new(&database).await.unwrap());
        let id = uuid::Uuid::new_v4().to_string();
        let email = format!("background-{id}@example.test");
        let other = format!("other-{id}@example.test");
        for user in [&email, &other] {
            db.upsert_user_on_login(user, "Rep", None, "test")
                .await
                .unwrap();
        }
        let vault = format!("background-{id}");
        let disabled = format!("disabled-{id}");
        let inaccessible = format!("inaccessible-{id}");
        for (v, owner) in [
            (&vault, &email),
            (&disabled, &email),
            (&inaccessible, &other),
        ] {
            db.register_vault(
                v,
                "Background email test",
                None,
                None,
                owner,
                None,
                None,
                None,
                None,
            )
            .await
            .unwrap();
            account(&db, v, v, owner).await;
            sqlx::query("INSERT INTO workspace_features(vault_id,account_email_enabled,updated_at,updated_by) VALUES($1,$2,1,$3)")
                .bind(v).bind(v!=&disabled).bind(owner).execute(db.get_pool()).await.unwrap();
        }
        let fake = FakeGmail {
            email: email.clone(),
            incremental: Arc::new(AtomicBool::new(false)),
            fail_thread: Arc::new(AtomicBool::new(false)),
            fail_history_page: Arc::new(AtomicBool::new(false)),
            expired_history: Arc::new(AtomicBool::new(false)),
            include_oversized: Arc::new(AtomicBool::new(false)),
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let server_fake = fake.clone();
        let server = tokio::spawn(async move {
            axum::serve(
                listener,
                Router::new().fallback(fake_google).with_state(server_fake),
            )
            .await
            .unwrap();
        });
        let db = GMAIL_TEST_ORIGIN.scope(origin, async {
            let state = Arc::new(AuthState { db:db.clone() });
            let credentials = || ConnectionCredentials { client_id:"desktop-client".into(),client_secret:Some("desktop-secret".into()),refresh_token:"offline-refresh".into() };
            enroll(&state,&email,credentials()).await.unwrap();
            assert_eq!(enroll(&state,&other,credentials()).await.unwrap_err().error,"forbidden");
            let owner=authenticated_user_for_calendar_owner(&state,&email).await.unwrap();
            // Explicit external contacts work without an account domain. Internal
            // teammates and deleted people/links must not broaden mailbox capture.
            sqlx::query("INSERT INTO vault_people(id,vault_id,canonical_email,created_at,updated_at) VALUES('advisor',$1,'Advisor@consultancy.test',1,1)")
                .bind(&vault).execute(db.get_pool()).await.unwrap();
            sqlx::query("INSERT INTO vault_account_people(id,vault_id,account_id,person_id,created_at,updated_at) VALUES('advisor-link',$1,$1,'advisor',1,1)")
                .bind(&vault).execute(db.get_pool()).await.unwrap();
            sqlx::query("INSERT INTO vault_people(id,vault_id,canonical_email,created_at,updated_at) VALUES
                ('rep',$1,$2,1,1),('teammate',$1,'teammate@example.test',1,1),
                ('affiliate',$1,'teammate@affiliate.test',1,1)")
                .bind(&vault).bind(&email).execute(db.get_pool()).await.unwrap();
            sqlx::query("INSERT INTO vault_account_people(id,vault_id,account_id,person_id,created_at,updated_at)
                SELECT id || '-link',$1,$1,id,1,1 FROM vault_people WHERE vault_id=$1 AND id<>'advisor'")
                .bind(&vault).execute(db.get_pool()).await.unwrap();
            sqlx::query("UPDATE vaults SET calendar_domain_rules = '{\"internal_domains\":[\"affiliate.test\"]}' WHERE vault_id=$1")
                .bind(&vault).execute(db.get_pool()).await.unwrap();
            sqlx::query("UPDATE vault_accounts SET domain=NULL WHERE vault_id=$1").bind(&vault).execute(db.get_pool()).await.unwrap();
            let contact_targets = targets(&state,&email).await.unwrap();
            let contact_target = contact_targets.iter().find(|t| t.vault==vault).unwrap();
            assert_eq!(contact_target.domains,vec!["advisor@consultancy.test"]);
            assert_eq!(authorized_email_account(&state,&owner,&vault,&vault).await.unwrap().1,contact_target.domains);
            for update in [
                "UPDATE vault_people SET is_internal=true WHERE vault_id=$1 AND id='advisor'",
                "UPDATE vault_people SET is_internal=false,deleted=true WHERE vault_id=$1 AND id='advisor'",
                "UPDATE vault_people SET deleted=false WHERE vault_id=$1 AND id='advisor'",
                "UPDATE vault_account_people SET deleted=true WHERE vault_id=$1 AND person_id='advisor'",
            ] {
                sqlx::query(update).bind(&vault).execute(db.get_pool()).await.unwrap();
                if update.contains("SET deleted=false") { continue; }
                assert!(!targets(&state,&email).await.unwrap().iter().any(|t| t.vault==vault));
                assert!(authorized_email_account(&state,&owner,&vault,&vault).await.unwrap().1.is_empty());
            }
            sqlx::query("UPDATE vault_accounts SET domain='customer.test' WHERE vault_id=$1").bind(&vault).execute(db.get_pool()).await.unwrap();
            let unrelated = format!("unrelated-{id}");
            account(&db, &vault, &unrelated, &email).await;
            sqlx::query("UPDATE vault_accounts SET domain='unrelated.test' WHERE vault_id=$1 AND id=$2")
                .bind(&vault).bind(&unrelated).execute(db.get_pool()).await.unwrap();
            sqlx::query("INSERT INTO vault_people(id,vault_id,canonical_email,created_at,updated_at) VALUES('shared-rep',$1,'rep@example.test',1,1)")
                .bind(&vault).execute(db.get_pool()).await.unwrap();
            sqlx::query("INSERT INTO vault_account_people(id,vault_id,account_id,person_id,created_at,updated_at) VALUES('shared-rep-link',$1,$2,'shared-rep',1,1)")
                .bind(&vault).bind(&unrelated).execute(db.get_pool()).await.unwrap();
            let authorized_targets=targets(&state,&email).await.unwrap();
            capture_thread(&state,&owner,&bearer("test").unwrap(),"relevant",&authorized_targets).await.unwrap();
            assert!(archived(&db,&vault,&unrelated,&email).await.is_empty());
            assert_eq!(archived(&db,&vault,&vault,&email).await.len(),1);
            sqlx::query("DELETE FROM account_email_archive WHERE vault_id=$1 AND thread_id='relevant'")
                .bind(&vault).execute(db.get_pool()).await.unwrap();
            sqlx::query("UPDATE vault_accounts SET deleted=true WHERE vault_id=$1 AND id=$2")
                .bind(&vault).bind(&unrelated).execute(db.get_pool()).await.unwrap();
            assert_eq!(capture_thread(&state,&owner,&bearer("test").unwrap(),"rate-limited",&authorized_targets).await.unwrap_err().error,"gmail_rate_limited");
            assert_eq!(capture_thread(&state,&owner,&bearer("test").unwrap(),"permission-denied",&authorized_targets).await.unwrap_err().error,"forbidden");
            let sealed: Vec<u8> = sqlx::query_scalar("SELECT credentials FROM gmail_connections WHERE mailbox_email=$1").bind(&email).fetch_one(db.get_pool()).await.unwrap();
            assert!(!String::from_utf8_lossy(&sealed).contains("offline-refresh"));
            run_mailbox(&state,&email).await.unwrap();
            let first = archived(&db,&vault,&vault,&email).await;
            assert_eq!(first.len(),1);
            assert_eq!(first[0].id,"a"); // Captured from Trash without a page visit.
            assert!(first[0].body_text.as_ref().unwrap().contains("Keep this email"));
            assert!(archived(&db,&disabled,&disabled,&email).await.is_empty());
            assert!(archived(&db,&inaccessible,&inaccessible,&email).await.is_empty());
            // Reopen the database between backfill pages, as after a restart.
            db.get_pool().close().await;
            let db = Arc::new(crate::db::CloudDB::new(&database).await.unwrap());
            let restarted = Arc::new(AuthState { db:db.clone() });
            run_mailbox(&restarted,&email).await.unwrap();
            assert_eq!(archived(&db,&vault,&vault,&email).await.len(),2);
            let cursor: (Option<String>,bool) = sqlx::query_as("SELECT page_token,completed FROM gmail_account_backfill WHERE mailbox_email=$1 AND vault_id=$2")
                .bind(&email).bind(&vault).fetch_one(db.get_pool()).await.unwrap();
            assert_eq!(cursor,(None,true));
            // New mail arrives after the backfill; one thread temporarily fails.
            fake.incremental.store(true,Ordering::Relaxed); fake.fail_thread.store(true,Ordering::Relaxed);
            fake.fail_history_page.store(true,Ordering::Relaxed);
            assert_eq!(run_mailbox(&restarted,&email).await.unwrap_err().error,"gmail_api_error");
            let saved_page: Option<String> = sqlx::query_scalar("SELECT history_page_token FROM gmail_connections WHERE mailbox_email=$1")
                .bind(&email).fetch_one(db.get_pool()).await.unwrap();
            assert_eq!(saved_page.as_deref(),Some("history-page-2"));
            fake.fail_history_page.store(false,Ordering::Relaxed);
            assert_eq!(run_mailbox(&restarted,&email).await.unwrap_err().error,"thread_retry_pending");
            let history: String = sqlx::query_scalar("SELECT history_id FROM gmail_connections WHERE mailbox_email=$1").bind(&email).fetch_one(db.get_pool()).await.unwrap();
            assert_eq!(history,"105"); // Both history pages were queued first.
            let attempts: i32 = sqlx::query_scalar("SELECT attempts FROM gmail_thread_jobs WHERE mailbox_email=$1 AND thread_id='c'").bind(&email).fetch_one(db.get_pool()).await.unwrap();
            assert_eq!(attempts,1);
            fake.fail_thread.store(false,Ordering::Relaxed);
            sqlx::query("UPDATE gmail_thread_jobs SET next_attempt_at=0 WHERE mailbox_email=$1").bind(&email).execute(db.get_pool()).await.unwrap();
            run_mailbox(&restarted,&email).await.unwrap();
            assert_eq!(archived(&db,&vault,&vault,&email).await.len(),4);
            // Body capture is durable even when attachment import fails.
            fake.incremental.store(false,Ordering::Relaxed); fake.include_oversized.store(true,Ordering::Relaxed);
            let mut tx=db.get_pool().begin().await.unwrap();
            enqueue(&mut tx,&email,&["oversized".into(),"deleted".into()],100).await.unwrap(); tx.commit().await.unwrap();
            assert_eq!(run_mailbox(&restarted,&email).await.unwrap_err().error,"thread_retry_pending");
            assert!(archived(&db,&vault,&vault,&email).await.iter().any(|m| m.id=="oversized"));
            // History expiry schedules a full rescan without erasing saved mail.
            fake.expired_history.store(true,Ordering::Relaxed);
            assert_eq!(run_mailbox(&restarted,&email).await.unwrap_err().error,"thread_retry_pending");
            assert_eq!(archived(&db,&vault,&vault,&email).await.len(),5);
            // Feature revocation stops ingestion even with jobs already queued.
            sqlx::query("UPDATE workspace_features SET account_email_enabled=false WHERE vault_id=$1").bind(&vault).execute(db.get_pool()).await.unwrap();
            let user=authenticated_user_for_calendar_owner(&restarted,&email).await.unwrap();
            let old_targets=vec![Target {vault:vault.clone(),account:vault.clone(),domains:vec!["customer.test".into()]}];
            capture_thread(&restarted,&user,&bearer("test").unwrap(),"never-capture",&old_targets).await.unwrap();
            assert_eq!(archived(&db,&vault,&vault,&email).await.len(),5);
            // New arrivals take priority over a large historical backlog.
            sqlx::query("UPDATE workspace_features SET account_email_enabled=true WHERE vault_id=$1").bind(&vault).execute(db.get_pool()).await.unwrap();
            let mut tx=db.get_pool().begin().await.unwrap();
            let old=(0..25).map(|i| format!("old-{i}")).collect::<Vec<_>>();
            enqueue(&mut tx,&email,&old,0).await.unwrap();
            enqueue(&mut tx,&email,&["fresh".into()],100).await.unwrap(); tx.commit().await.unwrap();
            assert_eq!(process_threads(&restarted,&user,&bearer("test").unwrap(),&old_targets).await.unwrap_err().error,"thread_retry_pending");
            assert_eq!(db.archived_email_threads(&vault,&vault,&email,&["fresh".into()]).await.unwrap().len(),1);
            // Only one server may own a mailbox; an abandoned lease is recoverable.
            let now=Utc::now().timestamp();
            assert_eq!(claim_mailbox(db.get_pool(),now,"worker-1").await.unwrap(),Some(email.clone()));
            assert!(claim_mailbox(db.get_pool(),now,"worker-2").await.unwrap().is_none());
            assert_eq!(claim_mailbox(db.get_pool(),now+LEASE_SECONDS+1,"worker-2").await.unwrap(),Some(email.clone()));
            assert!(!finish_mailbox(db.get_pool(),&email,"worker-1",None,now+LEASE_SECONDS+2).await.unwrap());
            assert!(finish_mailbox(db.get_pool(),&email,"worker-2",None,now+LEASE_SECONDS+2).await.unwrap());
            let later=now+LEASE_SECONDS+5000;
            assert_eq!(claim_mailbox(db.get_pool(),later,"worker-3").await.unwrap(),Some(email.clone()));
            finish_mailbox(db.get_pool(),&email,"worker-3",Some("gmail_rate_limited"),later).await.unwrap();
            let retry: (String,i64)=sqlx::query_as("SELECT status,next_sync_at FROM gmail_connections WHERE mailbox_email=$1").bind(&email).fetch_one(db.get_pool()).await.unwrap();
            assert_eq!(retry.0,"retrying"); assert!(retry.1>later);
            assert_eq!(claim_mailbox(db.get_pool(),retry.1+1,"worker-4").await.unwrap(),Some(email.clone()));
            finish_mailbox(db.get_pool(),&email,"worker-4",Some("missing_auth"),retry.1+1).await.unwrap();
            assert!(claim_mailbox(db.get_pool(),later+86400,"worker-5").await.unwrap().is_none());
            // Explicit disconnection cannot be undone by automatic desktop enrollment.
            disconnect(State(restarted.clone()),user.clone()).await.unwrap();
            connect(State(restarted.clone()),user.clone(),Json(ConnectRequest {credentials:credentials(),automatic:true})).await.unwrap();
            let status: String=sqlx::query_scalar("SELECT status FROM gmail_connections WHERE mailbox_email=$1").bind(&email).fetch_one(db.get_pool()).await.unwrap();
            assert_eq!(status,"disconnected");
            assert!(capture_thread(&restarted,&user,&bearer("test").unwrap(),"never-capture",&old_targets).await.is_err());
            db
        }).await;
        server.abort();
        for v in [&vault, &disabled, &inaccessible] {
            sqlx::query("DELETE FROM vaults WHERE vault_id=$1")
                .bind(v)
                .execute(db.get_pool())
                .await
                .unwrap();
        }
        for user in [&email, &other] {
            sqlx::query("DELETE FROM users WHERE email=$1")
                .bind(user)
                .execute(db.get_pool())
                .await
                .unwrap();
        }
    }
}
