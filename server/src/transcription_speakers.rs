use crate::{
    auth::{AuthState, AuthenticatedUser},
    db::{CloudAccountPerson, CloudPerson},
    people::IdentitySnapshot,
};
use axum::{
    extract::{Path, State},
    http::StatusCode,
    Json,
};
use ida_shared::transcript_speakers::{account_person_link_id, NewSpeakerPerson};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sqlx::{Postgres, Transaction};
use std::sync::Arc;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AssignmentChange {
    speaker_label: String,
    user_email: Option<String>,
    person_id: Option<String>,
    person_email: Option<String>,
    account_id: Option<String>,
    new_person: Option<NewSpeakerPerson>,
}

#[derive(Serialize, sqlx::FromRow)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Assignment {
    speaker_label: String,
    user_email: String,
    user_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    person_id: Option<String>,
    #[sqlx(skip)]
    #[serde(skip_serializing_if = "Option::is_none")]
    people_snapshot: Option<IdentitySnapshot>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Assignments {
    can_edit: bool,
    supports_account_people: bool,
    assignments: Vec<Assignment>,
}

type ApiError = (StatusCode, Json<Value>);

fn error(status: StatusCode, message: &str) -> ApiError {
    (status, Json(json!({ "message": message })))
}

fn database_error(err: impl std::fmt::Display) -> ApiError {
    tracing::warn!(error = %err, "Transcript speaker assignment query failed");
    error(
        StatusCode::INTERNAL_SERVER_ERROR,
        "Could not load or save speaker assignments.",
    )
}

pub(crate) async fn list(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, session_id)): Path<(String, String)>,
) -> Result<Json<Assignments>, ApiError> {
    if !state
        .db
        .can_access_session_for_user(&vault_id, &session_id, &user.email)
        .await
        .map_err(database_error)?
    {
        return Err(error(StatusCode::NOT_FOUND, "Meeting is unavailable."));
    }

    let pool = state.db.get_pool();
    let (owner_email,): (String,) = sqlx::query_as(
        "SELECT owner_email FROM vault_sessions WHERE id = $1 AND vault_id = $2 AND NOT deleted",
    )
    .bind(&session_id)
    .bind(&vault_id)
    .fetch_optional(pool)
    .await
    .map_err(database_error)?
    .ok_or_else(|| error(StatusCode::NOT_FOUND, "Meeting is unavailable."))?;
    let can_edit = owner_email.eq_ignore_ascii_case(&user.email)
        && state
            .db
            .can_write_vault(&vault_id, &user.email, &user.writable_orgs)
            .await
            .map_err(database_error)?;

    let assignments = sqlx::query_as(
        "SELECT speaker_label, user_email, user_name, person_id
         FROM session_speaker_assignments
         WHERE session_id = $1 AND session_owner_email = $2 AND vault_id = $3",
    )
    .bind(&session_id)
    .bind(owner_email)
    .bind(&vault_id)
    .fetch_all(pool)
    .await
    .map_err(database_error)?;

    Ok(Json(Assignments {
        can_edit,
        supports_account_people: true,
        assignments,
    }))
}

pub(crate) async fn update(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((vault_id, session_id)): Path<(String, String)>,
    Json(change): Json<AssignmentChange>,
) -> Result<Json<Option<Assignment>>, ApiError> {
    let speaker_label = change.speaker_label.trim().to_lowercase();
    if speaker_label.is_empty() || speaker_label.chars().count() > 200 {
        return Err(error(
            StatusCode::BAD_REQUEST,
            "Provide a valid speaker label.",
        ));
    }
    let contact_change = change.person_id.is_some() || change.new_person.is_some();
    if contact_change && change.user_email.is_some() {
        return Err(error(StatusCode::BAD_REQUEST, "Choose one speaker."));
    }
    let member = match change.user_email {
        Some(email) => Some(
            state
                .db
                .list_vault_members_with_profile(&vault_id)
                .await
                .map_err(database_error)?
                .into_iter()
                .find(|member| member.can_read && member.email.eq_ignore_ascii_case(email.trim()))
                .ok_or_else(|| error(StatusCode::BAD_REQUEST, "Choose a workspace member."))?,
        ),
        None => None,
    };
    let can_access_account = match change.account_id.as_deref().filter(|_| contact_change) {
        Some(account_id) => state
            .db
            .can_access_account_for_user(&vault_id, account_id, &user.email)
            .await
            .map_err(database_error)?,
        None => false,
    };

    let mut tx = state.db.get_pool().begin().await.map_err(database_error)?;
    let (owner_email, linked_account): (String, Option<String>) = sqlx::query_as(
        "SELECT owner_email, account_id FROM vault_sessions
         WHERE id = $1 AND vault_id = $2 AND LOWER(owner_email) = LOWER($3) AND NOT deleted
         FOR SHARE",
    )
    .bind(&session_id)
    .bind(&vault_id)
    .bind(&user.email)
    .fetch_optional(&mut *tx)
    .await
    .map_err(database_error)?
    .ok_or_else(|| {
        error(
            StatusCode::NOT_FOUND,
            "The meeting must be synced and owned by you to edit speakers.",
        )
    })?;

    let creates_person = change.new_person.is_some();
    let contact = if contact_change {
        let account_id = linked_account
            .as_deref()
            .filter(|id| Some(*id) == change.account_id.as_deref())
            .ok_or_else(|| {
                error(
                    StatusCode::CONFLICT,
                    "The meeting's linked account has changed.",
                )
            })?;
        if !can_access_account {
            return Err(error(
                StatusCode::FORBIDDEN,
                "You don't have access to this account.",
            ));
        }
        crate::people::lock_people(&mut tx, &vault_id)
            .await
            .map_err(database_error)?;
        Some(
            resolve_account_speaker(
                &mut tx,
                &vault_id,
                account_id,
                change.person_id,
                change.person_email,
                change.new_person,
            )
            .await?,
        )
    } else {
        None
    };
    let speaker =
        contact.or_else(|| member.map(|member| (member.email.to_lowercase(), member.name, None)));

    let assignment = if let Some((email, name, person_id)) = speaker {
        let mut assignment: Assignment = sqlx::query_as(
            "INSERT INTO session_speaker_assignments
                 (session_id, session_owner_email, vault_id, speaker_label, user_email, user_name, person_id)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (session_id, session_owner_email, vault_id, speaker_label)
             DO UPDATE SET user_email = EXCLUDED.user_email, user_name = EXCLUDED.user_name, person_id = EXCLUDED.person_id
             RETURNING speaker_label, user_email, user_name, person_id",
        )
        .bind(&session_id)
        .bind(&owner_email)
        .bind(&vault_id)
        .bind(&speaker_label)
        .bind(email)
        .bind(name)
        .bind(&person_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(database_error)?;
        if let (true, Some(person_id), Some(account_id)) = (
            creates_person,
            person_id.as_deref(),
            linked_account.as_deref(),
        ) {
            assignment.people_snapshot =
                Some(account_person_snapshot(&mut tx, &vault_id, account_id, person_id).await?);
        }
        Some(assignment)
    } else {
        sqlx::query(
            "DELETE FROM session_speaker_assignments
             WHERE session_id = $1 AND session_owner_email = $2 AND vault_id = $3 AND speaker_label = $4",
        )
        .bind(&session_id)
        .bind(&owner_email)
        .bind(&vault_id)
        .bind(&speaker_label)
        .execute(&mut *tx)
        .await
        .map_err(database_error)?;
        None
    };

    tx.commit().await.map_err(database_error)?;
    if let Some(snapshot) = assignment
        .as_ref()
        .and_then(|assignment| assignment.people_snapshot.as_ref())
    {
        crate::people::publish_snapshot(&state.db, &vault_id, &user.email, snapshot).await;
    }
    Ok(Json(assignment))
}

async fn account_person_snapshot(
    tx: &mut Transaction<'_, Postgres>,
    vault_id: &str,
    account_id: &str,
    person_id: &str,
) -> Result<IdentitySnapshot, ApiError> {
    let person: CloudPerson = sqlx::query_as(
        "SELECT id, vault_id, canonical_email, name, title, is_internal, internal_user_email,
                created_at, updated_at, person_identity::text AS person_identity
         FROM vault_people WHERE vault_id = $1 AND id = $2 AND NOT deleted",
    )
    .bind(vault_id)
    .bind(person_id)
    .fetch_one(&mut **tx)
    .await
    .map_err(database_error)?;
    let link: CloudAccountPerson = sqlx::query_as(
        "SELECT id, vault_id, account_id, person_id, override_role, created_at, updated_at
         FROM vault_account_people WHERE vault_id = $1 AND account_id = $2 AND person_id = $3 AND NOT deleted",
    )
    .bind(vault_id).bind(account_id).bind(person_id).fetch_one(&mut **tx).await.map_err(database_error)?;
    Ok(IdentitySnapshot {
        people: vec![person],
        account_people: vec![link],
        session_people: vec![],
        deleted_person_ids: vec![],
        deleted_account_person_ids: vec![],
        deleted_session_person_ids: vec![],
    })
}

async fn resolve_account_speaker(
    tx: &mut Transaction<'_, Postgres>,
    vault_id: &str,
    account_id: &str,
    person_id: Option<String>,
    person_email: Option<String>,
    new_person: Option<NewSpeakerPerson>,
) -> Result<(String, String, Option<String>), ApiError> {
    let person_id = if let Some(mut draft) = new_person {
        let key = draft
            .normalize()
            .map_err(|message| error(StatusCode::BAD_REQUEST, message))?;
        let now = chrono::Utc::now().timestamp();
        let existing: Option<String> = sqlx::query_scalar(
            "SELECT id FROM vault_people WHERE vault_id = $1 AND NOT deleted
             AND (lower(canonical_email) = $2 OR id = $3
                  OR person_identity->'emails' @> jsonb_build_array(jsonb_build_object('email', $2::text))
                  OR person_identity->'merged_ids' @> jsonb_build_array($3::text))
             ORDER BY (lower(canonical_email) = $2) DESC, id LIMIT 1",
        )
        .bind(vault_id).bind(&key).bind(&draft.id)
        .fetch_optional(&mut **tx).await.map_err(database_error)?;
        let person_id = existing.unwrap_or(draft.id);
        sqlx::query(
            "INSERT INTO vault_people (id, vault_id, canonical_email, name, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $5)
             ON CONFLICT (id, vault_id) DO NOTHING",
        )
        .bind(&person_id)
        .bind(vault_id)
        .bind(key)
        .bind(draft.name)
        .bind(now)
        .execute(&mut **tx)
        .await
        .map_err(database_error)?;
        sqlx::query(
            "INSERT INTO vault_account_people (id, vault_id, account_id, person_id, created_at, updated_at)
             SELECT COALESCE((SELECT id FROM vault_account_people
                WHERE vault_id = $2 AND account_id = $3 AND person_id = $4
                ORDER BY deleted, updated_at DESC LIMIT 1), $1), $2, $3, id, $5, $5
             FROM vault_people WHERE vault_id = $2 AND id = $4 AND NOT deleted
             ON CONFLICT (id, vault_id) DO UPDATE SET deleted = false, updated_at = EXCLUDED.updated_at
             WHERE vault_account_people.deleted",
        )
        .bind(account_person_link_id(vault_id, account_id, &person_id)).bind(vault_id).bind(account_id).bind(&person_id).bind(now)
        .execute(&mut **tx).await.map_err(database_error)?;
        person_id
    } else {
        person_id.ok_or_else(|| error(StatusCode::BAD_REQUEST, "Choose an account person."))?
    };
    let (id, email, name): (String, String, String) = sqlx::query_as(
        "SELECT p.id, p.canonical_email, COALESCE(NULLIF(btrim(p.name), ''), split_part(p.canonical_email, '@', 1))
         FROM vault_account_people a JOIN vault_people p ON p.id = a.person_id AND p.vault_id = a.vault_id
         WHERE a.vault_id = $1 AND a.account_id = $2 AND NOT a.deleted AND NOT p.deleted
           AND (p.id = $3 OR p.person_identity->'merged_ids' @> jsonb_build_array($3::text)
                OR ($4::text IS NOT NULL AND (lower(p.canonical_email) = $4
                    OR p.person_identity->'emails' @> jsonb_build_array(jsonb_build_object('email', $4::text)))))
         ORDER BY (p.id = $3) DESC LIMIT 1",
    )
    .bind(vault_id).bind(account_id).bind(person_id)
    .bind(person_email.as_deref().filter(|email| email.contains('@')).map(|email| email.trim().to_lowercase()))
    .fetch_optional(&mut **tx).await.map_err(database_error)?
    .ok_or_else(|| error(StatusCode::BAD_REQUEST, "Choose a person from the meeting's linked account."))?;
    let email = if email.starts_with("contact:") {
        String::new()
    } else {
        email
    };
    Ok((email, name, Some(id)))
}
