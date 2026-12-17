//! Server-owned workspace capabilities. Missing settings are deliberately off.
use crate::{
    admin::check_super_admin,
    auth::{AuthError, AuthState, AuthenticatedUser},
    db::CloudDB,
};
use axum::{
    extract::{Path, State},
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Debug, Default, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct WorkspaceFeatures {
    pub account_email_enabled: bool,
}

fn db_error(error: sqlx::Error) -> AuthError {
    tracing::error!(%error, "Workspace feature settings failed");
    AuthError {
        error: "db_error".into(),
        message: "Could not load or save workspace features".into(),
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CommentEmailSettings {
    enabled: bool,
}

fn missing_workspace() -> AuthError {
    AuthError {
        error: "not_found".into(),
        message: "Workspace not found".into(),
    }
}

pub async fn get_comment_emails(
    State(state): State<Arc<AuthState>>,
    Path(workspace_id): Path<String>,
) -> Result<Json<CommentEmailSettings>, AuthError> {
    let enabled = sqlx::query_scalar(
        "SELECT comment_emails_enabled FROM vaults WHERE vault_id = $1 AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(db_error)?
    .ok_or_else(missing_workspace)?;
    Ok(Json(CommentEmailSettings { enabled }))
}

pub async fn update_comment_emails(
    State(state): State<Arc<AuthState>>,
    Path(workspace_id): Path<String>,
    Json(settings): Json<CommentEmailSettings>,
) -> Result<Json<CommentEmailSettings>, AuthError> {
    let mut tx = state.db.get_pool().begin().await.map_err(db_error)?;
    let update = sqlx::query(
        "UPDATE vaults SET comment_emails_enabled = $2 WHERE vault_id = $1 AND deleted_at IS NULL",
    )
    .bind(&workspace_id)
    .bind(settings.enabled)
    .execute(&mut *tx)
    .await
    .map_err(db_error)?;
    if update.rows_affected() == 0 {
        return Err(missing_workspace());
    }
    if !settings.enabled {
        // Older deliveries only identify the source comment via the event key.
        sqlx::query(
            "UPDATE email_notification_deliveries d SET status = 'skipped',
                 updated_at = $2, last_error = 'Disabled by workspace admin'
             WHERE notification_type = 'account_comment' AND status IN ('pending','failed','sending')
               AND (payload->>'vault_id' = $1 OR (payload->>'vault_id' IS NULL AND EXISTS (
                 SELECT 1 FROM vault_account_comments c WHERE c.vault_id = $1
                   AND c.account_id = d.payload->>'account_id'
                   AND d.event_key = 'account_comment:' || c.id || ':' || d.recipient_email)))",
        )
        .bind(&workspace_id)
        .bind(chrono::Utc::now().timestamp())
        .execute(&mut *tx)
        .await
        .map_err(db_error)?;
    }
    tx.commit().await.map_err(db_error)?;
    Ok(Json(settings))
}

impl CloudDB {
    pub async fn account_email_enabled(&self, vault_id: &str) -> Result<bool, sqlx::Error> {
        Ok(sqlx::query_scalar::<_, bool>(
            "SELECT account_email_enabled FROM workspace_features WHERE vault_id = $1",
        )
        .bind(vault_id)
        .fetch_optional(self.get_pool())
        .await?
        .unwrap_or(false))
    }
}

async fn read(db: &CloudDB, workspace_id: &str) -> Result<Json<WorkspaceFeatures>, AuthError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM vaults WHERE vault_id = $1 AND deleted_at IS NULL)",
    )
    .bind(workspace_id)
    .fetch_one(db.get_pool())
    .await
    .map_err(db_error)?;
    if !exists {
        return Err(missing_workspace());
    }
    Ok(Json(WorkspaceFeatures {
        account_email_enabled: db
            .account_email_enabled(workspace_id)
            .await
            .map_err(db_error)?,
    }))
}

pub async fn get_workspace_features(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
) -> Result<Json<WorkspaceFeatures>, AuthError> {
    if !state
        .db
        .can_read_vault(&workspace_id, &user.email, &user.org_ids)
        .await
        .map_err(|_| AuthError {
            error: "db_error".into(),
            message: "Could not validate workspace access".into(),
        })?
    {
        return Err(AuthError {
            error: "forbidden".into(),
            message: "Workspace access required".into(),
        });
    }
    read(&state.db, &workspace_id).await
}

pub async fn get_admin_workspace_features(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
) -> Result<Json<WorkspaceFeatures>, AuthError> {
    check_super_admin(&user, &state.db).await?;
    read(&state.db, &workspace_id).await
}

pub async fn update_admin_workspace_features(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
    Json(config): Json<WorkspaceFeatures>,
) -> Result<Json<WorkspaceFeatures>, AuthError> {
    check_super_admin(&user, &state.db).await?;
    let _ = read(&state.db, &workspace_id).await?;
    sqlx::query(
        "INSERT INTO workspace_features (vault_id, account_email_enabled, updated_at, updated_by)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (vault_id) DO UPDATE SET account_email_enabled = EXCLUDED.account_email_enabled,
         updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by"
    ).bind(&workspace_id).bind(config.account_email_enabled).bind(chrono::Utc::now().timestamp())
        .bind(&user.email).execute(state.db.get_pool()).await.map_err(db_error)?;
    tracing::info!(admin = %user.email, %workspace_id, enabled = config.account_email_enabled, "Updated account email feature");
    Ok(Json(config))
}
