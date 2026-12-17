//! Explicit, workspace-authorized contact identity changes. Mailbox and login identities are untouched.
use crate::{
    auth::{AuthState, AuthenticatedUser},
    db::{CloudAccountPerson, CloudDB, CloudPerson, CloudSessionPerson},
};
use axum::{
    extract::{Query, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Transaction};
use std::{collections::HashMap, sync::Arc};
use utoipa_axum::{router::OpenApiRouter, routes};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct PersonIdentity {
    #[serde(default)]
    pub emails: Vec<PersonEmail>,
    #[serde(default)]
    pub merged_ids: Vec<String>,
    #[serde(default)]
    pub avatar_seed: String,
}
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct PersonEmail {
    pub email: String,
    #[serde(default)]
    pub retired: bool,
}
impl PersonIdentity {
    fn for_person(person: &CloudPerson) -> Self {
        let mut identity: Self = person
            .person_identity
            .as_deref()
            .and_then(|value| serde_json::from_str(value).ok())
            .unwrap_or_default();
        if identity.avatar_seed.is_empty() {
            identity.avatar_seed = person.canonical_email.clone();
        }
        if !person.canonical_email.starts_with("contact:")
            && !identity
                .emails
                .iter()
                .any(|item| item.email == person.canonical_email)
        {
            identity.emails.push(PersonEmail {
                email: person.canonical_email.clone(),
                retired: false,
            });
        }
        identity
    }
}

pub async fn lock_people(
    tx: &mut Transaction<'_, Postgres>,
    vault_id: &str,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!("people:{vault_id}"))
        .execute(&mut **tx)
        .await?;
    Ok(())
}

#[derive(Debug)]
pub struct IdentityError(StatusCode, String);
impl IntoResponse for IdentityError {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"message": self.1}))).into_response()
    }
}
impl From<sqlx::Error> for IdentityError {
    fn from(error: sqlx::Error) -> Self {
        tracing::warn!(error = %error, "People identity database operation failed");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "Could not update People. No partial merge was saved.".into(),
        )
    }
}
fn invalid(message: &str) -> IdentityError {
    IdentityError(StatusCode::BAD_REQUEST, message.into())
}
fn conflict(message: &str) -> IdentityError {
    IdentityError(StatusCode::CONFLICT, message.into())
}

#[derive(Clone, Debug, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct IdentityQuery {
    pub vault_id: String,
    pub person_id: String,
    pub source_person_id: Option<String>,
}
#[derive(Clone, Debug, Serialize, Deserialize, utoipa::ToSchema)]
pub struct IdentityChange {
    pub vault_id: String,
    pub person_id: String,
    pub action: String,
    pub email: Option<String>,
    pub previous_email: Option<String>,
    pub name: Option<String>,
    pub title: Option<String>,
    pub source_person_id: Option<String>,
    pub expected_revision: String,
    #[serde(default)]
    pub resolutions: HashMap<String, String>,
}
#[derive(Clone, Debug, Serialize, utoipa::ToSchema)]
pub struct IdentityConflict {
    pub key: String,
    pub label: String,
    pub target: String,
    pub source: String,
}
#[derive(Clone, Debug, Serialize, utoipa::ToSchema)]
pub struct IdentityDetail {
    pub person: CloudPerson,
    pub source: Option<CloudPerson>,
    pub revision: String,
    pub conflicts: Vec<IdentityConflict>,
    pub account_people: Vec<CloudAccountPerson>,
    pub session_people: Vec<CloudSessionPerson>,
}
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct IdentitySnapshot {
    pub people: Vec<CloudPerson>,
    pub account_people: Vec<CloudAccountPerson>,
    pub session_people: Vec<CloudSessionPerson>,
    pub deleted_person_ids: Vec<String>,
    pub deleted_account_person_ids: Vec<String>,
    pub deleted_session_person_ids: Vec<String>,
}

pub fn people_router() -> Router<Arc<AuthState>> {
    Router::new().nest("/api/people", product_router())
}
pub fn product_router() -> Router<Arc<AuthState>> {
    public_api_router().into()
}

pub fn public_api_router() -> OpenApiRouter<Arc<AuthState>> {
    OpenApiRouter::new().routes(routes!(get_identity, change_identity))
}
async fn authorize(
    state: &AuthState,
    user: &AuthenticatedUser,
    vault_id: &str,
) -> Result<(), IdentityError> {
    if !state
        .db
        .can_write_vault(vault_id, &user.email, &user.writable_orgs)
        .await
        .unwrap_or(false)
    {
        return Err(IdentityError(
            StatusCode::FORBIDDEN,
            "Write access to this workspace is required to manage People.".into(),
        ));
    }
    Ok(())
}
#[utoipa::path(
    get,
    path = "/identity",
    operation_id = "product_get_people_identity",
    summary = "Get identity",
    params(IdentityQuery),
    responses((status = 200, description = "Success", body = IdentityDetail))
)]
async fn get_identity(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Query(query): Query<IdentityQuery>,
) -> Result<Json<IdentityDetail>, IdentityError> {
    authorize(&state, &user, &query.vault_id).await?;
    let detail = state.db.inspect_person_identity(&query).await?;
    Ok(Json(detail))
}
#[utoipa::path(
    post,
    path = "/identity",
    operation_id = "product_post_people_identity",
    summary = "Change identity",
    request_body = IdentityChange,
    responses((status = 200, description = "Success", body = IdentitySnapshot))
)]
async fn change_identity(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(change): Json<IdentityChange>,
) -> Result<Json<IdentitySnapshot>, IdentityError> {
    authorize(&state, &user, &change.vault_id).await?;
    let snapshot = state
        .db
        .change_person_identity(&change, &user.email)
        .await?;
    // The row timestamps also support ordinary HTTP sync if realtime is unavailable.
    publish_snapshot(&state.db, &change.vault_id, &user.email, &snapshot).await;
    Ok(Json(snapshot))
}

const PERSON_SELECT: &str = "SELECT id, vault_id, canonical_email, name, title, is_internal, internal_user_email, created_at, updated_at, person_identity::text AS person_identity FROM vault_people WHERE vault_id = $1 AND id = $2 AND deleted = false";
async fn read_person(
    tx: &mut Transaction<'_, Postgres>,
    vault: &str,
    id: &str,
) -> Result<CloudPerson, IdentityError> {
    sqlx::query_as(PERSON_SELECT)
        .bind(vault)
        .bind(id)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| {
            IdentityError(
                StatusCode::NOT_FOUND,
                "This person no longer exists in this workspace. Refresh People.".into(),
            )
        })
}
async fn read_detail(
    tx: &mut Transaction<'_, Postgres>,
    query: &IdentityQuery,
) -> Result<IdentityDetail, IdentityError> {
    let person = read_person(tx, &query.vault_id, &query.person_id).await?;
    let source = match query.source_person_id.as_deref() {
        Some(id) if id == query.person_id => {
            return Err(invalid("Choose a different person to merge."))
        }
        Some(id) => Some(read_person(tx, &query.vault_id, id).await?),
        None => None,
    };
    let ids = vec![
        person.id.clone(),
        source.as_ref().map(|p| p.id.clone()).unwrap_or_default(),
    ];
    let accounts: Vec<CloudAccountPerson> = sqlx::query_as("SELECT id, vault_id, account_id, person_id, override_role, created_at, updated_at FROM vault_account_people WHERE vault_id = $1 AND person_id = ANY($2) AND deleted = false ORDER BY id FOR UPDATE")
        .bind(&query.vault_id).bind(&ids).fetch_all(&mut **tx).await?;
    let sessions: Vec<CloudSessionPerson> = sqlx::query_as("SELECT id, vault_id, session_id, person_id, response_status, is_self, attendees_omitted, source_event_id, created_at, updated_at FROM vault_session_people WHERE vault_id = $1 AND person_id = ANY($2) AND deleted = false ORDER BY id FOR UPDATE")
        .bind(&query.vault_id).bind(&ids).fetch_all(&mut **tx).await?;
    let revision = format!(
        "{:x}",
        Sha256::digest(serde_json::to_vec(&json!([person, source, accounts, sessions])).unwrap())
    );
    let mut conflicts = vec![];
    let mut add_conflict = |key: String, label: String, a: &Option<String>, b: &Option<String>| {
        if let (Some(a), Some(b)) = (
            a.as_deref().filter(|s| !s.trim().is_empty()),
            b.as_deref().filter(|s| !s.trim().is_empty()),
        ) {
            if a != b {
                conflicts.push(IdentityConflict {
                    key,
                    label,
                    target: a.into(),
                    source: b.into(),
                });
            }
        }
    };
    if let Some(other) = &source {
        let account_ids: Vec<&str> = accounts
            .iter()
            .map(|link| link.account_id.as_str())
            .collect();
        let account_names: HashMap<String, String> = sqlx::query_as::<_, (String, String)>(
            "SELECT id, name FROM vault_accounts WHERE vault_id = $1 AND id = ANY($2)",
        )
        .bind(&query.vault_id)
        .bind(&account_ids)
        .fetch_all(&mut **tx)
        .await?
        .into_iter()
        .collect();
        add_conflict("name".into(), "Name".into(), &person.name, &other.name);
        add_conflict("title".into(), "Title".into(), &person.title, &other.title);
        for link in accounts.iter().filter(|a| a.person_id == other.id) {
            if let Some(target) = accounts
                .iter()
                .find(|a| a.person_id == person.id && a.account_id == link.account_id)
            {
                add_conflict(
                    format!("role:{}", link.account_id),
                    format!(
                        "Role at {}",
                        account_names
                            .get(&link.account_id)
                            .map(String::as_str)
                            .unwrap_or("shared account")
                    ),
                    &target.override_role,
                    &link.override_role,
                );
            }
        }
    }
    Ok(IdentityDetail {
        person,
        source,
        revision,
        conflicts,
        account_people: accounts,
        session_people: sessions,
    })
}

fn normalize_address(value: Option<&str>) -> Result<String, IdentityError> {
    let email = value.unwrap_or("").trim().to_lowercase();
    let parts: Vec<_> = email.split('@').collect();
    if email.len() > 254
        || parts.len() != 2
        || parts.iter().any(|p| p.is_empty())
        || !parts[1].contains('.')
        || email
            .chars()
            .any(|c| c.is_whitespace() || c.is_control() || "<>\"(),;:".contains(c))
    {
        return Err(invalid("Enter a valid email address."));
    }
    Ok(email)
}
fn chosen_value(
    key: &str,
    target: &Option<String>,
    source: &Option<String>,
    choices: &HashMap<String, String>,
) -> Option<String> {
    if choices.get(key).map(String::as_str) == Some("source") {
        source.clone()
    } else {
        target
            .clone()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| source.clone())
    }
}

impl CloudDB {
    pub async fn inspect_person_identity(
        &self,
        query: &IdentityQuery,
    ) -> Result<IdentityDetail, IdentityError> {
        let mut tx = self.get_pool().begin().await?;
        lock_people(&mut tx, &query.vault_id).await?;
        let detail = read_detail(&mut tx, query).await?;
        tx.commit().await?;
        Ok(detail)
    }
    pub async fn person_identity_record(
        &self,
        vault_id: &str,
        id: &str,
    ) -> anyhow::Result<Option<CloudPerson>> {
        Ok(sqlx::query_as(PERSON_SELECT)
            .bind(vault_id)
            .bind(id)
            .fetch_optional(self.get_pool())
            .await?)
    }
    pub async fn change_person_identity(
        &self,
        change: &IdentityChange,
        actor: &str,
    ) -> Result<IdentitySnapshot, IdentityError> {
        let mut tx = self.get_pool().begin().await?;
        lock_people(&mut tx, &change.vault_id).await?;
        let query = IdentityQuery {
            vault_id: change.vault_id.clone(),
            person_id: change.person_id.clone(),
            source_person_id: change.source_person_id.clone(),
        };
        let detail = read_detail(&mut tx, &query).await?;
        if detail.revision != change.expected_revision {
            return Err(conflict(
                "People changed since this preview. Refresh and review the changes again.",
            ));
        }
        let mut person = detail.person.clone();
        let mut identity = PersonIdentity::for_person(&person);
        let mut snapshot = IdentitySnapshot {
            people: vec![],
            account_people: vec![],
            session_people: vec![],
            deleted_person_ids: vec![],
            deleted_account_person_ids: vec![],
            deleted_session_person_ids: vec![],
        };
        let latest = detail
            .account_people
            .iter()
            .map(|r| r.updated_at)
            .chain(detail.session_people.iter().map(|r| r.updated_at))
            .chain(detail.source.iter().map(|r| r.updated_at))
            .chain([person.updated_at])
            .max()
            .unwrap_or(0);
        let now = chrono::Utc::now().timestamp().max(latest + 1);
        match change.action.as_str() {
            "update_profile" => {
                if change.source_person_id.is_some() {
                    return Err(invalid("Only a merge can include another person."));
                }
                if change.name.is_none() && change.title.is_none() {
                    return Err(invalid("Provide a name or job title to update."));
                }
                for (value, field) in [
                    (&change.name, &mut person.name),
                    (&change.title, &mut person.title),
                ] {
                    if let Some(value) = value {
                        let value = value.trim();
                        if value.chars().count() > 500 || value.chars().any(char::is_control) {
                            return Err(invalid("Name and job title must be at most 500 characters with no control characters."));
                        }
                        *field = if value.is_empty() {
                            None
                        } else {
                            Some(value.into())
                        };
                    }
                }
            }
            "add_email" | "edit_email" | "set_primary" | "retire_email" => {
                if change.source_person_id.is_some() {
                    return Err(invalid("Only a merge can include another person."));
                }
                let email = normalize_address(change.email.as_deref())?;
                let previous = if change.action == "edit_email" {
                    let previous = normalize_address(change.previous_email.as_deref())?;
                    if !identity.emails.iter().any(|item| item.email == previous) {
                        return Err(invalid(
                            "The original address is no longer linked. Refresh details.",
                        ));
                    }
                    if previous == email {
                        return Err(invalid("Enter a different email address."));
                    }
                    if identity.emails.iter().any(|item| item.email == email) {
                        return Err(invalid(
                            "This address is already linked. Use Make primary or Restore instead.",
                        ));
                    }
                    Some(previous)
                } else {
                    None
                };
                if matches!(change.action.as_str(), "add_email" | "edit_email") {
                    let owner: Option<String> = sqlx::query_scalar("SELECT id FROM vault_people WHERE vault_id = $1 AND deleted = false AND id <> $3 AND (lower(canonical_email) = $2 OR person_identity->'emails' @> jsonb_build_array(jsonb_build_object('email', $2::text))) LIMIT 1")
                        .bind(&change.vault_id).bind(&email).bind(&person.id).fetch_optional(&mut *tx).await?;
                    if owner.is_some() {
                        return Err(conflict("This address already belongs to another person. Use Merge people to combine the records."));
                    }
                    if let Some(item) = identity.emails.iter_mut().find(|item| item.email == email)
                    {
                        item.retired = false;
                    } else {
                        if identity.emails.len() >= 30 {
                            return Err(invalid("A person can have at most 30 linked addresses."));
                        }
                        identity.emails.push(PersonEmail {
                            email: email.clone(),
                            retired: false,
                        });
                    }
                    if let Some(previous) = previous {
                        // Preserve historical matching and the avatar while changing the active address.
                        for item in &mut identity.emails {
                            if item.email == previous {
                                item.retired = true;
                            }
                        }
                        if person.canonical_email == previous {
                            person.canonical_email = email;
                        }
                    } else if person.canonical_email.starts_with("contact:") {
                        person.canonical_email = email;
                    }
                } else {
                    let item = identity
                        .emails
                        .iter_mut()
                        .find(|item| item.email == email)
                        .ok_or_else(|| invalid("Link this address to the person first."))?;
                    if change.action == "set_primary" {
                        if item.retired {
                            return Err(invalid("Restore this address before making it primary."));
                        }
                        person.canonical_email = email;
                    } else {
                        if person.canonical_email == email {
                            return Err(invalid(
                                "Choose another primary address before retiring this one.",
                            ));
                        }
                        item.retired = true;
                    }
                }
            }
            "merge" => {
                let source = detail
                    .source
                    .as_ref()
                    .ok_or_else(|| invalid("Choose a person to merge."))?;
                // Workspace login identities must never be joined through contact management.
                if person.internal_user_email.is_some()
                    && source.internal_user_email.is_some()
                    && person.internal_user_email != source.internal_user_email
                {
                    return Err(invalid(
                        "People linked to different Ida users cannot be merged.",
                    ));
                }
                for item in &detail.conflicts {
                    if !matches!(
                        change.resolutions.get(&item.key).map(String::as_str),
                        Some("target" | "source")
                    ) {
                        return Err(invalid(
                            "Choose which value to keep for every conflicting field.",
                        ));
                    }
                }
                sqlx::query("INSERT INTO vault_person_merge_audit (id, vault_id, target_id, source_id, actor_email, snapshot, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)")
                    .bind(uuid::Uuid::new_v4().to_string()).bind(&change.vault_id).bind(&person.id).bind(&source.id).bind(actor).bind(json!({"before": detail, "choices": change.resolutions})).bind(now).execute(&mut *tx).await?;
                person.name = chosen_value("name", &person.name, &source.name, &change.resolutions);
                person.title =
                    chosen_value("title", &person.title, &source.title, &change.resolutions);
                person.is_internal |= source.is_internal;
                person.internal_user_email = person
                    .internal_user_email
                    .or_else(|| source.internal_user_email.clone());
                let other = PersonIdentity::for_person(source);
                if person.canonical_email.starts_with("contact:")
                    && !source.canonical_email.starts_with("contact:")
                {
                    person.canonical_email = source.canonical_email.clone();
                }
                for item in other.emails {
                    if !identity.emails.iter().any(|e| e.email == item.email) {
                        identity.emails.push(item);
                    }
                }
                identity.merged_ids.extend(other.merged_ids);
                identity.merged_ids.push(source.id.clone());
                identity.merged_ids.sort();
                identity.merged_ids.dedup();
                for link in detail
                    .account_people
                    .iter()
                    .filter(|link| link.person_id == source.id)
                {
                    if let Some(target) = detail.account_people.iter().find(|other| {
                        other.person_id == person.id && other.account_id == link.account_id
                    }) {
                        let role = chosen_value(
                            &format!("role:{}", link.account_id),
                            &target.override_role,
                            &link.override_role,
                            &change.resolutions,
                        );
                        sqlx::query("UPDATE vault_account_people SET override_role = $3, updated_at = $4 WHERE vault_id = $1 AND id = $2")
                            .bind(&change.vault_id).bind(&target.id).bind(role).bind(now).execute(&mut *tx).await?;
                        sqlx::query("UPDATE vault_account_people SET deleted = true, updated_at = $3 WHERE vault_id = $1 AND id = $2")
                            .bind(&change.vault_id).bind(&link.id).bind(now).execute(&mut *tx).await?;
                        snapshot.deleted_account_person_ids.push(link.id.clone());
                    } else {
                        sqlx::query("UPDATE vault_account_people SET person_id = $3, updated_at = $4 WHERE vault_id = $1 AND id = $2")
                            .bind(&change.vault_id).bind(&link.id).bind(&person.id).bind(now).execute(&mut *tx).await?;
                    }
                }
                for link in detail
                    .session_people
                    .iter()
                    .filter(|link| link.person_id == source.id)
                {
                    if let Some(target) = detail.session_people.iter().find(|other| {
                        other.person_id == person.id && other.session_id == link.session_id
                    }) {
                        sqlx::query("UPDATE vault_session_people SET response_status = COALESCE(response_status, $3), is_self = is_self OR $4, attendees_omitted = attendees_omitted OR $5, source_event_id = COALESCE(source_event_id, $6), updated_at = $7 WHERE vault_id = $1 AND id = $2")
                            .bind(&change.vault_id).bind(&target.id).bind(&link.response_status).bind(link.is_self).bind(link.attendees_omitted).bind(&link.source_event_id).bind(now).execute(&mut *tx).await?;
                        sqlx::query("UPDATE vault_session_people SET deleted = true, updated_at = $3 WHERE vault_id = $1 AND id = $2")
                            .bind(&change.vault_id).bind(&link.id).bind(now).execute(&mut *tx).await?;
                        snapshot.deleted_session_person_ids.push(link.id.clone());
                    } else {
                        sqlx::query("UPDATE vault_session_people SET person_id = $3, updated_at = $4 WHERE vault_id = $1 AND id = $2")
                            .bind(&change.vault_id).bind(&link.id).bind(&person.id).bind(now).execute(&mut *tx).await?;
                    }
                }
                sqlx::query("UPDATE vault_people SET deleted = true, updated_at = $3 WHERE vault_id = $1 AND id = $2")
                    .bind(&change.vault_id).bind(&source.id).bind(now).execute(&mut *tx).await?;
                snapshot.deleted_person_ids.push(source.id.clone());
            }
            _ => return Err(invalid("Unknown People action.")),
        }
        sqlx::query("UPDATE vault_people SET canonical_email = $3, name = $4, title = $5, is_internal = $6, internal_user_email = $7, person_identity = $8, updated_at = $9 WHERE vault_id = $1 AND id = $2")
            .bind(&change.vault_id).bind(&person.id).bind(&person.canonical_email).bind(&person.name).bind(&person.title).bind(person.is_internal).bind(&person.internal_user_email).bind(json!(identity)).bind(now).execute(&mut *tx).await?;
        let after = read_detail(
            &mut tx,
            &IdentityQuery {
                source_person_id: None,
                ..query
            },
        )
        .await?;
        snapshot.people.push(after.person);
        snapshot.account_people = after.account_people;
        snapshot.session_people = after.session_people;
        tx.commit().await?;
        Ok(snapshot)
    }
}

pub(crate) async fn publish_snapshot(
    db: &CloudDB,
    vault: &str,
    actor: &str,
    snapshot: &IdentitySnapshot,
) {
    let mut messages = vec![];
    for p in &snapshot.people {
        messages.push(json!({"type":"person", "action":"update", "id":p.id, "data":p}));
    }
    for p in &snapshot.account_people {
        messages.push(json!({"type":"account_person", "action":"update", "id":p.id, "data":p}));
    }
    for p in &snapshot.session_people {
        messages.push(json!({"type":"session_person", "action":"update", "id":p.id, "data":p}));
    }
    for (kind, ids) in [
        ("account_person", &snapshot.deleted_account_person_ids),
        ("session_person", &snapshot.deleted_session_person_ids),
        ("person", &snapshot.deleted_person_ids),
    ] {
        for id in ids {
            messages.push(json!({"type":kind,"action":"delete","id":id}));
        }
    }
    for mut message in messages {
        let Ok(seq) = db.next_realtime_sequence().await else {
            break;
        };
        message["server_seq"] = json!(seq);
        message["server_ts"] = json!(chrono::Utc::now().timestamp_millis());
        let encoded = message.to_string();
        if db
            .log_realtime_mutation("vault", Some(vault), actor, seq, &encoded)
            .await
            .is_err()
        {
            break;
        }
        let _ = db
            .notify_realtime_broadcast_scope_from_instance(
                "people-identity",
                "vault",
                None,
                Some(vault),
                &encoded,
            )
            .await;
    }
}
