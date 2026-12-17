use super::{auth::TokenIdentity, ApiError};
use crate::{
    auth::{AuthState, AuthenticatedUser},
    db::{CloudAccountComment, CloudDB},
};
use axum::{
    extract::{Path, State},
    routing::post,
    Extension, Json, Router,
};
use chrono::{DateTime, Utc};
use ida_sync::{AccountCommentData, AccountCommentMutation, MutationAction, SyncMessage};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::FromRow;
use std::sync::Arc;
use uuid::{Uuid, Version};

const IMPORT_ID_PREFIX: &[u8; 4] = b"ai2i";
const ID_NAMESPACE_ORIGIN: &str = "https://app.example.org";
const SOURCE_NAME: &str = "account_intelligence";
const DEVICE_ID: &str = "ida-comment-import";
pub(super) const PATH: &str = "/workspaces/{workspace}/comment-imports";

pub fn router() -> Router<Arc<AuthState>> {
    Router::new().route(PATH, post(import_comment))
}

pub(super) fn reserved_id(id: &Uuid) -> bool {
    id.get_version() == Some(Version::Custom) && id.as_bytes().starts_with(IMPORT_ID_PREFIX)
}

fn import_id(workspace: &str, account: &str, source_account: &str, source_event: &str) -> Uuid {
    // Match the Python client format, including JSON's default comma separator.
    let fields = [
        ID_NAMESPACE_ORIGIN,
        workspace,
        account,
        SOURCE_NAME,
        source_account,
        source_event,
    ];
    let key = fields
        .map(|field| serde_json::Value::String(field.to_owned()).to_string())
        .join(", ");
    let digest = Sha256::digest(format!("[{key}]"));
    let mut bytes = [0; 16];
    bytes[..4].copy_from_slice(IMPORT_ID_PREFIX);
    bytes[4..].copy_from_slice(&digest[..12]);
    bytes[6] = (bytes[6] & 0x0f) | 0x80;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    Uuid::from_bytes(bytes)
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct CommentImport {
    id: String,
    account_id: String,
    source_account_id: String,
    source_event_id: String,
    source_date: String,
    author_email: String,
    content: String,
}

impl CommentImport {
    fn validate(&mut self, workspace: &str) -> Result<i64, ApiError> {
        for (field, value) in [
            ("account_id", &self.account_id),
            ("source_account_id", &self.source_account_id),
            ("source_event_id", &self.source_event_id),
        ] {
            if value.is_empty()
                || value.len() > 512
                || value != value.trim()
                || value.chars().any(char::is_control)
            {
                return Err(ApiError::bad(format!("Invalid {field}")));
            }
        }
        let expected_id = import_id(
            workspace,
            &self.account_id,
            &self.source_account_id,
            &self.source_event_id,
        );
        if self.id != expected_id.to_string() {
            return Err(ApiError::bad(
                "ID must match the Account Intelligence source event",
            ));
        }
        if self.content.trim().is_empty() || self.content.contains('\0') {
            return Err(ApiError::bad("content must be nonempty text"));
        }
        self.author_email = normalized_email(&self.author_email)
            .ok_or_else(|| ApiError::bad("author_email must be a valid email address"))?;
        DateTime::parse_from_rfc3339(&self.source_date)
            .map(|date| date.timestamp())
            .map_err(|_| ApiError::bad("source_date must be an RFC 3339 timestamp"))
    }
}

fn normalized_email(value: &str) -> Option<String> {
    let email = value.trim();
    let (local, domain) = email.split_once('@')?;
    if email.len() > 254
        || local.len() > 64
        || local.split('.').any(|atom| {
            atom.is_empty()
                || atom.bytes().any(|byte| {
                    !byte.is_ascii_alphanumeric() && !b"!#$%&'*+-/=?^_`{|}~".contains(&byte)
                })
        })
        || !domain.contains('.')
        || domain.split('.').any(|label| {
            label.is_empty()
                || label.len() > 63
                || label.starts_with('-')
                || label.ends_with('-')
                || label
                    .bytes()
                    .any(|byte| !byte.is_ascii_alphanumeric() && byte != b'-')
        })
    {
        return None;
    }
    Some(email.to_ascii_lowercase())
}

#[derive(FromRow)]
struct ImportReceipt {
    comment_id: String,
    account_id: String,
    source_date: String,
    author_email: String,
    content_sha256: String,
}

#[derive(FromRow)]
struct ImportedComment {
    id: String,
    account_id: String,
    parent_id: Option<String>,
    author_email: Option<String>,
    content: String,
    created_at: i64,
    updated_at: i64,
}

impl From<ImportedComment> for CloudAccountComment {
    fn from(comment: ImportedComment) -> Self {
        Self {
            id: comment.id,
            account_id: comment.account_id,
            parent_id: comment.parent_id,
            author_email: comment.author_email,
            content: comment.content,
            created_at: comment.created_at,
            updated_at: comment.updated_at,
        }
    }
}

#[derive(Serialize)]
struct ImportResponse {
    data: CloudAccountComment,
    replayed: bool,
}

async fn import_comment(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    token: Option<Extension<TokenIdentity>>,
    Path(workspace): Path<String>,
    Json(mut request): Json<CommentImport>,
) -> Result<Json<ImportResponse>, ApiError> {
    let has_scopes = token.is_some_and(|Extension(token)| {
        ["write", "admin"]
            .iter()
            .all(|required| token.scopes.iter().any(|scope| scope == required))
    });
    if !has_scopes
        || !state
            .db
            .can_admin_vault(&workspace, &user.email)
            .await
            .map_err(ApiError::internal)?
        || !state
            .db
            .can_write_vault(&workspace, &user.email, &user.writable_orgs)
            .await
            .map_err(ApiError::internal)?
    {
        return Err(ApiError::forbidden());
    }
    let created_at = request.validate(&workspace)?;
    if !state
        .db
        .can_access_account_for_user(&workspace, &request.account_id, &user.email)
        .await
        .map_err(ApiError::internal)?
    {
        return Err(ApiError::missing());
    }
    let scopes = [workspace.clone()];
    let (response, broadcast) = state
        .db
        .with_workspace_context(
            &user.email,
            &scopes,
            persist_import(&state.db, &workspace, &user.email, request, created_at),
        )
        .await?;
    if let Some(message) = broadcast {
        if let Err(error) = state
            .db
            .notify_realtime_broadcast_scope("vault", Some(&user.email), Some(&workspace), &message)
            .await
        {
            tracing::warn!(%error, "Comment import committed; clients will recover through catch-up");
        }
    }
    Ok(Json(response))
}

async fn persist_import(
    db: &CloudDB,
    workspace: &str,
    actor: &str,
    request: CommentImport,
    created_at: i64,
) -> Result<(ImportResponse, Option<String>), ApiError> {
    let mut tx = db.get_pool().begin().await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("account-comment-import:{workspace}"))
        .execute(&mut *tx)
        .await?;
    let account: Option<String> = sqlx::query_scalar(
        "SELECT id FROM vault_accounts WHERE vault_id=$1 AND id=$2 AND deleted=false FOR SHARE",
    )
    .bind(workspace)
    .bind(&request.account_id)
    .fetch_optional(&mut *tx)
    .await?;
    if account.is_none() {
        return Err(ApiError::missing());
    }

    let content_hash = hex::encode(Sha256::digest(request.content.as_bytes()));
    let receipt = sqlx::query_as::<_, ImportReceipt>(
        "SELECT comment_id, account_id, source_date, author_email, content_sha256
         FROM vault_account_comment_imports
         WHERE vault_id=$1 AND source_account_id=$2 AND source_event_id=$3",
    )
    .bind(workspace)
    .bind(&request.source_account_id)
    .bind(&request.source_event_id)
    .fetch_optional(&mut *tx)
    .await?;
    if let Some(receipt) = receipt {
        if receipt.comment_id != request.id
            || receipt.account_id != request.account_id
            || receipt.source_date != request.source_date
            || receipt.author_email != request.author_email
            || receipt.content_sha256 != content_hash
        {
            return Err(ApiError::conflict(
                "Source event was already imported with a different payload",
            ));
        }
        let saved = sqlx::query_as::<_, ImportedComment>(
            "SELECT id, account_id, parent_id, author_email, content, created_at, updated_at
             FROM vault_account_comments WHERE vault_id=$1 AND id=$2 AND deleted=false FOR SHARE",
        )
        .bind(workspace)
        .bind(&request.id)
        .fetch_optional(&mut *tx)
        .await?
        .filter(|comment| {
            comment.account_id == request.account_id
                && comment.parent_id.is_none()
                && comment.author_email.as_deref() == Some(request.author_email.as_str())
                && comment.content == request.content
        })
        .ok_or_else(|| ApiError::conflict("The imported comment was edited or removed"))?;
        tx.commit().await?;
        return Ok((
            ImportResponse {
                data: saved.into(),
                replayed: true,
            },
            None,
        ));
    }

    let now = Utc::now().timestamp();
    CloudDB::ensure_pending_user_on(&mut tx, &request.author_email, now)
        .await
        .map_err(ApiError::internal)?;
    let saved = sqlx::query_as::<_, ImportedComment>(
        "INSERT INTO vault_account_comments
         (id,owner_email,vault_id,account_id,parent_id,author_email,content,created_at,updated_at,deleted)
         VALUES($1,$2,$3,$4,NULL,$2,$5,$6,$7,false)
         ON CONFLICT DO NOTHING
         RETURNING id, account_id, parent_id, author_email, content, created_at, updated_at",
    )
    .bind(&request.id)
    .bind(&request.author_email)
    .bind(workspace)
    .bind(&request.account_id)
    .bind(&request.content)
    .bind(created_at)
    .bind(now)
    .fetch_optional(&mut *tx)
    .await?
    .ok_or_else(|| ApiError::conflict("Import comment ID already exists without a matching source receipt"))?;

    sqlx::query(
        "INSERT INTO vault_account_comment_imports
         (vault_id,source_account_id,source_event_id,source_date,account_id,comment_id,author_email,content_sha256,actor_email,imported_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
    )
    .bind(workspace)
    .bind(&request.source_account_id)
    .bind(&request.source_event_id)
    .bind(&request.source_date)
    .bind(&request.account_id)
    .bind(&request.id)
    .bind(&request.author_email)
    .bind(content_hash)
    .bind(actor)
    .bind(now)
    .execute(&mut *tx)
    .await?;

    let sequence: i64 = sqlx::query_scalar("SELECT nextval('realtime_mutation_seq')")
        .fetch_one(&mut *tx)
        .await?;
    let now_ms = now * 1000;
    let message = SyncMessage::AccountComment(AccountCommentMutation {
        id: saved.id.clone(),
        action: MutationAction::Create,
        data: Some(AccountCommentData {
            account_id: saved.account_id.clone(),
            parent_id: None,
            author_email: saved.author_email.clone(),
            content: saved.content.clone(),
            created_at: saved.created_at,
            updated_at: saved.updated_at,
        }),
        mutation_id: None,
        device_id: Some(DEVICE_ID.to_owned()),
        client_ts: None,
        origin_connection_id: None,
        server_seq: Some(sequence),
        server_ts: Some(now_ms),
    });
    let serialized = serde_json::to_string(&message).map_err(ApiError::internal)?;
    sqlx::query(
        "INSERT INTO realtime_mutations_log(server_seq,scope_type,scope_id,email,message,created_at)
         VALUES($1,'vault',$2,$3,$4,$5)",
    )
    .bind(sequence)
    .bind(workspace)
    .bind(actor)
    .bind(&serialized)
    .bind(now_ms)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok((
        ImportResponse {
            data: saved.into(),
            replayed: false,
        },
        Some(serialized),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn import_id_matches_python_and_reserves_only_tagged_version_eight() {
        let id = import_id(
            "00000000-0000-4000-8000-000000000001",
            "example-account",
            "001Example",
            "timeline_event_é",
        );
        assert_eq!(id.to_string(), "61693269-48e1-839b-b638-fb92aca8165f");
        assert!(reserved_id(&id));
        assert!(!reserved_id(
            &Uuid::parse_str("61693269-0abc-4e39-afa5-60e65dc2905e").unwrap()
        ));
    }

    #[test]
    fn normalizes_verified_addresses_and_rejects_invalid_addresses() {
        assert_eq!(
            normalized_email("  Author.Tag+Alias@EXAMPLE.COM  ").as_deref(),
            Some("author.tag+alias@example.com")
        );
        for invalid in [
            "author",
            "author@one@two.com",
            ".author@example.com",
            "author@-example.com",
        ] {
            assert!(normalized_email(invalid).is_none(), "{invalid}");
        }
    }
}
