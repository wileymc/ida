//! Application-owned workspace configuration and membership. The host must insert
//! WorkspaceAccess from authenticated server state and enforce write Origin checks.
use crate::AuthError;
use axum::{
    extract::State,
    http::{header, StatusCode},
    routing::get,
    Extension, Json, Router,
};
use serde::{Deserialize, Serialize};
use sqlx::{PgPool, Row};

#[derive(Clone)]
pub struct WorkspaceStore {
    pool: PgPool,
}
#[derive(Clone)]
pub struct WorkspaceAccess {
    pub scope: String,
    pub email: String,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    Viewer,
    Editor,
    Admin,
}
impl Role {
    pub fn can_write(&self) -> bool {
        !matches!(self, Self::Viewer)
    }
    pub fn can_admin(&self) -> bool {
        matches!(self, Self::Admin)
    }
    fn as_str(&self) -> &'static str {
        match self {
            Self::Viewer => "viewer",
            Self::Editor => "editor",
            Self::Admin => "admin",
        }
    }
}
#[derive(Serialize)]
pub struct Member {
    pub email: String,
    pub name: String,
    pub role: Role,
}
#[derive(Serialize)]
pub struct Workspace {
    pub id: String,
    pub name: String,
    pub description: String,
    pub members: Vec<Member>,
    pub can_admin: bool,
}
fn error(code: &str, message: &str) -> AuthError {
    AuthError {
        error: code.into(),
        message: message.into(),
    }
}
fn db(e: impl std::fmt::Display) -> AuthError {
    tracing::error!(%e, "Workspace storage failure");
    error(
        "db_error",
        "Unable to save workspace changes. Please try again.",
    )
}
fn member(row: sqlx::postgres::PgRow) -> Result<Member, AuthError> {
    let role: String = row.get("role");
    Ok(Member {
        email: row.get("email"),
        name: row.get("name"),
        role: serde_json::from_value(serde_json::json!(role)).map_err(db)?,
    })
}
impl WorkspaceStore {
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }
    pub async fn initialize(
        &self,
        scope: &str,
        name: &str,
        emails: &[String],
    ) -> anyhow::Result<()> {
        anyhow::ensure!(
            !scope.is_empty() && !emails.is_empty(),
            "Workspace and initial admins required"
        );
        let mut tx = self.pool.begin().await?;
        // Serialize initial migrations and seed only on first creation. Restarting
        // must never restore a removed member or overwrite an edited workspace.
        sqlx::query("SELECT pg_advisory_xact_lock(718493201)")
            .execute(&mut *tx)
            .await?;
        sqlx::raw_sql("CREATE TABLE IF NOT EXISTS foundation_workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT ''); CREATE TABLE IF NOT EXISTS foundation_workspace_members (scope TEXT NOT NULL REFERENCES foundation_workspaces(id), email TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', role TEXT NOT NULL CHECK(role IN ('viewer','editor','admin')), PRIMARY KEY(scope,email));").execute(&mut *tx).await?;
        let created = sqlx::query(
            "INSERT INTO foundation_workspaces(id,name) VALUES($1,$2) ON CONFLICT DO NOTHING",
        )
        .bind(scope)
        .bind(name)
        .execute(&mut *tx)
        .await?
        .rows_affected();
        if created == 1 {
            for email in emails {
                sqlx::query("INSERT INTO foundation_workspace_members(scope,email,role) VALUES($1,$2,'admin') ON CONFLICT DO NOTHING").bind(scope).bind(email.trim().to_lowercase()).execute(&mut *tx).await?;
            }
        }
        tx.commit().await?;
        Ok(())
    }
    pub async fn membership(&self, scope: &str, email: &str) -> Result<Member, AuthError> {
        let row = sqlx::query(
            "SELECT email,name,role FROM foundation_workspace_members WHERE scope=$1 AND email=$2",
        )
        .bind(scope)
        .bind(email)
        .fetch_optional(&self.pool)
        .await
        .map_err(db)?
        .ok_or_else(|| error("forbidden", "You no longer have access to this workspace."))?;
        member(row)
    }
    pub async fn name(&self, scope: &str) -> Result<String, AuthError> {
        sqlx::query_scalar("SELECT name FROM foundation_workspaces WHERE id=$1")
            .bind(scope)
            .fetch_one(&self.pool)
            .await
            .map_err(db)
    }
    pub fn router(&self) -> Router {
        Router::new()
            .route("/api/workspace", get(read).patch(update))
            .route(
                "/api/workspace/members",
                axum::routing::post(add_member)
                    .patch(update_member)
                    .delete(remove_member),
            )
            .with_state(self.clone())
    }
    async fn admin_transaction(
        &self,
        access: &WorkspaceAccess,
    ) -> Result<sqlx::Transaction<'_, sqlx::Postgres>, AuthError> {
        let mut tx = self.pool.begin().await.map_err(db)?;
        // Serialize membership edits per workspace, including last-admin checks.
        sqlx::query("SELECT id FROM foundation_workspaces WHERE id=$1 FOR UPDATE")
            .bind(&access.scope)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(|| error("not_found", "Workspace not found."))?;
        let role: Option<String> = sqlx::query_scalar(
            "SELECT role FROM foundation_workspace_members WHERE scope=$1 AND email=$2",
        )
        .bind(&access.scope)
        .bind(&access.email)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        if role.as_deref() != Some("admin") {
            return Err(error(
                "forbidden",
                "Only workspace admins can manage settings and members.",
            ));
        }
        Ok(tx)
    }
}
async fn read(
    State(store): State<WorkspaceStore>,
    Extension(access): Extension<WorkspaceAccess>,
) -> Result<impl axum::response::IntoResponse, AuthError> {
    let me = store.membership(&access.scope, &access.email).await?;
    let row = sqlx::query("SELECT name,description FROM foundation_workspaces WHERE id=$1")
        .bind(&access.scope)
        .fetch_one(&store.pool)
        .await
        .map_err(db)?;
    let members = sqlx::query(
        "SELECT email,name,role FROM foundation_workspace_members WHERE scope=$1 ORDER BY email",
    )
    .bind(&access.scope)
    .fetch_all(&store.pool)
    .await
    .map_err(db)?
    .into_iter()
    .map(member)
    .collect::<Result<Vec<_>, _>>()?;
    Ok((
        [(header::CACHE_CONTROL, "no-store")],
        Json(Workspace {
            id: access.scope,
            name: row.get("name"),
            description: row.get("description"),
            members,
            can_admin: me.role.can_admin(),
        }),
    ))
}
#[derive(Deserialize)]
struct ProfileUpdate {
    name: String,
    description: String,
}
async fn update(
    State(store): State<WorkspaceStore>,
    Extension(access): Extension<WorkspaceAccess>,
    Json(input): Json<ProfileUpdate>,
) -> Result<StatusCode, AuthError> {
    let name = input.name.trim();
    let description = input.description.trim();
    if name.is_empty() || name.chars().count() > 120 || description.chars().count() > 2000 {
        return Err(error("invalid_request", "Enter a workspace name of 1–120 characters and a description of at most 2,000 characters."));
    }
    let mut tx = store.admin_transaction(&access).await?;
    sqlx::query("UPDATE foundation_workspaces SET name=$2,description=$3 WHERE id=$1")
        .bind(&access.scope)
        .bind(name)
        .bind(description)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
struct MemberUpdate {
    email: String,
    #[serde(default)]
    name: String,
    role: Role,
}
fn normalize_email(email: &str) -> Result<String, AuthError> {
    let email = email.trim().to_lowercase();
    let parts: Vec<_> = email.split('@').collect();
    if email.len() > 254
        || parts.len() != 2
        || parts.iter().any(|p| p.is_empty())
        || email.chars().any(|c| c.is_whitespace() || c.is_control())
    {
        return Err(error("invalid_request", "Enter a valid email address."));
    }
    Ok(email)
}
async fn add_member(
    State(store): State<WorkspaceStore>,
    Extension(access): Extension<WorkspaceAccess>,
    Json(input): Json<MemberUpdate>,
) -> Result<StatusCode, AuthError> {
    let email = normalize_email(&input.email)?;
    if input.name.trim().chars().count() > 120 {
        return Err(error(
            "invalid_request",
            "Member names must be at most 120 characters.",
        ));
    }
    let mut tx = store.admin_transaction(&access).await?;
    let count = sqlx::query("INSERT INTO foundation_workspace_members(scope,email,name,role) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING").bind(&access.scope).bind(email).bind(input.name.trim()).bind(input.role.as_str()).execute(&mut *tx).await.map_err(db)?.rows_affected();
    if count == 0 {
        return Err(error(
            "conflict",
            "This person is already a workspace member.",
        ));
    }
    tx.commit().await.map_err(db)?;
    Ok(StatusCode::CREATED)
}
async fn protect_last_admin(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    scope: &str,
    email: &str,
) -> Result<(), AuthError> {
    let role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM foundation_workspace_members WHERE scope=$1 AND email=$2",
    )
    .bind(scope)
    .bind(email)
    .fetch_optional(&mut **tx)
    .await
    .map_err(db)?;
    if role.is_none() {
        return Err(error("not_found", "Member not found."));
    }
    if role.as_deref() == Some("admin") {
        let count: i64 = sqlx::query_scalar(
            "SELECT COUNT(*) FROM foundation_workspace_members WHERE scope=$1 AND role='admin'",
        )
        .bind(scope)
        .fetch_one(&mut **tx)
        .await
        .map_err(db)?;
        if count <= 1 {
            return Err(error(
                "conflict",
                "Keep at least one workspace admin. Add another admin first.",
            ));
        }
    }
    Ok(())
}
async fn update_member(
    State(store): State<WorkspaceStore>,
    Extension(access): Extension<WorkspaceAccess>,
    Json(input): Json<MemberUpdate>,
) -> Result<StatusCode, AuthError> {
    let email = normalize_email(&input.email)?;
    if input.name.trim().chars().count() > 120 {
        return Err(error(
            "invalid_request",
            "Member names must be at most 120 characters.",
        ));
    }
    let mut tx = store.admin_transaction(&access).await?;
    if !input.role.can_admin() {
        protect_last_admin(&mut tx, &access.scope, &email).await?;
    }
    let count = sqlx::query(
        "UPDATE foundation_workspace_members SET name=$3,role=$4 WHERE scope=$1 AND email=$2",
    )
    .bind(&access.scope)
    .bind(email)
    .bind(input.name.trim())
    .bind(input.role.as_str())
    .execute(&mut *tx)
    .await
    .map_err(db)?
    .rows_affected();
    if count == 0 {
        return Err(error("not_found", "Member not found."));
    }
    tx.commit().await.map_err(db)?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
struct MemberRemoval {
    email: String,
}
async fn remove_member(
    State(store): State<WorkspaceStore>,
    Extension(access): Extension<WorkspaceAccess>,
    Json(input): Json<MemberRemoval>,
) -> Result<StatusCode, AuthError> {
    let email = normalize_email(&input.email)?;
    let mut tx = store.admin_transaction(&access).await?;
    protect_last_admin(&mut tx, &access.scope, &email).await?;
    sqlx::query("DELETE FROM foundation_workspace_members WHERE scope=$1 AND email=$2")
        .bind(&access.scope)
        .bind(email)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(StatusCode::NO_CONTENT)
}
