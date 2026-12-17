use axum::{
    extract::{Path, Query, State},
    routing::{delete, get, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tracing::{info, warn};

use crate::analytics::{AccessRequest, Analytics};
use crate::auth::{AuthError, AuthState, AuthenticatedUser};
use crate::db::UserPermission;
use ida_shared::types::WorkspaceNavigationConfig;

// ============================================================================
// Request/Response Types
// ============================================================================

#[derive(Debug, Deserialize)]
pub struct CreateOrganizationRequest {
    pub id: String,
    pub name: String,
    /// Optional domain to auto-associate (e.g., "acme.com")
    pub domain: Option<String>,
    /// Whether users from this domain get write access by default
    #[serde(default)]
    pub domain_auto_write: bool,
    /// Whether users from this domain can auto-discover org vaults
    #[serde(default = "default_domain_auto_discover_vaults")]
    pub domain_auto_discover_vaults: bool,
}

fn default_domain_auto_discover_vaults() -> bool {
    true
}

#[derive(Debug, Serialize)]
pub struct OrganizationResponse {
    pub id: String,
    pub name: String,
    pub domains: Vec<DomainInfo>,
    pub user_count: usize,
}

#[derive(Debug, Serialize)]
pub struct DomainInfo {
    pub domain: String,
    pub auto_grant_write: bool,
    pub auto_discover_vaults: bool,
}

#[derive(Debug, Deserialize)]
pub struct AddDomainRequest {
    pub org_id: String,
    pub domain: String,
    #[serde(default)]
    pub auto_grant_write: bool,
    #[serde(default = "default_domain_auto_discover_vaults")]
    pub auto_discover_vaults: bool,
}

#[derive(Debug, Deserialize)]
pub struct RemoveDomainRequest {
    pub domain: String,
}

#[derive(Debug, Deserialize)]
pub struct AddUserRequest {
    pub org_id: String,
    pub email: String,
    #[serde(default)]
    pub can_write: bool,
    #[serde(default)]
    pub can_admin: bool,
}

#[derive(Debug, Deserialize)]
pub struct RemoveUserRequest {
    pub org_id: String,
    pub email: String,
}

#[derive(Debug, Deserialize)]
pub struct UpdateUserNameRequest {
    pub org_id: String,
    pub email: String,
    pub name: String,
}

#[derive(Debug, Deserialize)]
pub struct ListUsersQuery {
    pub org_id: String,
}

#[derive(Debug, Serialize)]
pub struct UsersResponse {
    pub users: Vec<UserPermission>,
}

#[derive(Debug, Serialize)]
pub struct AdminResponse {
    pub success: bool,
    pub message: String,
}

#[derive(Debug, Serialize)]
pub struct OrganizationsListResponse {
    pub organizations: Vec<OrganizationResponse>,
}

#[derive(Debug, Serialize)]
pub struct WorkspaceMetricsResponse {
    pub workspaces: Vec<crate::analytics::WorkspaceMetrics>,
    pub total_count: usize,
}

#[derive(Debug, Serialize)]
pub struct WorkspaceUsersMetricsResponse {
    pub users: Vec<crate::analytics::WorkspaceUserMetrics>,
    pub total_count: usize,
}

#[derive(Debug, Deserialize)]
pub struct WebsiteAnalyticsQuery {
    #[serde(default = "default_website_analytics_days")]
    pub days: i32,
}

fn default_website_analytics_days() -> i32 {
    30
}

/// GET /api/admin/website-analytics - Anonymous marketing-site acquisition metrics.
pub async fn get_website_analytics(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<WebsiteAnalyticsQuery>,
) -> Result<Json<crate::analytics::WebsiteAnalyticsReport>, AuthError> {
    check_super_admin(&user, &state.db).await?;
    if !(1..=365).contains(&query.days) {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Analytics range must be between 1 and 365 days".to_string(),
        });
    }

    let report = Analytics::get_website_analytics_report(state.db.get_pool(), query.days)
        .await
        .map_err(|error| {
            warn!(error = %error, "Failed to load website analytics");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to load website analytics".to_string(),
            }
        })?;
    Ok(Json(report))
}

/// GET /api/admin/access-requests - List pending website leads.
pub async fn list_access_requests(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<Vec<AccessRequest>>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let requests = Analytics::get_access_requests(state.db.get_pool())
        .await
        .map_err(|error| {
            warn!(error = %error, "Failed to list access requests");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to list access requests".to_string(),
            }
        })?;

    Ok(Json(requests))
}

/// DELETE /api/admin/access-requests/{request_id} - Permanently dismiss a lead.
pub async fn dismiss_access_request(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(request_id): Path<String>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let request_id = request_id.trim();
    if uuid::Uuid::parse_str(request_id).is_err() {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Invalid access request ID".to_string(),
        });
    }

    let deleted = Analytics::delete_access_request_by_id(state.db.get_pool(), request_id)
        .await
        .map_err(|error| {
            warn!(error = %error, request_id, "Failed to dismiss access request");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to dismiss access request".to_string(),
            }
        })?;

    if !deleted {
        return Err(AuthError {
            error: "not_found".to_string(),
            message: "Access request not found".to_string(),
        });
    }

    info!(admin = %user.email, request_id, "Dismissed access request");

    Ok(Json(AdminResponse {
        success: true,
        message: "Lead dismissed".to_string(),
    }))
}

#[derive(Debug, Deserialize)]
pub struct ListSourcesQuery {
    pub org_id: String,
}

#[derive(Debug, Deserialize)]
pub struct AdminWorkspaceDataQuery {
    #[serde(default)]
    pub since: i64,
}

#[derive(Debug, Deserialize)]
pub struct ArchiveWorkspaceRequest {
    pub reason: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct WorkspaceNavigationConfigResponse {
    pub workspace_id: String,
    pub config: WorkspaceNavigationConfig,
    pub updated_at: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct SourcesResponse {
    pub sources: Vec<crate::db::CloudSource>,
}

#[derive(Debug, Deserialize)]
pub struct DeleteSourceRequest {
    pub org_id: String,
    pub source_id: String,
}

// ============================================================================
// Helper: Check Admin Permission
// ============================================================================

async fn check_admin_permission(
    user: &AuthenticatedUser,
    org_id: &str,
    db: &crate::db::CloudDB,
) -> Result<(), AuthError> {
    // Check if user has admin permission for this org
    let has_admin = db
        .has_admin_permission(&user.email, org_id)
        .await
        .unwrap_or(false);
    if !has_admin {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "Admin permission required for this operation".to_string(),
        });
    }
    Ok(())
}

async fn broadcast_org_users_sync_event(state: &Arc<AuthState>, org_id: &str, actor_email: &str) {
    let _ = (state, org_id, actor_email);
}

// ============================================================================
// Endpoints
// ============================================================================

/// POST /api/admin/orgs - Create a new organization
pub async fn create_organization(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<CreateOrganizationRequest>,
) -> Result<Json<OrganizationResponse>, AuthError> {
    info!(
        email = %user.email,
        org_id = %request.id,
        org_name = %request.name,
        "Creating new organization"
    );

    // Create the organization
    state
        .db
        .create_organization(&request.id, &request.name)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to create organization");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to create organization".to_string(),
            }
        })?;

    // Make the creator an admin
    state
        .db
        .add_user_permission(&user.email, &request.id, true, true, true)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to add admin permission");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to set admin permissions".to_string(),
            }
        })?;

    // Add domain if provided
    if let Some(domain) = &request.domain {
        state
            .db
            .add_organization_domain(
                domain,
                &request.id,
                request.domain_auto_write,
                request.domain_auto_discover_vaults,
            )
            .await
            .map_err(|e| {
                warn!(error = %e, "Failed to add domain");
                AuthError {
                    error: "db_error".to_string(),
                    message: "Failed to add domain".to_string(),
                }
            })?;
    }

    let domains = if let Some(domain) = request.domain {
        vec![DomainInfo {
            domain,
            auto_grant_write: request.domain_auto_write,
            auto_discover_vaults: request.domain_auto_discover_vaults,
        }]
    } else {
        vec![]
    };

    Ok(Json(OrganizationResponse {
        id: request.id,
        name: request.name,
        domains,
        user_count: 1,
    }))
}

/// GET /api/admin/orgs - List all organizations (shows only those user is admin of)
pub async fn list_organizations(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<OrganizationsListResponse>, AuthError> {
    let mut organizations = Vec::new();

    for org_id in &user.org_ids {
        // Only show orgs user is admin of
        if state
            .db
            .has_admin_permission(&user.email, org_id)
            .await
            .unwrap_or(false)
        {
            if let Ok(Some((id, name))) = state.db.get_organization(org_id).await {
                let domains = state
                    .db
                    .get_organization_domains(&id)
                    .await
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(domain, auto_write, auto_discover_vaults)| DomainInfo {
                        domain,
                        auto_grant_write: auto_write,
                        auto_discover_vaults,
                    })
                    .collect();

                let user_count = state
                    .db
                    .list_organization_users(&id)
                    .await
                    .map(|u| u.len())
                    .unwrap_or(0);

                organizations.push(OrganizationResponse {
                    id,
                    name,
                    domains,
                    user_count,
                });
            }
        }
    }

    Ok(Json(OrganizationsListResponse { organizations }))
}

/// GET /api/admin/workspaces - List workspace-level commercial and operational metrics.
pub async fn list_workspace_metrics(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<WorkspaceMetricsResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let workspaces = crate::analytics::Analytics::get_workspace_metrics(state.db.get_pool())
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to list workspace metrics");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to load workspace metrics".to_string(),
            }
        })?;
    let total_count = workspaces.len();

    Ok(Json(WorkspaceMetricsResponse {
        workspaces,
        total_count,
    }))
}

/// GET /api/admin/workspaces/{workspace_id}/users - List a workspace's users.
pub async fn list_workspace_user_metrics(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
) -> Result<Json<WorkspaceUsersMetricsResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let workspace_exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM vaults WHERE vault_id = $1)")
            .bind(&workspace_id)
            .fetch_one(state.db.get_pool())
            .await
            .map_err(|e| {
                warn!(error = %e, workspace_id = %workspace_id, "Failed to check workspace");
                AuthError {
                    error: "db_error".to_string(),
                    message: "Failed to load workspace users".to_string(),
                }
            })?;

    if !workspace_exists {
        return Err(AuthError {
            error: "not_found".to_string(),
            message: "Workspace not found".to_string(),
        });
    }

    let users =
        crate::analytics::Analytics::get_workspace_user_metrics(state.db.get_pool(), &workspace_id)
            .await
            .map_err(|e| {
                warn!(error = %e, workspace_id = %workspace_id, "Failed to list workspace users");
                AuthError {
                    error: "db_error".to_string(),
                    message: "Failed to load workspace users".to_string(),
                }
            })?;
    let total_count = users.len();

    Ok(Json(WorkspaceUsersMetricsResponse { users, total_count }))
}

/// GET /api/admin/workspaces/{workspace_id}/navigation - Read the effective
/// left-navigation configuration for a workspace. Missing rows use the full
/// product default so existing workspaces remain backward compatible.
pub async fn get_workspace_navigation_as_super_admin(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
) -> Result<Json<WorkspaceNavigationConfigResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let row: Option<(serde_json::Value, i64)> = sqlx::query_as(
        "SELECT config, updated_at FROM workspace_navigation_configs WHERE vault_id = $1",
    )
    .bind(&workspace_id)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(|error| {
        warn!(error = %error, workspace_id = %workspace_id, "Failed to load workspace navigation config");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to load workspace navigation".to_string(),
        }
    })?;

    let exists: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM vaults WHERE vault_id = $1)")
            .bind(&workspace_id)
            .fetch_one(state.db.get_pool())
            .await
            .unwrap_or(false);
    if !exists {
        return Err(AuthError {
            error: "not_found".to_string(),
            message: "Workspace not found".to_string(),
        });
    }

    let (config, updated_at) = match row {
        Some((value, updated_at)) => (
            serde_json::from_value::<WorkspaceNavigationConfig>(value)
                .unwrap_or_default()
                .normalized(),
            Some(updated_at),
        ),
        None => (WorkspaceNavigationConfig::default(), None),
    };

    Ok(Json(WorkspaceNavigationConfigResponse {
        workspace_id,
        config,
        updated_at,
    }))
}

/// PUT /api/admin/workspaces/{workspace_id}/navigation - Replace the ordered
/// list of enabled left-navigation tabs for a workspace.
pub async fn update_workspace_navigation_as_super_admin(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
    Json(config): Json<WorkspaceNavigationConfig>,
) -> Result<Json<WorkspaceNavigationConfigResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    if config.enabled_tabs.is_empty() {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "At least one workspace tab must remain enabled".to_string(),
        });
    }
    if config
        .enabled_tabs
        .iter()
        .any(|tab| !ida_shared::types::WORKSPACE_NAV_TAB_IDS.contains(&tab.as_str()))
    {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Workspace navigation contains an unknown tab".to_string(),
        });
    }

    let normalized = config.normalized();
    let config_json = serde_json::to_value(&normalized).map_err(|error| AuthError {
        error: "invalid_request".to_string(),
        message: error.to_string(),
    })?;
    let updated_at = chrono::Utc::now().timestamp();
    sqlx::query(
        "INSERT INTO workspace_navigation_configs (vault_id, config, updated_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (vault_id) DO UPDATE SET
            config = EXCLUDED.config,
            updated_at = EXCLUDED.updated_at",
    )
    .bind(&workspace_id)
    .bind(config_json)
    .bind(updated_at)
    .execute(state.db.get_pool())
    .await
    .map_err(|error| {
        warn!(error = %error, workspace_id = %workspace_id, "Failed to update workspace navigation config");
        let is_missing_workspace = error
            .as_database_error()
            .and_then(|db_error| db_error.code())
            .as_deref()
            == Some("23503");
        AuthError {
            error: if is_missing_workspace { "not_found" } else { "db_error" }.to_string(),
            message: if is_missing_workspace {
                "Workspace not found".to_string()
            } else {
                "Failed to update workspace navigation".to_string()
            },
        }
    })?;

    info!(
        admin = %user.email,
        workspace_id = %workspace_id,
        enabled_tabs = ?normalized.enabled_tabs,
        "Updated workspace navigation"
    );

    Ok(Json(WorkspaceNavigationConfigResponse {
        workspace_id,
        config: normalized,
        updated_at: Some(updated_at),
    }))
}

/// POST /api/admin/workspaces/{workspace_id}/archive - Soft-delete a workspace
/// as a super admin. Data remains recoverable for the standard 60-day window.
pub async fn archive_workspace_as_super_admin(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
    Json(request): Json<ArchiveWorkspaceRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    const RETENTION_DAYS: i64 = 60;

    check_super_admin(&user, &state.db).await?;

    let workspace: Option<(String, Option<i64>)> = sqlx::query_as(
        "SELECT name, deleted_at FROM vaults WHERE vault_id = $1",
    )
    .bind(&workspace_id)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(|error| {
        warn!(error = %error, workspace_id = %workspace_id, "Failed to resolve workspace for archival");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to archive workspace".to_string(),
        }
    })?;

    let (workspace_name, deleted_at) = workspace.ok_or_else(|| AuthError {
        error: "not_found".to_string(),
        message: "Workspace not found".to_string(),
    })?;

    if deleted_at.is_some() {
        return Ok(Json(AdminResponse {
            success: true,
            message: format!("Workspace {workspace_name} is already archived"),
        }));
    }

    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(500).collect::<String>())
        .unwrap_or_else(|| "Archived from the super-admin workspace panel".to_string());

    state
        .db
        .soft_delete_vault(&workspace_id, &user.email, RETENTION_DAYS, Some(&reason))
        .await
        .map_err(|error| {
            warn!(error = %error, workspace_id = %workspace_id, "Failed to archive workspace");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to archive workspace".to_string(),
            }
        })?;

    let _ = crate::sync::broadcast_vault_archived(&state, &workspace_id, &user.email).await;

    info!(
        admin_email = %user.email,
        workspace_id = %workspace_id,
        workspace_name = %workspace_name,
        "Super admin archived workspace"
    );
    if let Err(error) = crate::analytics::Analytics::track_event(
        state.db.get_pool(),
        "admin_workspace_archived",
        Some(serde_json::json!({
            "workspace_id": &workspace_id,
            "workspace_name": &workspace_name,
            "retention_days": RETENTION_DAYS,
            "reason": &reason,
        })),
        Some(&user.email),
        std::env::var("APP_VERSION").ok().as_deref(),
    )
    .await
    {
        warn!(error = %error, workspace_id = %workspace_id, "Failed to record workspace archive audit event");
    }

    Ok(Json(AdminResponse {
        success: true,
        message: format!(
            "Workspace {workspace_name} archived and recoverable for {RETENTION_DAYS} days"
        ),
    }))
}

/// POST /api/admin/workspaces/{workspace_id}/restore - Restore a workspace
/// previously archived by an authorized workspace admin or super admin.
pub async fn restore_workspace_as_super_admin(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let workspace: Option<(String, Option<i64>)> = sqlx::query_as(
        "SELECT name, deleted_at FROM vaults WHERE vault_id = $1",
    )
    .bind(&workspace_id)
    .fetch_optional(state.db.get_pool())
    .await
    .map_err(|error| {
        warn!(error = %error, workspace_id = %workspace_id, "Failed to resolve workspace for restore");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to restore workspace".to_string(),
        }
    })?;

    let (workspace_name, deleted_at) = workspace.ok_or_else(|| AuthError {
        error: "not_found".to_string(),
        message: "Workspace not found".to_string(),
    })?;

    if deleted_at.is_none() {
        return Ok(Json(AdminResponse {
            success: true,
            message: format!("Workspace {workspace_name} is already active"),
        }));
    }

    state
        .db
        .restore_vault(&workspace_id, &user.email)
        .await
        .map_err(|error| {
            warn!(error = %error, workspace_id = %workspace_id, "Failed to restore workspace");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to restore workspace".to_string(),
            }
        })?;

    let _ = crate::sync::broadcast_vault_restored(&state, &workspace_id, &user.email).await;

    info!(
        admin_email = %user.email,
        workspace_id = %workspace_id,
        workspace_name = %workspace_name,
        "Super admin restored workspace"
    );
    if let Err(error) = crate::analytics::Analytics::track_event(
        state.db.get_pool(),
        "admin_workspace_restored",
        Some(serde_json::json!({
            "workspace_id": &workspace_id,
            "workspace_name": &workspace_name,
        })),
        Some(&user.email),
        std::env::var("APP_VERSION").ok().as_deref(),
    )
    .await
    {
        warn!(error = %error, workspace_id = %workspace_id, "Failed to record workspace restore audit event");
    }

    Ok(Json(AdminResponse {
        success: true,
        message: format!("Workspace {workspace_name} restored"),
    }))
}

/// POST /api/admin/workspaces/{workspace_id}/open - Audit and resolve a workspace
/// for explicit super-admin access. The admin remains the actor; no membership is added.
pub async fn open_workspace_as_super_admin(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
) -> Result<Json<crate::sync::CloudVaultInfo>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let workspace = state
        .db
        .get_vault_for_super_admin(&workspace_id)
        .await
        .map_err(|e| {
            warn!(error = %e, workspace_id = %workspace_id, "Failed to resolve workspace for super admin");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to open workspace".to_string(),
            }
        })?
        .ok_or_else(|| AuthError {
            error: "not_found".to_string(),
            message: "Workspace not found".to_string(),
        })?;

    info!(
        admin_email = %user.email,
        workspace_id = %workspace.vault_id,
        workspace_owner = %workspace.owner_email,
        "Super admin opened workspace"
    );

    if let Err(error) = crate::analytics::Analytics::track_event(
        state.db.get_pool(),
        "admin_workspace_opened",
        Some(serde_json::json!({
            "workspace_id": &workspace.vault_id,
            "workspace_owner": &workspace.owner_email,
            "org_id": &workspace.org_id,
        })),
        Some(&user.email),
        std::env::var("APP_VERSION").ok().as_deref(),
    )
    .await
    {
        warn!(error = %error, workspace_id = %workspace_id, "Failed to record super-admin workspace audit event");
    }

    Ok(Json(workspace))
}

/// GET /api/admin/workspaces/{workspace_id}/data - Return a workspace-scoped,
/// owner-equivalent snapshot for an authenticated super admin. This endpoint is
/// deliberately read-only and does not add the admin as a workspace member.
pub async fn get_workspace_data_as_super_admin(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(workspace_id): Path<String>,
    axum::extract::Query(query): axum::extract::Query<AdminWorkspaceDataQuery>,
) -> Result<Json<crate::db::UserDataSync>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let data = state
        .db
        .get_workspace_owner_data_since(&workspace_id, query.since)
        .await
        .map_err(|error| {
            warn!(
                error = %error,
                admin_email = %user.email,
                workspace_id = %workspace_id,
                "Failed to load super-admin workspace data"
            );
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to load workspace data".to_string(),
            }
        })?;

    info!(
        admin_email = %user.email,
        workspace_id = %workspace_id,
        since = query.since,
        accounts = data.accounts.len(),
        sessions = data.sessions.len(),
        "Returning read-only super-admin workspace data"
    );

    Ok(Json(data))
}

/// POST /api/admin/domains - Add a domain to an organization
pub async fn add_domain(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<AddDomainRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_admin_permission(&user, &request.org_id, &state.db).await?;

    state
        .db
        .add_organization_domain(
            &request.domain,
            &request.org_id,
            request.auto_grant_write,
            request.auto_discover_vaults,
        )
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to add domain");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to add domain".to_string(),
            }
        })?;

    info!(
        email = %user.email,
        org_id = %request.org_id,
        domain = %request.domain,
        "Added domain to organization"
    );

    Ok(Json(AdminResponse {
        success: true,
        message: format!("Domain {} added to organization", request.domain),
    }))
}

/// DELETE /api/admin/domains - Remove a domain
pub async fn remove_domain(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<RemoveDomainRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    // First find which org this domain belongs to
    let conn = state
        .db
        .get_organization_for_domain(&request.domain)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to look up domain");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to look up domain".to_string(),
            }
        })?;

    if let Some(org_id) = conn {
        check_admin_permission(&user, &org_id, &state.db).await?;

        state
            .db
            .remove_organization_domain(&request.domain)
            .await
            .map_err(|e| {
                warn!(error = %e, "Failed to remove domain");
                AuthError {
                    error: "db_error".to_string(),
                    message: "Failed to remove domain".to_string(),
                }
            })?;

        info!(
            email = %user.email,
            domain = %request.domain,
            "Removed domain from organization"
        );

        Ok(Json(AdminResponse {
            success: true,
            message: format!("Domain {} removed", request.domain),
        }))
    } else {
        Err(AuthError {
            error: "not_found".to_string(),
            message: "Domain not found".to_string(),
        })
    }
}

/// POST /api/admin/users - Add a user to an organization
pub async fn add_user(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<AddUserRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_admin_permission(&user, &request.org_id, &state.db).await?;

    state
        .db
        .add_user_permission(
            &request.email,
            &request.org_id,
            true,
            request.can_write,
            request.can_admin,
        )
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to add user");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to add user".to_string(),
            }
        })?;

    info!(
        admin = %user.email,
        user = %request.email,
        org_id = %request.org_id,
        "Added user to organization"
    );

    broadcast_org_users_sync_event(&state, &request.org_id, &user.email).await;

    Ok(Json(AdminResponse {
        success: true,
        message: format!("User {} added to organization", request.email),
    }))
}

/// DELETE /api/admin/users - Remove a user from an organization
pub async fn remove_user(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<RemoveUserRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_admin_permission(&user, &request.org_id, &state.db).await?;

    // Prevent removing yourself as admin
    if request.email == user.email {
        return Err(AuthError {
            error: "invalid_operation".to_string(),
            message: "Cannot remove yourself from the organization".to_string(),
        });
    }

    state
        .db
        .remove_user_permission(&request.email, &request.org_id)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to remove user");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to remove user".to_string(),
            }
        })?;

    info!(
        admin = %user.email,
        user = %request.email,
        org_id = %request.org_id,
        "Removed user from organization"
    );

    broadcast_org_users_sync_event(&state, &request.org_id, &user.email).await;

    Ok(Json(AdminResponse {
        success: true,
        message: format!("User {} removed from organization", request.email),
    }))
}

/// PUT /api/admin/users/name - Update a user's display name in an organization
pub async fn update_user_name(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<UpdateUserNameRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_admin_permission(&user, &request.org_id, &state.db).await?;

    let target_email = request.email.trim().to_lowercase();
    let display_name = request.name.trim();

    if target_email.is_empty() || display_name.is_empty() {
        return Err(AuthError {
            error: "invalid_request".to_string(),
            message: "Email and name are required".to_string(),
        });
    }

    let has_org_access = state
        .db
        .has_read_permission(&target_email, &request.org_id)
        .await
        .unwrap_or(false);

    if !has_org_access {
        return Err(AuthError {
            error: "not_found".to_string(),
            message: "User is not a member of this organization".to_string(),
        });
    }

    state
        .db
        .update_user_name(&target_email, display_name)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to update user name");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to update user name".to_string(),
            }
        })?;

    info!(
        admin = %user.email,
        user = %target_email,
        org_id = %request.org_id,
        "Updated organization user name"
    );

    broadcast_org_users_sync_event(&state, &request.org_id, &user.email).await;

    Ok(Json(AdminResponse {
        success: true,
        message: format!("Updated name for {}", target_email),
    }))
}

/// GET /api/admin/users?org_id=X - List users in an organization
pub async fn list_users(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    axum::extract::Query(query): axum::extract::Query<ListUsersQuery>,
) -> Result<Json<UsersResponse>, AuthError> {
    check_admin_permission(&user, &query.org_id, &state.db).await?;

    let users = state
        .db
        .list_organization_users(&query.org_id)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to list users");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to list users".to_string(),
            }
        })?;

    Ok(Json(UsersResponse { users }))
}

/// GET /api/admin/sources?org_id=X - List sources in an organization
pub async fn list_sources(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    axum::extract::Query(query): axum::extract::Query<ListSourcesQuery>,
) -> Result<Json<SourcesResponse>, AuthError> {
    check_admin_permission(&user, &query.org_id, &state.db).await?;

    let sources = state.db.list_sources(&query.org_id).await.map_err(|e| {
        warn!(error = %e, "Failed to list sources");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to list sources".to_string(),
        }
    })?;

    info!(
        admin = %user.email,
        org_id = %query.org_id,
        source_count = sources.len(),
        "Listed organization sources"
    );

    Ok(Json(SourcesResponse { sources }))
}

/// DELETE /api/admin/sources - Delete a source and its chunks
pub async fn delete_source(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<DeleteSourceRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_admin_permission(&user, &request.org_id, &state.db).await?;

    let deleted_count = state
        .db
        .delete_source(&request.source_id, &request.org_id)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to delete source");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to delete source".to_string(),
            }
        })?;

    info!(
        admin = %user.email,
        org_id = %request.org_id,
        source_id = %request.source_id,
        deleted_chunks = deleted_count,
        "Deleted source from organization"
    );

    Ok(Json(AdminResponse {
        success: true,
        message: format!("Deleted source with {} chunks", deleted_count),
    }))
}

// ============================================================================
// Beta User Management Types
// ============================================================================

#[derive(Debug, Serialize)]
pub struct BetaUser {
    pub id: String,
    pub email: String,
    pub access_status: String,
    pub access_source: String,
    pub access_expires_at: Option<i64>,
    pub beta_invite_sent_at: Option<i64>,
    pub blocked: bool,
    pub created_at: i64,
    pub last_login_at: Option<i64>,
}

#[derive(Debug, Serialize)]
pub struct BetaUsersResponse {
    pub users: Vec<BetaUser>,
}

#[derive(Debug, Deserialize)]
pub struct GrantBetaRequest {
    pub email: String,
    /// Optional expiration timestamp (Unix epoch seconds). If None, beta access never expires.
    pub expires_at: Option<i64>,
}

#[derive(Debug, Deserialize)]
pub struct RevokeBetaRequest {
    pub email: String,
}

#[derive(Debug, Deserialize)]
pub struct BlockUserRequest {
    pub email: String,
}

#[derive(Debug, Serialize)]
pub struct SuperAdminCheckResponse {
    pub is_super_admin: bool,
}

fn environment_allows_development_admin(environment: Option<&str>, debug_build: bool) -> bool {
    match environment.map(str::trim).map(str::to_ascii_lowercase) {
        Some(value) => matches!(
            value.as_str(),
            "dev" | "development" | "local" | "staging" | "test"
        ),
        None => debug_build,
    }
}

fn is_development_super_admin_for_environment(
    email: &str,
    environment: Option<&str>,
    debug_build: bool,
    configured_emails: Option<&str>,
) -> bool {
    if !environment_allows_development_admin(environment, debug_build) {
        return false;
    }

    configured_emails.is_some_and(|emails| {
        emails
            .split(',')
            .map(str::trim)
            .filter(|configured_email| !configured_email.is_empty())
            .any(|configured_email| email.trim().eq_ignore_ascii_case(configured_email))
    })
}

fn is_development_super_admin(email: &str) -> bool {
    is_development_super_admin_for_environment(
        email,
        std::env::var("ENVIRONMENT").ok().as_deref(),
        cfg!(debug_assertions),
        std::env::var("DEV_SUPER_ADMIN_EMAILS").ok().as_deref(),
    )
}

pub async fn has_super_admin_access(email: &str, db: &crate::db::CloudDB) -> bool {
    is_development_super_admin(email) || db.is_super_admin(email).await.unwrap_or(false)
}

// ============================================================================
// Beta Admin Endpoints (Super Admin Only)
// ============================================================================

/// Helper: Check if user is a super admin
pub async fn check_super_admin(
    user: &AuthenticatedUser,
    db: &crate::db::CloudDB,
) -> Result<(), AuthError> {
    let is_super_admin = has_super_admin_access(&user.email, db).await;
    if !is_super_admin {
        return Err(AuthError {
            error: "forbidden".to_string(),
            message: "Super admin access required".to_string(),
        });
    }
    Ok(())
}

/// GET /api/admin/beta/check - Check if current user is a super admin
pub async fn check_super_admin_status(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<SuperAdminCheckResponse>, AuthError> {
    let is_super_admin = has_super_admin_access(&user.email, &state.db).await;
    Ok(Json(SuperAdminCheckResponse { is_super_admin }))
}

/// GET /api/admin/beta/users - List all beta users
pub async fn list_beta_users(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<BetaUsersResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    let users = state.db.list_all_users(Some(500)).await.map_err(|e| {
        warn!(error = %e, "Failed to list beta users");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to list beta users".to_string(),
        }
    })?;

    let beta_users: Vec<BetaUser> = users
        .into_iter()
        .filter(|u| {
            u.access_source == "beta" || crate::subscription::is_allowlisted_email(&u.email)
        })
        .map(|u| {
            let is_allowlisted = crate::subscription::is_allowlisted_email(&u.email);
            BetaUser {
                id: u.id.to_string(),
                email: u.email,
                access_status: if is_allowlisted {
                    "active".to_string()
                } else {
                    u.access_status
                },
                access_source: "beta".to_string(),
                access_expires_at: if is_allowlisted {
                    None
                } else {
                    u.access_expires_at
                },
                beta_invite_sent_at: u.beta_invite_sent_at,
                blocked: u.blocked,
                created_at: u.created_at,
                last_login_at: u.last_login_at,
            }
        })
        .collect();

    info!(
        admin = %user.email,
        user_count = beta_users.len(),
        "Listed beta users"
    );

    Ok(Json(BetaUsersResponse { users: beta_users }))
}

/// POST /api/admin/beta/grant - Grant beta access to a user
pub async fn grant_beta_access(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<GrantBetaRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    state
        .db
        .grant_beta_access(&request.email, request.expires_at)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to grant beta access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to grant beta access".to_string(),
            }
        })?;

    crate::proxy::invalidate_access_cache(&request.email);

    info!(
        admin = %user.email,
        target_email = %request.email,
        expires_at = ?request.expires_at,
        "Granted beta access"
    );

    Ok(Json(AdminResponse {
        success: true,
        message: format!("Granted beta access to {}", request.email),
    }))
}

/// POST /api/admin/beta/revoke - Revoke beta access from a user
pub async fn revoke_beta_access(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<RevokeBetaRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    state
        .db
        .revoke_beta_access(&request.email)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to revoke beta access");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to revoke beta access".to_string(),
            }
        })?;

    crate::proxy::invalidate_access_cache(&request.email);

    info!(
        admin = %user.email,
        target_email = %request.email,
        "Revoked beta access"
    );

    Ok(Json(AdminResponse {
        success: true,
        message: format!("Revoked beta access from {}", request.email),
    }))
}

/// POST /api/admin/beta/block - Block a user
pub async fn block_user(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<BlockUserRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    state.db.block_user(&request.email).await.map_err(|e| {
        warn!(error = %e, "Failed to block user");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to block user".to_string(),
        }
    })?;

    crate::proxy::invalidate_access_cache(&request.email);

    info!(
        admin = %user.email,
        target_email = %request.email,
        "Blocked user"
    );

    Ok(Json(AdminResponse {
        success: true,
        message: format!("Blocked user {}", request.email),
    }))
}

/// POST /api/admin/beta/unblock - Unblock a user
pub async fn unblock_user(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<BlockUserRequest>,
) -> Result<Json<AdminResponse>, AuthError> {
    check_super_admin(&user, &state.db).await?;

    state.db.unblock_user(&request.email).await.map_err(|e| {
        warn!(error = %e, "Failed to unblock user");
        AuthError {
            error: "db_error".to_string(),
            message: "Failed to unblock user".to_string(),
        }
    })?;

    crate::proxy::invalidate_access_cache(&request.email);

    info!(
        admin = %user.email,
        target_email = %request.email,
        "Unblocked user"
    );

    Ok(Json(AdminResponse {
        success: true,
        message: format!("Unblocked user {}", request.email),
    }))
}

// ============================================================================
// Router
// ============================================================================

pub fn admin_router() -> Router<Arc<AuthState>> {
    Router::new()
        .route("/website-analytics", get(get_website_analytics))
        .route("/access-requests", get(list_access_requests))
        .route(
            "/access-requests/{request_id}",
            delete(dismiss_access_request),
        )
        .route("/orgs", post(create_organization))
        .route("/orgs", get(list_organizations))
        .route("/workspaces", get(list_workspace_metrics))
        .route(
            "/workspaces/{workspace_id}/features",
            get(crate::workspace_features::get_admin_workspace_features)
                .put(crate::workspace_features::update_admin_workspace_features),
        )
        .route(
            "/workspaces/{workspace_id}/users",
            get(list_workspace_user_metrics),
        )
        .route(
            "/workspaces/{workspace_id}/navigation",
            get(get_workspace_navigation_as_super_admin)
                .put(update_workspace_navigation_as_super_admin),
        )
        .route(
            "/workspaces/{workspace_id}/open",
            post(open_workspace_as_super_admin),
        )
        .route(
            "/workspaces/{workspace_id}/archive",
            post(archive_workspace_as_super_admin),
        )
        .route(
            "/workspaces/{workspace_id}/restore",
            post(restore_workspace_as_super_admin),
        )
        .route(
            "/workspaces/{workspace_id}/data",
            get(get_workspace_data_as_super_admin),
        )
        .route("/domains", post(add_domain))
        .route("/domains", delete(remove_domain))
        .route("/users", post(add_user))
        .route("/users", delete(remove_user))
        .route(
            "/users/name",
            put(update_user_name)
                .post(update_user_name)
                .patch(update_user_name),
        )
        .route("/users", get(list_users))
        .route("/sources", get(list_sources))
        .route("/sources", delete(delete_source))
        // Beta admin routes
        .route("/beta/check", get(check_super_admin_status))
        .route("/beta/users", get(list_beta_users))
        .route("/beta/grant", post(grant_beta_access))
        .route("/beta/revoke", post(revoke_beta_access))
        .route("/beta/block", post(block_user))
        .route("/beta/unblock", post(unblock_user))
}

#[cfg(test)]
mod development_admin_tests {
    use super::{environment_allows_development_admin, is_development_super_admin_for_environment};

    #[test]
    fn allows_only_non_production_environments() {
        for environment in ["dev", "development", "local", "staging", "test"] {
            assert!(environment_allows_development_admin(
                Some(environment),
                false
            ));
        }
        assert!(!environment_allows_development_admin(
            Some("production"),
            true
        ));
        assert!(!environment_allows_development_admin(Some("preview"), true));
    }

    #[test]
    fn allows_only_the_explicit_email_outside_production() {
        assert!(is_development_super_admin_for_environment(
            " ALEX.SMITH@EXAMPLE.ORG ",
            Some("staging"),
            false,
            Some("someone@example.com, alex.smith@example.org"),
        ));
        assert!(!is_development_super_admin_for_environment(
            "someone.else@example.org",
            Some("staging"),
            false,
            Some("alex.smith@example.org"),
        ));
        assert!(!is_development_super_admin_for_environment(
            "alex.smith@example.org",
            Some("production"),
            true,
            Some("alex.smith@example.org"),
        ));
        assert!(!is_development_super_admin_for_environment(
            "alex.smith@example.org",
            Some("development"),
            false,
            None,
        ));
    }
}
