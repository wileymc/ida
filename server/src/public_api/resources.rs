use super::ApiError;
use crate::{
    auth::{AuthState, AuthenticatedUser},
    db::PushUserDataRequest,
    sync,
};
use axum::{
    extract::{Path, Query, State},
    http::StatusCode,
    routing::get,
    Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;

pub struct Resource {
    pub name: &'static str,
    pub field: &'static str,
    pub delete_field: &'static str,
    pub defaults: Value,
    pub required: &'static [&'static str],
}
pub fn resources() -> Vec<Resource> {
    vec![
        Resource {
            name: "accounts",
            field: "accounts",
            delete_field: "deleted_account_ids",
            defaults: json!({"name":"","slug":null,"domain":null,"industry":null,"stage":null,"disqualified_reason":null,"estimated_deal_size":null,"priority":null,"people_overrides":null,"custom_properties":null,"assignees":[]}),
            required: &["name"],
        },
        Resource {
            name: "tasks",
            field: "account_tasks",
            delete_field: "deleted_task_ids",
            defaults: json!({"account_id":"","title":"","details":null,"due_date":null,"status":"todo","completed":false,"assignees":[]}),
            required: &["title"],
        },
        Resource {
            name: "sessions",
            field: "sessions",
            delete_field: "deleted_session_ids",
            defaults: json!({"account_id":null,"title":null,"slug":null,"ended_at":null,"total_duration":null,"metadata":null,"calendar_event_id":null,"calendar_event_status":null,"calendar_event_summary":null,"calendar_event_start":null,"calendar_event_end":null,"meeting_class":null}),
            required: &[],
        },
        Resource {
            name: "account-notes",
            field: "account_notes",
            delete_field: "deleted_note_ids",
            defaults: json!({"account_id":"","title":null,"content":""}),
            required: &["account_id"],
        },
        Resource {
            name: "session-notes",
            field: "session_notes",
            delete_field: "deleted_session_note_ids",
            defaults: json!({"session_id":null,"title":null,"content":""}),
            required: &["session_id"],
        },
        Resource {
            name: "comments",
            field: "account_comments",
            delete_field: "deleted_comment_ids",
            defaults: json!({"account_id":"","parent_id":null,"content":""}),
            required: &["account_id", "content"],
        },
        Resource {
            name: "transcripts",
            field: "transcriptions",
            delete_field: "deleted_transcription_ids",
            defaults: json!({"session_id":"","speaker":"","content":"","timestamp":0}),
            required: &["session_id", "content"],
        },
        Resource {
            name: "resources",
            field: "pinned_resources",
            delete_field: "deleted_pinned_resource_ids",
            defaults: json!({"session_id":null,"account_id":null,"resource_type":"link","title":"","content":"","url":null,"timestamp":0}),
            required: &["title"],
        },
        Resource {
            name: "talk-tracks",
            field: "talk_tracks",
            delete_field: "",
            defaults: json!({"title":"","content":"","icon":null,"sort_order":0}),
            required: &["title"],
        },
        Resource {
            name: "people",
            field: "people",
            delete_field: "deleted_person_ids",
            defaults: json!({"canonical_email":"","name":null,"title":null,"is_internal":false,"internal_user_email":null}),
            required: &["canonical_email"],
        },
        Resource {
            name: "account-people",
            field: "account_people",
            delete_field: "deleted_account_person_ids",
            defaults: json!({"account_id":"","person_id":"","override_role":null}),
            required: &["account_id", "person_id"],
        },
        Resource {
            name: "session-people",
            field: "session_people",
            delete_field: "deleted_session_person_ids",
            defaults: json!({"session_id":"","person_id":"","response_status":null,"is_self":false,"attendees_omitted":false,"source_event_id":null}),
            required: &["session_id", "person_id"],
        },
        Resource {
            name: "stage-transitions",
            field: "account_stage_transitions",
            delete_field: "",
            defaults: json!({"account_id":"","from_stage":null,"to_stage":null,"transitioned_at":0}),
            required: &[],
        },
    ]
}
pub fn catalog() -> Value {
    Value::Array(resources().iter().map(|r|json!({"name":r.name,"path":format!("/api/v1/workspaces/{{workspace_id}}/{}",r.name),"writable":r.name!="stage-transitions","required_on_create":r.required,"fields":r.defaults.as_object().unwrap().keys().collect::<Vec<_>>()})).collect())
}
fn resource(name: &str) -> Result<Resource, ApiError> {
    resources()
        .into_iter()
        .find(|r| r.name == name)
        .ok_or_else(ApiError::missing)
}

#[derive(Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ListQuery {
    pub limit: Option<usize>,
    pub after: Option<String>,
    pub q: Option<String>,
    pub account_id: Option<String>,
    pub session_id: Option<String>,
    pub person_id: Option<String>,
}

async fn snapshot(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    workspace: &str,
    write: bool,
) -> Result<Value, ApiError> {
    let allowed = if write {
        state
            .db
            .can_write_vault(workspace, &user.email, &user.writable_orgs)
            .await
    } else {
        state
            .db
            .can_read_vault(workspace, &user.email, &user.org_ids)
            .await
    }
    .map_err(ApiError::internal)?;
    if !allowed {
        return Err(ApiError::forbidden());
    }
    let ids = [workspace.to_string()];
    let mut data = state
        .db
        .with_workspace_context(
            &user.email,
            &ids,
            state
                .db
                .get_full_sync_for_vault(workspace, &user.email, false),
        )
        .await
        .map_err(ApiError::internal)?;
    // New contacts need to be addressable before an account/session link exists.
    // Do not include identities known only through another user's private sessions.
    let orphans:Vec<crate::db::CloudPerson>=state.db.with_workspace_context(&user.email,&ids,
        sqlx::query_as("SELECT p.id,p.canonical_email,p.person_identity::text,p.name,p.title,p.is_internal,p.internal_user_email,p.created_at,p.updated_at,p.vault_id FROM vault_people p WHERE p.vault_id=$1 AND p.deleted=false AND NOT EXISTS(SELECT 1 FROM vault_account_people a WHERE a.vault_id=p.vault_id AND a.person_id=p.id AND a.deleted=false) AND NOT EXISTS(SELECT 1 FROM vault_session_people s WHERE s.vault_id=p.vault_id AND s.person_id=p.id AND s.deleted=false)").bind(workspace).fetch_all(state.db.get_pool())
    ).await?;
    data.people.extend(orphans);
    serde_json::to_value(data).map_err(ApiError::internal)
}
fn records<'a>(snapshot: &'a Value, r: &Resource) -> &'a [Value] {
    snapshot[r.field]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[])
}
fn canonical_record_id<'a>(snapshot: &'a Value, r: &Resource, id: &'a str) -> &'a str {
    if r.name == "accounts" {
        if let Some(target) = snapshot["account_merges"]
            .as_array()
            .and_then(|rows| {
                rows.iter()
                    .find(|row| row["source_id"].as_str() == Some(id))
            })
            .and_then(|row| row["target_id"].as_str())
        {
            return target;
        }
    }
    id
}

fn find_record(snapshot: &Value, r: &Resource, id: &str) -> Result<Value, ApiError> {
    records(snapshot, r)
        .iter()
        .find(|v| v["id"].as_str() == Some(id))
        .cloned()
        .ok_or_else(ApiError::missing)
}

fn page(snapshot: &Value, r: &Resource, q: ListQuery) -> Result<Value, ApiError> {
    let limit = q.limit.unwrap_or(100);
    if !(1..=500).contains(&limit) {
        return Err(ApiError::bad("limit must be between 1 and 500"));
    }
    let mut rows = records(snapshot, r)
        .iter()
        .filter(|v| {
            q.after
                .as_ref()
                .is_none_or(|a| v["id"].as_str().unwrap_or("") > a.as_str())
                && [
                    (&q.account_id, "account_id"),
                    (&q.session_id, "session_id"),
                    (&q.person_id, "person_id"),
                ]
                .iter()
                .all(|(value, key)| {
                    value
                        .as_ref()
                        .is_none_or(|filter| v[*key].as_str() == Some(filter))
                })
                && q.q.as_ref().is_none_or(|query| {
                    v.to_string().to_lowercase().contains(&query.to_lowercase())
                })
        })
        .cloned()
        .collect::<Vec<_>>();
    rows.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    let has_more = rows.len() > limit;
    rows.truncate(limit);
    let next_cursor = if has_more {
        rows.last().map(|v| v["id"].clone())
    } else {
        None
    };
    Ok(json!({"data":rows,"has_more":has_more,"next_cursor":next_cursor}))
}
async fn list(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((workspace, name)): Path<(String, String)>,
    Query(q): Query<ListQuery>,
) -> Result<Json<Value>, ApiError> {
    let r = resource(&name)?;
    let data = snapshot(&state, &user, &workspace, false).await?;
    Ok(Json(page(&data, &r, q)?))
}
async fn get_one(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((workspace, name, id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let r = resource(&name)?;
    let data = snapshot(&state, &user, &workspace, false).await?;
    Ok(Json(
        json!({"data":find_record(&data,&r,canonical_record_id(&data,&r,&id))?}),
    ))
}

pub fn lexical_text(text: &str) -> String {
    json!({"root":{"children":text.split('\n').map(|line|json!({"children":[{"detail":0,"format":0,"mode":"normal","style":"","text":line,"type":"text","version":1}],"direction":null,"format":"","indent":0,"type":"paragraph","version":1,"textFormat":0,"textStyle":""})).collect::<Vec<_>>(),"direction":null,"format":"","indent":0,"type":"root","version":1}}).to_string()
}

/// Preserve the existing Lexical tree (including links and formatting) and add
/// new paragraphs. Legacy plain-text/Markdown notes stay in their original
/// representation, with the new text appended after a blank line.
fn append_note_text(content: &str, text: &str) -> Result<String, ApiError> {
    if text.trim().is_empty() {
        return Err(ApiError::bad("text must not be empty"));
    }
    if let Ok(mut document) = serde_json::from_str::<Value>(content) {
        if document["root"]["type"] == "root" {
            if let Some(children) = document["root"]["children"].as_array_mut() {
                let added: Value =
                    serde_json::from_str(&lexical_text(text)).map_err(ApiError::internal)?;
                if !children.is_empty() {
                    children.extend(
                        serde_json::from_str::<Value>(&lexical_text(""))
                            .map_err(ApiError::internal)?["root"]["children"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .cloned(),
                    );
                }
                children.extend(
                    added["root"]["children"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .cloned(),
                );
                return serde_json::to_string(&document).map_err(ApiError::internal);
            }
        }
    }
    Ok(if content.is_empty() {
        text.to_string()
    } else {
        format!("{content}\n\n{text}")
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AppendAccountNoteRequest {
    text: Option<String>,
    content: Option<String>,
    expected_updated_at: i64,
}

fn append_note_content(content: &str, added: &str) -> Result<String, ApiError> {
    let added: Value = serde_json::from_str(added)
        .map_err(|_| ApiError::bad("content must be a serialized Lexical document"))?;
    let added_children = added["root"]["children"]
        .as_array()
        .filter(|children| !children.is_empty() && added["root"]["type"] == "root")
        .ok_or_else(|| ApiError::bad("content must have a Lexical root with nonempty children"))?;
    let mut document: Value = serde_json::from_str(content).unwrap_or(Value::Null);
    if document["root"]["type"] != "root" || !document["root"]["children"].is_array() {
        document = serde_json::from_str(&lexical_text(content)).map_err(ApiError::internal)?;
    }
    let children = document["root"]["children"].as_array_mut().unwrap();
    if !content.is_empty() && !children.is_empty() {
        let separator: Value =
            serde_json::from_str(&lexical_text("")).map_err(ApiError::internal)?;
        children.extend(
            separator["root"]["children"]
                .as_array()
                .unwrap()
                .iter()
                .cloned(),
        );
    }
    children.extend(added_children.iter().cloned());
    serde_json::to_string(&document).map_err(ApiError::internal)
}

impl AppendAccountNoteRequest {
    fn append_to(&self, existing: &str) -> Result<String, ApiError> {
        match (&self.text, &self.content) {
            (Some(text), None) => append_note_text(existing, text),
            (None, Some(content)) => append_note_content(existing, content),
            _ => Err(ApiError::bad("Use exactly one of text or content")),
        }
    }
}

async fn append_account_note(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((workspace, id)): Path<(String, String)>,
    Json(request): Json<AppendAccountNoteRequest>,
) -> Result<Json<Value>, ApiError> {
    // Reject malformed input before reading/locking a note.
    request.append_to("")?;
    // The regular snapshot path enforces workspace write access. The locked
    // query below is also scoped to this workspace and protected by DB RLS.
    snapshot(&state, &user, &workspace, true).await?;
    let ids = [workspace.clone()];
    let saved = state.db.with_workspace_context(&user.email, &ids, async {
        let mut tx = state.db.get_pool().begin().await?;
        let existing: Option<(String, Option<String>, String, Option<Value>, i64, i64)> =
            sqlx::query_as(
                "SELECT account_id,title,content,crdt_state,created_at,updated_at
                 FROM vault_account_notes
                 WHERE id=$1 AND vault_id=$2 AND deleted=false FOR UPDATE",
            )
            .bind(&id)
            .bind(&workspace)
            .fetch_optional(&mut *tx)
            .await?;
        let (account_id, title, content, crdt_state, created_at, previous_updated_at) =
            existing.ok_or_else(ApiError::missing)?;
        if previous_updated_at != request.expected_updated_at {
            return Err(ApiError::conflict(
                "Note changed since it was read; fetch it again before appending",
            ));
        }
        let content = request.append_to(&content)?;
        let updated_at = chrono::Utc::now().timestamp().max(previous_updated_at.saturating_add(1));
        let prior_state = crdt_state.map(|value| value.to_string());
        let crdt_state = ida_sync::note_crdt::bump_fields(
            prior_state.as_deref(), &["content"], "ida-cli", updated_at,
        );
        let updated_at = crdt_state.as_deref()
            .and_then(|value| serde_json::from_str::<ida_sync::note_crdt::NoteCrdtState>(value).ok())
            .and_then(|state| state.fields.values().map(|field| field.clock).max())
            .map_or(updated_at, |clock| updated_at.max(clock));
        sqlx::query(
            "UPDATE vault_account_notes SET content=$3,crdt_state=$4::jsonb,updated_at=$5
             WHERE id=$1 AND vault_id=$2 AND deleted=false",
        )
        .bind(&id).bind(&workspace).bind(&content).bind(&crdt_state).bind(updated_at)
        .execute(&mut *tx).await?;
        let sequence: i64 = sqlx::query_scalar("SELECT nextval('realtime_mutation_seq')")
            .fetch_one(&mut *tx).await?;
        let message = json!({
            "type":"account_note","action":"update","id":id,
            "data":{"account_id":account_id,"title":title,"content":content,
                    "crdt_state":crdt_state,"created_at":created_at,"updated_at":updated_at},
            "server_seq":sequence,"server_ts":updated_at.saturating_mul(1000),
            "device_id":"ida-cli"
        });
        let _: ida_sync::SyncMessage = serde_json::from_value(message.clone()).map_err(ApiError::internal)?;
        let serialized = message.to_string();
        sqlx::query(
            "INSERT INTO realtime_mutations_log(server_seq,scope_type,scope_id,email,message,created_at)
             VALUES($1,'vault',$2,$3,$4,$5)",
        )
        .bind(sequence).bind(&workspace).bind(&user.email).bind(&serialized)
        .bind(updated_at.saturating_mul(1000)).execute(&mut *tx).await?;
        tx.commit().await?;
        let mut response_data = message["data"].clone();
        response_data["id"] = json!(id);
        response_data["vault_id"] = json!(workspace);
        Ok::<_, ApiError>((response_data, serialized))
    }).await?;
    if let Err(error) = state
        .db
        .notify_realtime_broadcast_scope("vault", Some(&user.email), Some(&workspace), &saved.1)
        .await
    {
        tracing::warn!(%error, "Account note append committed; clients will recover through catch-up");
    }
    Ok(Json(json!({"data":saved.0})))
}
fn prepare(
    r: &Resource,
    body: Value,
    existing: Option<Value>,
    workspace: &str,
    email: &str,
    id: &str,
    now: i64,
) -> Result<Value, ApiError> {
    let fields = body
        .as_object()
        .ok_or_else(|| ApiError::bad("Request body must be a JSON object"))?;
    for key in fields.keys() {
        if !r.defaults.as_object().unwrap().contains_key(key)
            && key != "id"
            && !(key == "text"
                && matches!(r.name, "account-notes" | "session-notes" | "talk-tracks"))
        {
            return Err(ApiError::bad(format!("Unknown or read-only field: {key}")));
        }
    }
    if let Some(body_id) = fields.get("id") {
        if body_id.as_str() != Some(id) {
            return Err(ApiError::bad("id must match the resource ID"));
        }
    }
    if fields.contains_key("text") && fields.contains_key("content") {
        return Err(ApiError::bad("Use either text or content"));
    }
    let is_update = existing.is_some();
    let mut data = existing.unwrap_or_else(|| r.defaults.clone());
    // Relationship reassignment is explicit via link resources; never permit moving a
    // child into another record while retaining its old private content/ownership.
    if is_update {
        for key in [
            "account_id",
            "session_id",
            "person_id",
            "parent_id",
            "canonical_email",
        ] {
            if let Some(value) = fields.get(key) {
                if value != &data[key]
                    && matches!(
                        r.name,
                        "account-notes"
                            | "session-notes"
                            | "comments"
                            | "transcripts"
                            | "account-people"
                            | "session-people"
                            | "people"
                    )
                {
                    return Err(ApiError::bad(format!("{key} cannot be changed on this resource; use the identity operation or recreate the relationship")));
                }
            }
        }
    }
    for (key, value) in fields {
        if key != "text" {
            data[key] = value.clone();
        }
    }
    if let Some(text) = fields.get("text") {
        data["content"] = json!(lexical_text(
            text.as_str()
                .ok_or_else(|| ApiError::bad("text must be a string"))?
        ));
    }
    for key in r.required {
        if data[*key].as_str().is_none_or(|v| v.trim().is_empty()) {
            return Err(ApiError::bad(format!(
                "{key} is required and must be a nonempty string"
            )));
        }
    }
    data["id"] = json!(id);
    data["vault_id"] = json!(workspace);
    if !is_update {
        data["created_at"] = json!(now);
        data["owner_email"] = json!(email);
        data["author_email"] = json!(email);
    }
    data["updated_at"] = json!(now.max(data["updated_at"].as_i64().unwrap_or(0) + 1));
    // Let the existing CRDT merger turn content edits into operations. Reusing the
    // old CRDT state would silently discard the new content.
    // Generate fresh field revisions for the supplied edits using the same CRDT
    // helper as the desktop. Stored field clocks can be ahead of updated_at.
    // Keeping revisions for omitted fields also avoids overwriting unrelated edits.
    let prior_state = data["crdt_state"].as_str().map(str::to_string);
    if is_update && fields.get("custom_properties") == Some(&Value::Null) {
        data["custom_properties"] = json!("{}");
    }
    if r.name == "tasks" {
        if fields.contains_key("completed") && !fields.contains_key("status") {
            data["status"] = json!(if data["completed"] == true {
                "done"
            } else {
                "todo"
            });
        }
        if fields.contains_key("status") && !fields.contains_key("completed") {
            data["completed"] = json!(data["status"] == "done" || data["status"] == "canceled");
        }
    }
    if r.name == "tasks" {
        if !matches!(
            data["status"].as_str(),
            Some("backlog" | "todo" | "in_progress" | "done" | "canceled")
        ) {
            return Err(ApiError::bad("Invalid task status"));
        }
        if let Some(date) = data["due_date"].as_str() {
            if date.len() != 10 || chrono::NaiveDate::parse_from_str(date, "%Y-%m-%d").is_err() {
                return Err(ApiError::bad("due_date must be YYYY-MM-DD or null"));
            }
        }
        if fields.contains_key("status")
            && fields.contains_key("completed")
            && data["completed"]
                != json!(matches!(data["status"].as_str(), Some("done" | "canceled")))
        {
            return Err(ApiError::bad("completed must agree with task status"));
        }
    }
    if r.name == "sessions"
        && !data["meeting_class"].is_null()
        && !matches!(
            data["meeting_class"].as_str(),
            Some("internal" | "partner" | "external")
        )
    {
        return Err(ApiError::bad(
            "meeting_class must be internal, partner, external, or null",
        ));
    }
    if r.name == "people" {
        let value = data["canonical_email"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_lowercase();
        if !value.contains('@') || value.chars().any(char::is_whitespace) {
            return Err(ApiError::bad("canonical_email must be an email address"));
        }
        data["canonical_email"] = json!(value);
    }
    if matches!(
        r.name,
        "tasks" | "account-notes" | "session-notes" | "talk-tracks"
    ) {
        let mut changed = fields
            .keys()
            .filter(|key| key.as_str() != "id")
            .map(|key| {
                if key == "text" {
                    "content"
                } else {
                    key.as_str()
                }
            })
            .collect::<Vec<_>>();
        if r.name == "tasks" && (fields.contains_key("completed") || fields.contains_key("status"))
        {
            changed.extend(["completed", "status"]);
        }
        changed.sort_unstable();
        changed.dedup();
        let state = ida_sync::note_crdt::bump_fields(
            prior_state.as_deref(),
            &changed,
            "ida-cli",
            data["updated_at"].as_i64().unwrap_or(now),
        );
        if let Some(state) = state {
            if let Ok(parsed) = serde_json::from_str::<ida_sync::note_crdt::NoteCrdtState>(&state) {
                let clock = parsed.fields.values().map(|f| f.clock).max().unwrap_or(now);
                data["updated_at"] = json!(data["updated_at"].as_i64().unwrap_or(now).max(clock));
            }
            data["crdt_state"] = json!(state);
        }
    }
    Ok(data)
}
fn validate_relationships(snapshot: &Value, r: &Resource, data: &Value) -> Result<(), ApiError> {
    for (key, field) in [
        ("account_id", "accounts"),
        ("session_id", "sessions"),
        ("person_id", "people"),
        ("parent_id", "account_comments"),
    ] {
        if let Some(id) = data[key].as_str().filter(|id| !id.is_empty()) {
            let parent = snapshot[field]
                .as_array()
                .and_then(|rows| rows.iter().find(|v| v["id"].as_str() == Some(id)))
                .ok_or_else(|| {
                    ApiError::bad(format!(
                        "{key} must reference a visible record in this workspace"
                    ))
                })?;
            if key == "parent_id" && parent["account_id"] != data["account_id"] {
                return Err(ApiError::bad(
                    "Parent comment must belong to the same account",
                ));
            }
            if key == "session_id"
                && data["account_id"].as_str().is_some_and(|v| !v.is_empty())
                && parent["account_id"] != data["account_id"]
            {
                return Err(ApiError::bad("Session and account must match"));
            }
        }
    }
    if r.name == "resources"
        && ["session_id", "account_id"]
            .iter()
            .all(|k| data[*k].as_str().is_none_or(str::is_empty))
    {
        return Err(ApiError::bad(
            "Pinned resources require account_id or session_id",
        ));
    }
    Ok(())
}
fn validate_owner(r: &Resource, data: &Value, user: &AuthenticatedUser) -> Result<(), ApiError> {
    let owner = if r.name == "comments" {
        data["author_email"].as_str()
    } else if matches!(r.name, "sessions" | "talk-tracks") {
        data["owner_email"].as_str()
    } else {
        None
    };
    if owner.is_some_and(|email| !email.eq_ignore_ascii_case(&user.email)) {
        return Err(ApiError::forbidden());
    }
    Ok(())
}
async fn persist(
    state: Arc<AuthState>,
    user: AuthenticatedUser,
    r: &Resource,
    workspace: &str,
    id: &str,
    data: Option<Value>,
) -> Result<(), ApiError> {
    if r.name == "talk-tracks" {
        let request=serde_json::from_value(json!({"id":id,"vault_id":workspace,"action":if data.is_some(){"update"}else{"delete"},"data":data,"device_id":"ida-cli"})).map_err(|e|ApiError::bad(e.to_string()))?;
        let _ = sync::push_talk_track(State(state), user, Json(request)).await?;
    } else {
        let mut request = json!({"accounts":[],"account_notes":[],"device_id":"ida-cli"});
        if let Some(data) = data {
            request[r.field] = json!([data]);
        } else {
            request[r.delete_field] = json!([id]);
        }
        let request: PushUserDataRequest =
            serde_json::from_value(request).map_err(|e| ApiError::bad(e.to_string()))?;
        let _ = sync::push_user_data(State(state), user, Json(request)).await?;
    }
    Ok(())
}
async fn create(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((workspace, name)): Path<(String, String)>,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let r = resource(&name)?;
    if r.name == "stage-transitions" {
        return Err(ApiError::bad(
            "Stage history is server-authored and read-only",
        ));
    }
    let before = snapshot(&state, &user, &workspace, true).await?;
    let id = match body.get("id") {
        Some(Value::String(id)) => {
            let parsed = uuid::Uuid::parse_str(id)
                .map_err(|_| ApiError::bad("Caller-supplied create IDs must be UUIDs"))?;
            if r.name == "comments" && super::comment_imports::reserved_id(&parsed) {
                return Err(ApiError::bad(
                    "This comment ID is reserved for Account Intelligence imports",
                ));
            }
            id.clone()
        }
        None => uuid::Uuid::new_v4().to_string(),
        _ => return Err(ApiError::bad("id must be a UUID string")),
    };
    if find_record(&before, &r, &id).is_ok() {
        return Err(ApiError::conflict(
            "Resource ID already exists; use PATCH to update",
        ));
    }
    // Identity/link upserts canonicalize duplicate IDs. Reject existing logical
    // identities before entering the shared sync path so POST cannot update them.
    let data = prepare(
        &r,
        body,
        None,
        &workspace,
        &user.email,
        &id,
        chrono::Utc::now().timestamp(),
    )?;
    validate_relationships(&before, &r, &data)?;
    if records(&before, &r).iter().any(|v| match r.name {
        "people" => v["canonical_email"] == data["canonical_email"],
        "account-people" => {
            v["account_id"] == data["account_id"] && v["person_id"] == data["person_id"]
        }
        "session-people" => {
            v["session_id"] == data["session_id"] && v["person_id"] == data["person_id"]
        }
        "session-notes" => v["session_id"] == data["session_id"],
        "sessions" => data["calendar_event_id"]
            .as_str()
            .is_some_and(|id| !id.is_empty() && v["calendar_event_id"].as_str() == Some(id)),
        "accounts" => data["domain"].as_str().is_some_and(|domain| {
            !domain.trim().is_empty()
                && v["domain"].as_str().is_some_and(|existing| {
                    existing
                        .split([',', ';', '\n'])
                        .filter_map(ida_sync::company_domain_key)
                        .any(|stored| {
                            domain
                                .split([',', ';', '\n'])
                                .filter_map(ida_sync::company_domain_key)
                                .any(|key| key == stored)
                        })
                })
        }),
        _ => false,
    }) {
        return Err(ApiError::conflict(
            "Identity or relationship already exists; update its existing ID",
        ));
    }
    persist(state.clone(), user.clone(), &r, &workspace, &id, Some(data)).await?;
    let after = snapshot(&state, &user, &workspace, false).await?;
    let saved = find_record(&after, &r, canonical_record_id(&after, &r, &id)).map_err(|_| {
        ApiError::conflict(
            "The sync service did not create this ID; reload the collection before retrying",
        )
    })?;
    Ok((StatusCode::CREATED, Json(json!({"data":saved}))))
}
async fn update(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((workspace, name, id)): Path<(String, String, String)>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let r = resource(&name)?;
    if r.name == "stage-transitions" {
        return Err(ApiError::bad("Stage history is read-only"));
    }
    let before = snapshot(&state, &user, &workspace, true).await?;
    let id = canonical_record_id(&before, &r, &id).to_owned();
    let existing = find_record(&before, &r, &id)?;
    validate_owner(&r, &existing, &user)?;
    let data = prepare(
        &r,
        body,
        Some(existing),
        &workspace,
        &user.email,
        &id,
        chrono::Utc::now().timestamp(),
    )?;
    validate_relationships(&before, &r, &data)?;
    persist(state.clone(), user.clone(), &r, &workspace, &id, Some(data)).await?;
    let after = snapshot(&state, &user, &workspace, false).await?;
    Ok(Json(
        json!({"data":find_record(&after,&r,canonical_record_id(&after,&r,&id))?}),
    ))
}
// Public DELETE is an explicit current-state command, unlike replayed sync
// tombstones. Advance its clock atomically so a create/update/delete within one
// second cannot be silently ignored by the sync timestamp comparison.
async fn delete_current(
    state: &Arc<AuthState>,
    user: &AuthenticatedUser,
    r: &Resource,
    workspace: &str,
    id: &str,
) -> Result<(), ApiError> {
    let ids = [workspace.to_string()];
    state.db.with_workspace_context(&user.email,&ids,async {
        let mut tx=state.db.get_pool().begin().await?;
        if matches!(r.name,"people"|"account-people"|"session-people"){crate::people::lock_people(&mut tx,workspace).await?;}
        let table=format!("vault_{}",r.field); // field comes only from the static resource registry.
        let mut changes=Vec::new();
        let mut targets=vec![(table,id.to_string(),r.field.trim_end_matches('s').to_string())];
        if r.name=="people" {
            targets[0].2="person".into();
            for (table,kind) in [("vault_account_people","account_person"),("vault_session_people","session_person")] {
                let links:Vec<String>=sqlx::query_scalar(&format!("SELECT id FROM {table} WHERE vault_id=$1 AND person_id=$2 AND deleted=false")).bind(workspace).bind(id).fetch_all(&mut *tx).await?;
                targets.extend(links.into_iter().map(|id|(table.into(),id,kind.into())));
            }
        }
        if r.name=="account-people"{targets[0].2="account_person".into();}
        if r.name=="session-people"{targets[0].2="session_person".into();}
        for (table,id,kind) in targets {
            let updated:Option<i64>=sqlx::query_scalar(&format!("UPDATE {table} SET deleted=true,updated_at=GREATEST(COALESCE(updated_at,0)+1,$3) WHERE id=$1 AND vault_id=$2 AND deleted=false RETURNING updated_at"))
                .bind(&id).bind(workspace).bind(chrono::Utc::now().timestamp()).fetch_optional(&mut *tx).await?;
            if let Some(updated)=updated {
                let seq:i64=sqlx::query_scalar("SELECT nextval('realtime_mutation_seq')").fetch_one(&mut *tx).await?;
                let message=json!({"type":kind,"action":"delete","id":id,"server_seq":seq,"server_ts":updated*1000,"device_id":"ida-cli"});
                // Validate the event against the real wire protocol before committing.
                let _:ida_sync::SyncMessage=serde_json::from_value(message.clone()).map_err(ApiError::internal)?;
                let serialized=message.to_string();
                sqlx::query("INSERT INTO realtime_mutations_log(server_seq,scope_type,scope_id,email,message,created_at) VALUES($1,'vault',$2,$3,$4,$5)")
                    .bind(seq).bind(workspace).bind(&user.email).bind(&serialized).bind(updated*1000).execute(&mut *tx).await?;
                changes.push(serialized);
            }
        }
        if changes.is_empty(){return Err(ApiError::missing());}
        tx.commit().await?;
        for message in changes {if let Err(error)=state.db.notify_realtime_broadcast_scope("vault",None,Some(workspace),&message).await{tracing::warn!(%error,"Delete committed; realtime clients will recover through catch-up");}}
        Ok(())
    }).await
}
async fn remove(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path((workspace, name, id)): Path<(String, String, String)>,
) -> Result<Json<Value>, ApiError> {
    let r = resource(&name)?;
    if r.name == "stage-transitions" {
        return Err(ApiError::bad("Stage history is read-only"));
    }
    let before = snapshot(&state, &user, &workspace, true).await?;
    let record = find_record(&before, &r, &id)?;
    validate_owner(&r, &record, &user)?;
    delete_current(&state, &user, &r, &workspace, &id).await?;
    let after = snapshot(&state, &user, &workspace, false).await?;
    if find_record(&after, &r, &id).is_ok() {
        return Err(ApiError::conflict(
            "The sync service did not delete this record",
        ));
    }
    Ok(Json(json!({"data":{"id":id,"deleted":true}})))
}

async fn get_workspace(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(id): Path<String>,
) -> Result<Json<Value>, ApiError> {
    let vault = state
        .db
        .list_user_vaults(&user.email, &user.org_ids, &user.writable_orgs)
        .await
        .map_err(ApiError::internal)?
        .into_iter()
        .find(|v| v.vault_id == id)
        .ok_or_else(ApiError::missing)?;
    Ok(Json(json!({"data":vault})))
}
async fn list_workspaces(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
) -> Result<Json<Value>, ApiError> {
    Ok(Json(
        json!({"data":state.db.list_user_vaults(&user.email,&user.org_ids,&user.writable_orgs).await.map_err(ApiError::internal)?}),
    ))
}
async fn create_workspace(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Json(body): Json<Value>,
) -> Result<(StatusCode, Json<Value>), ApiError> {
    let id = uuid::Uuid::new_v4().to_string();
    let request: sync::RegisterVaultRequest =
        serde_json::from_value(body).map_err(|e| ApiError::bad(e.to_string()))?;
    if request.name.trim().is_empty() {
        return Err(ApiError::bad("Workspace name is required"));
    }
    let result = sync::register_vault(State(state), user, Path(id), Json(request)).await?;
    Ok((StatusCode::CREATED, Json(json!({"data":result.0}))))
}
async fn update_workspace(
    State(state): State<Arc<AuthState>>,
    user: AuthenticatedUser,
    Path(id): Path<String>,
    Json(body): Json<Value>,
) -> Result<Json<Value>, ApiError> {
    let existing = get_workspace(State(state.clone()), user.clone(), Path(id.clone()))
        .await?
        .0;
    let mut value = existing["data"].clone();
    for (k, v) in body
        .as_object()
        .ok_or_else(|| ApiError::bad("Expected JSON object"))?
    {
        if ![
            "name",
            "slug",
            "logo_url",
            "fiscal_year_config",
            "account_stages",
            "calendar_domain_rules",
        ]
        .contains(&k.as_str())
        {
            return Err(ApiError::bad(format!("Unknown or read-only field: {k}")));
        }
        value[k] = v.clone();
    }
    let request: sync::RegisterVaultRequest =
        serde_json::from_value(value).map_err(|e| ApiError::bad(e.to_string()))?;
    if request.name.trim().is_empty() {
        return Err(ApiError::bad("Workspace name is required"));
    }
    let result = sync::register_vault(State(state), user, Path(id), Json(request)).await?;
    Ok(Json(json!({"data":result.0})))
}
pub fn router() -> Router<Arc<AuthState>> {
    Router::new()
        .route("/workspaces", get(list_workspaces).post(create_workspace))
        .route(
            "/workspaces/{workspace}",
            get(get_workspace).patch(update_workspace),
        )
        .route("/workspaces/{workspace}/{resource}", get(list).post(create))
        .route(
            "/workspaces/{workspace}/account-notes/{id}/append",
            axum::routing::post(append_account_note),
        )
        .route(
            "/workspaces/{workspace}/{resource}/{id}",
            get(get_one).patch(update).delete(remove),
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn partial_update_preserves_fields_and_increments_clock() {
        let r = resource("accounts").unwrap();
        let saved = prepare(
            &r,
            json!({"name":"A","domain":"a.test"}),
            None,
            "w",
            "a@b.test",
            "1",
            10,
        )
        .unwrap();
        let edited = prepare(
            &r,
            json!({"stage":"won"}),
            Some(saved),
            "w",
            "a@b.test",
            "1",
            10,
        )
        .unwrap();
        assert_eq!(edited["domain"], "a.test");
        assert_eq!(edited["updated_at"], 11);
    }
    #[test]
    fn rejects_forged_author_and_unknown_fields() {
        let r = resource("comments").unwrap();
        assert!(prepare(&r, json!({"author_email":"victim"}), None, "w", "a", "1", 1).is_err());
    }
    #[test]
    fn rejects_cross_workspace_relationships() {
        let r = resource("tasks").unwrap();
        assert!(validate_relationships(
            &json!({"accounts":[]}),
            &r,
            &json!({"account_id":"victim"})
        )
        .is_err());
    }
    #[test]
    fn page_is_stable_and_bounded() {
        let r = resource("accounts").unwrap();
        let data = json!({"accounts":[{"id":"c"},{"id":"a"},{"id":"b"}]});
        let p = page(
            &data,
            &r,
            ListQuery {
                limit: Some(1),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(p["data"][0]["id"], "a");
        assert_eq!(p["next_cursor"], "a");
        assert!(page(
            &data,
            &r,
            ListQuery {
                limit: Some(0),
                ..Default::default()
            }
        )
        .is_err());
    }
    #[test]
    fn text_content_is_valid_lexical() {
        let r = resource("account-notes").unwrap();
        let data = prepare(
            &r,
            json!({"account_id":"a","text":"Hello\nworld"}),
            None,
            "w",
            "e",
            "1",
            1,
        )
        .unwrap();
        let lexical: Value = serde_json::from_str(data["content"].as_str().unwrap()).unwrap();
        assert_eq!(
            lexical["root"]["children"][1]["children"][0]["text"],
            "world"
        );
    }
    #[test]
    fn rich_append_preserves_nodes_and_rejects_invalid_inputs() {
        let original = lexical_text("Existing");
        let added = json!({"root":{"type":"root","version":1,"children":[
            {"type":"heading","tag":"h2","version":1,"children":[
                {"type":"text","text":"New heading","format":1,"version":1}
            ]}
        ]}})
        .to_string();
        let request = AppendAccountNoteRequest {
            text: None,
            content: Some(added.clone()),
            expected_updated_at: 1,
        };
        let result: Value = serde_json::from_str(&request.append_to(&original).unwrap()).unwrap();
        let old: Value = serde_json::from_str(&original).unwrap();
        assert_eq!(result["root"]["children"][0], old["root"]["children"][0]);
        assert_eq!(result["root"]["children"][2]["tag"], "h2");
        let legacy: Value =
            serde_json::from_str(&request.append_to("Legacy text").unwrap()).unwrap();
        assert_eq!(
            legacy["root"]["children"][0]["children"][0]["text"],
            "Legacy text"
        );
        for invalid in [
            "not JSON",
            "{}",
            "{\"root\":{\"type\":\"root\",\"children\":[]}}",
        ] {
            assert!(append_note_content(&original, invalid).is_err());
        }
        assert!(AppendAccountNoteRequest {
            text: Some("x".into()),
            content: Some(added),
            expected_updated_at: 1
        }
        .append_to(&original)
        .is_err());
        assert!(AppendAccountNoteRequest {
            text: None,
            content: None,
            expected_updated_at: 1
        }
        .append_to(&original)
        .is_err());
    }
    #[test]
    fn append_preserves_rich_lexical_content() {
        let content = json!({"root":{"type":"root","version":1,"children":[
            {"type":"paragraph","version":1,"children":[
                {"type":"link","url":"https://example.test","version":1,"children":[
                    {"type":"text","text":"existing link","version":1}
                ]}
            ]}
        ]}})
        .to_string();
        let appended = append_note_text(&content, "New facts\nAnother line").unwrap();
        let original: Value = serde_json::from_str(&content).unwrap();
        let result: Value = serde_json::from_str(&appended).unwrap();
        assert_eq!(
            result["root"]["children"][0],
            original["root"]["children"][0]
        );
        assert_eq!(
            result["root"]["children"][2]["children"][0]["text"],
            "New facts"
        );
        assert_eq!(
            result["root"]["children"][3]["children"][0]["text"],
            "Another line"
        );
        assert_eq!(
            append_note_text("Old markdown", "New").unwrap(),
            "Old markdown\n\nNew"
        );
        assert_eq!(
            append_note_text("Old markdown\n", "New").unwrap(),
            "Old markdown\n\n\nNew"
        );
        assert!(append_note_text(&content, "  ").is_err());
    }
}
