//! Workspace-scoped membership granted when a signed-in teammate opens its URL.
use crate::{
    auth::{AuthError, AuthState, AuthenticatedUser},
    sync::{accessible_vault_info, is_personal_domain, CloudVaultInfo},
};
use axum::{
    extract::{Path, State},
    Json,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Clone, Copy, Debug, PartialEq, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "lowercase")]
#[sqlx(type_name = "text", rename_all = "lowercase")]
enum JoinAccess {
    Off,
    Read,
    Write,
}

#[derive(Serialize)]
pub struct DomainJoinSettings {
    domain: Option<String>,
    slug: Option<String>,
    access: JoinAccess,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateDomainJoin {
    access: JoinAccess,
}

fn workspace_domain(owner: &str) -> Option<String> {
    let (_, domain) = owner.trim().rsplit_once('@')?;
    if domain.is_empty() || is_personal_domain(owner.trim()) {
        return None;
    }
    Some(domain.to_ascii_lowercase())
}

fn db_error(error: sqlx::Error) -> AuthError {
    tracing::error!(%error, "Workspace domain join failed");
    AuthError {
        error: "db_error".into(),
        message: "Could not complete workspace domain join request".into(),
    }
}

fn missing() -> AuthError {
    AuthError {
        error: "not_found".into(),
        message: "Workspace not found".into(),
    }
}

pub async fn get_settings(
    State(state): State<Arc<AuthState>>,
    Path(id): Path<String>,
) -> Result<Json<DomainJoinSettings>, AuthError> {
    let (owner, slug, access): (String, Option<String>, JoinAccess) = sqlx::query_as(
        "SELECT owner_email, slug, domain_join_access FROM vaults WHERE vault_id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(db_error)?
    .ok_or_else(missing)?;
    Ok(Json(DomainJoinSettings {
        domain: workspace_domain(&owner),
        slug,
        access,
    }))
}

pub async fn update_settings(
    State(state): State<Arc<AuthState>>,
    Path(id): Path<String>,
    Json(update): Json<UpdateDomainJoin>,
) -> Result<Json<DomainJoinSettings>, AuthError> {
    let Json(mut settings) = get_settings(State(state.clone()), Path(id.clone())).await?;
    if update.access != JoinAccess::Off && settings.domain.is_none() {
        return Err(AuthError {
            error: "invalid_request".into(),
            message: "Domain joining requires a workspace with a company email domain".into(),
        });
    }
    let saved = sqlx::query(
        "UPDATE vaults SET domain_join_access = $2 WHERE vault_id = $1 AND deleted_at IS NULL",
    )
    .bind(id)
    .bind(update.access)
    .execute(state.db.get_pool())
    .await
    .map_err(db_error)?;
    if saved.rows_affected() == 0 {
        return Err(missing());
    }
    settings.access = update.access;
    Ok(Json(settings))
}

pub async fn join(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(slug): Path<String>,
) -> Result<Json<CloudVaultInfo>, AuthError> {
    let mut tx = state.db.get_pool().begin().await.map_err(db_error)?;
    // Serialize with setting changes and archival before granting membership.
    let (id, owner, access): (String, String, JoinAccess) = sqlx::query_as(
        "SELECT vault_id, owner_email, domain_join_access FROM vaults WHERE slug = $1 AND deleted_at IS NULL FOR SHARE",
    )
    .bind(&slug)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db_error)?
    .ok_or_else(missing)?;

    let email = user.email.trim().to_ascii_lowercase();
    let email_domain = email.rsplit_once('@').map(|(_, domain)| domain);
    let domain_matches =
        workspace_domain(&owner).is_some_and(|domain| Some(domain.as_str()) == email_domain);
    if access != JoinAccess::Off && domain_matches {
        sqlx::query(
            "INSERT INTO vault_members (vault_id, email, can_read, can_write, can_admin, created_at)
             SELECT $1, $2, true, $3, false, $4
             WHERE NOT EXISTS (SELECT 1 FROM vault_members WHERE vault_id = $1 AND lower(email) = $2)
             ON CONFLICT (vault_id, email) DO NOTHING",
        )
        .bind(&id)
        .bind(&email)
        .bind(access == JoinAccess::Write)
        .bind(chrono::Utc::now().timestamp())
        .execute(&mut *tx)
        .await
        .map_err(db_error)?;
    }
    tx.commit().await.map_err(db_error)?;
    // Return the effective permission, including existing explicit or organization access.
    accessible_vault_info(&state, &user, &id).await
}

#[cfg(test)]
mod tests {
    use super::workspace_domain;

    #[test]
    fn workspace_domain_uses_the_owners_company_email() {
        assert_eq!(
            workspace_domain("Owner@Company.Test").as_deref(),
            Some("company.test")
        );
        for email in [
            "owner@Gmail.com",
            "user@outlook.com",
            "missing-domain",
            "user@",
        ] {
            assert_eq!(workspace_domain(email), None);
        }
    }
}
