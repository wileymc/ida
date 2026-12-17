use axum::{
    extract::{Path, Query, State},
    routing::{get, post},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use std::sync::Arc;
use tracing::{info, warn};
use utoipa_axum::{router::OpenApiRouter, routes};

use crate::admin::has_super_admin_access;
use crate::auth::{AuthError, AuthState, AuthenticatedUser};

// ============================================================================
// Request/Response Types
// ============================================================================

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct BugReportRequest {
    pub title: String,
    pub description: String,
    #[serde(default)]
    pub severity: String,
    #[serde(default)]
    pub app_version: Option<String>,
    #[serde(default)]
    pub context: Option<String>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct BugReportResponse {
    pub bug: crate::db::BugReport,
}

fn default_bug_limit() -> i64 {
    100
}

#[derive(Debug, Deserialize)]
pub struct ListBugReportsQuery {
    pub status: Option<String>,
    #[serde(default = "default_bug_limit")]
    pub limit: i64,
}

#[derive(Debug, Serialize)]
pub struct BugReportsResponse {
    pub bugs: Vec<crate::db::BugReport>,
}

#[derive(Debug, Deserialize)]
pub struct UpdateBugStatusRequest {
    pub status: String,
}

#[derive(Debug, Serialize)]
pub struct BugStatusUpdateResponse {
    pub success: bool,
    pub message: String,
}

// ============================================================================
// Helpers
// ============================================================================

async fn ensure_super_admin(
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

fn normalize_status(value: &str) -> String {
    match value.to_lowercase().as_str() {
        "open" | "in_progress" | "resolved" => value.to_lowercase(),
        _ => "open".to_string(),
    }
}

fn normalize_severity(value: &str) -> String {
    match value.to_lowercase().as_str() {
        "low" | "high" | "critical" => value.to_lowercase(),
        _ => "medium".to_string(),
    }
}

// ============================================================================
// Routes
// ============================================================================

/// POST /api/bugs/report - Submit a bug report (any authenticated user)
#[utoipa::path(
    post,
    path = "/report",
    operation_id = "product_post_bugs_report",
    summary = "Submit bug report",
    request_body = BugReportRequest,
    responses((status = 200, description = "Success", body = BugReportResponse))
)]
pub async fn submit_bug_report(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(request): Json<BugReportRequest>,
) -> Result<Json<BugReportResponse>, AuthError> {
    let title = request.title.trim();
    let description = request.description.trim();

    if title.is_empty() || description.is_empty() {
        return Err(AuthError {
            error: "parse_error".to_string(),
            message: "Title and description are required".to_string(),
        });
    }

    let severity = normalize_severity(&request.severity);

    let bug = state
        .db
        .create_bug_report(
            &user.email,
            title,
            description,
            Some(&severity),
            request.app_version.as_deref(),
            request.context.as_deref(),
        )
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to create bug report");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to save bug report".to_string(),
            }
        })?;

    info!(
        reporter = %user.email,
        bug_id = bug.id,
        severity = %bug.severity,
        "Bug report created"
    );

    Ok(Json(BugReportResponse { bug }))
}

/// GET /api/admin/bugs - List bug reports (super admin only)
pub async fn list_bug_reports(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<ListBugReportsQuery>,
) -> Result<Json<BugReportsResponse>, AuthError> {
    ensure_super_admin(&user, &state.db).await?;

    let bugs = state
        .db
        .list_bug_reports(query.status.as_deref(), query.limit)
        .await
        .map_err(|e| {
            warn!(error = %e, "Failed to list bug reports");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to load bug reports".to_string(),
            }
        })?;

    Ok(Json(BugReportsResponse { bugs }))
}

/// POST /api/admin/bugs/:id/status - Update bug status (super admin)
pub async fn update_bug_status(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(bug_id): Path<i64>,
    Json(request): Json<UpdateBugStatusRequest>,
) -> Result<Json<BugStatusUpdateResponse>, AuthError> {
    ensure_super_admin(&user, &state.db).await?;

    let status = normalize_status(&request.status);

    state
        .db
        .update_bug_status(bug_id, &status)
        .await
        .map_err(|e| {
            warn!(error = %e, bug_id = bug_id, "Failed to update bug status");
            AuthError {
                error: "db_error".to_string(),
                message: "Failed to update bug status".to_string(),
            }
        })?;

    Ok(Json(BugStatusUpdateResponse {
        success: true,
        message: format!("Bug #{} marked as {}", bug_id, status),
    }))
}

// ============================================================================
// Routers
// ============================================================================

pub fn bug_router() -> Router<Arc<AuthState>> {
    public_api_router().into()
}

pub fn public_api_router() -> OpenApiRouter<Arc<AuthState>> {
    OpenApiRouter::new().routes(routes!(submit_bug_report))
}

pub fn bug_admin_router() -> Router<Arc<AuthState>> {
    Router::new()
        .route("/", get(list_bug_reports))
        .route("/{id}/status", post(update_bug_status))
}
