use super::SessionDB;
use crate::{oauth, require_active_workspace_vault_ids, sync, AppState};
use anyhow::Result;
use ida_shared::transcript_speakers::{account_person_link_id, NewSpeakerPerson};
use rusqlite::{params, Connection, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tauri::{AppHandle, Manager, State};

const SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS local_transcript_speakers (
        session_id TEXT NOT NULL,
        vault_id TEXT NOT NULL,
        viewer_email TEXT NOT NULL,
        speaker_label TEXT NOT NULL,
        user_email TEXT,
        user_name TEXT,
        person_id TEXT,
        account_id TEXT,
        new_person TEXT,
        pending_id TEXT,
        PRIMARY KEY (session_id, vault_id, viewer_email, speaker_label),
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE ON UPDATE CASCADE
    );
    CREATE TRIGGER IF NOT EXISTS delete_local_transcript_speakers
        AFTER DELETE ON sessions
        BEGIN DELETE FROM local_transcript_speakers WHERE session_id = OLD.id; END;";

pub(super) fn initialize(conn: &Connection) -> Result<()> {
    conn.execute_batch(SCHEMA)?;
    let mut statement = conn.prepare("PRAGMA table_info(local_transcript_speakers)")?;
    let columns = statement
        .query_map([], |row| row.get::<_, String>(1))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for column in ["person_id", "account_id", "new_person"] {
        if !columns.iter().any(|name| name == column) {
            conn.execute(
                &format!("ALTER TABLE local_transcript_speakers ADD COLUMN {column} TEXT"),
                [],
            )?;
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Assignment {
    speaker_label: String,
    user_email: String,
    user_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    person_id: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Assignments {
    can_edit: bool,
    #[serde(default)]
    supports_account_people: bool,
    assignments: Vec<Assignment>,
}

struct Scope {
    session_id: String,
    vault_id: String,
    viewer_email: String,
    can_edit: bool,
    account_id: Option<String>,
}

struct PendingAssignment {
    speaker_label: String,
    user_email: Option<String>,
    pending_id: String,
    person_id: Option<String>,
    account_id: Option<String>,
    new_person: Option<String>,
}

impl SessionDB {
    fn local_speaker_assignments(&self, scope: &Scope) -> Result<Vec<Assignment>> {
        let conn = self.conn.lock().unwrap();
        let mut statement = conn.prepare(
            "SELECT speaker_label, user_email, user_name, person_id FROM local_transcript_speakers
             WHERE session_id = ?1 AND vault_id = ?2 AND viewer_email = ?3 AND user_email IS NOT NULL",
        )?;
        let assignments = statement
            .query_map(
                params![scope.session_id, scope.vault_id, scope.viewer_email],
                |row| {
                    Ok(Assignment {
                        speaker_label: row.get(0)?,
                        user_email: row.get(1)?,
                        user_name: row.get(2)?,
                        person_id: row.get(3)?,
                    })
                },
            )?
            .collect::<rusqlite::Result<_>>()?;
        Ok(assignments)
    }

    fn save_speaker_assignment(
        &self,
        scope: &Scope,
        label: &str,
        mut assignment: Option<Assignment>,
        person_id: Option<String>,
        mut new_person: Option<NewSpeakerPerson>,
    ) -> Result<Option<Assignment>> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        if person_id.is_some() || new_person.is_some() {
            let account_id = scope
                .account_id
                .as_deref()
                .ok_or_else(|| anyhow::anyhow!("Link an account to add an account person."))?;
            assignment = Some(resolve_account_speaker(
                &tx,
                scope,
                account_id,
                label,
                person_id,
                new_person.as_mut(),
            )?);
        }
        tx.execute(
            "INSERT INTO local_transcript_speakers
                (session_id, vault_id, viewer_email, speaker_label, user_email, user_name, pending_id, person_id, account_id, new_person)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
             ON CONFLICT (session_id, vault_id, viewer_email, speaker_label)
             DO UPDATE SET user_email = excluded.user_email, user_name = excluded.user_name,
                           pending_id = excluded.pending_id, person_id = excluded.person_id,
                           account_id = excluded.account_id, new_person = excluded.new_person",
            params![
                scope.session_id,
                scope.vault_id,
                scope.viewer_email,
                label,
                assignment.as_ref().map(|item| &item.user_email),
                assignment.as_ref().map(|item| &item.user_name),
                uuid::Uuid::new_v4().to_string(),
                assignment.as_ref().and_then(|item| item.person_id.as_deref()),
                scope.account_id,
                new_person.as_ref().map(serde_json::to_string).transpose()?,
            ],
        )?;
        tx.commit()?;
        Ok(assignment)
    }

    fn pending_speaker_assignments(&self, scope: &Scope) -> Result<Vec<PendingAssignment>> {
        let conn = self.conn.lock().unwrap();
        let mut statement = conn.prepare(
            "SELECT speaker_label, user_email, pending_id, person_id, account_id, new_person FROM local_transcript_speakers
             WHERE session_id = ?1 AND vault_id = ?2 AND viewer_email = ?3 AND pending_id IS NOT NULL",
        )?;
        let pending = statement
            .query_map(
                params![scope.session_id, scope.vault_id, scope.viewer_email],
                |row| {
                    Ok(PendingAssignment {
                        speaker_label: row.get(0)?,
                        user_email: row.get(1)?,
                        pending_id: row.get(2)?,
                        person_id: row.get(3)?,
                        account_id: row.get(4)?,
                        new_person: row.get(5)?,
                    })
                },
            )?
            .collect::<rusqlite::Result<_>>()?;
        Ok(pending)
    }

    fn merge_speaker_assignments(
        &self,
        scope: &Scope,
        cloud: BTreeMap<String, Assignment>,
        acknowledged: &[PendingAssignment],
    ) -> Result<()> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction()?;
        tx.execute(
            "DELETE FROM local_transcript_speakers
             WHERE session_id = ?1 AND vault_id = ?2 AND viewer_email = ?3 AND pending_id IS NULL",
            params![scope.session_id, scope.vault_id, scope.viewer_email],
        )?;
        for item in acknowledged {
            // An edit made while the request was in flight stays pending.
            tx.execute(
                "DELETE FROM local_transcript_speakers
                 WHERE session_id = ?1 AND vault_id = ?2 AND viewer_email = ?3
                   AND speaker_label = ?4 AND pending_id = ?5",
                params![
                    scope.session_id,
                    scope.vault_id,
                    scope.viewer_email,
                    item.speaker_label,
                    item.pending_id
                ],
            )?;
        }
        for (label, item) in cloud {
            tx.execute(
                "INSERT INTO local_transcript_speakers
                    (session_id, vault_id, viewer_email, speaker_label, user_email, user_name, person_id)
                 SELECT id, vault_id, ?3, ?4, ?5, ?6, ?7 FROM sessions WHERE id = ?1 AND vault_id = ?2
                 ON CONFLICT (session_id, vault_id, viewer_email, speaker_label) DO NOTHING",
                params![
                    scope.session_id,
                    scope.vault_id,
                    scope.viewer_email,
                    label,
                    item.user_email,
                    item.user_name,
                    item.person_id,
                ],
            )?;
        }
        tx.commit()?;
        Ok(())
    }
}

fn resolve_account_speaker(
    tx: &Transaction<'_>,
    scope: &Scope,
    account_id: &str,
    label: &str,
    person_id: Option<String>,
    new_person: Option<&mut NewSpeakerPerson>,
) -> Result<Assignment> {
    let account_matches: bool = tx.query_row(
        "SELECT EXISTS(
            SELECT 1 FROM sessions s JOIN accounts a ON a.id = s.account_id AND a.vault_id = s.vault_id
            WHERE s.id = ?1 AND s.vault_id = ?2 AND a.id = ?3
        )",
        params![scope.session_id, scope.vault_id, account_id], |row| row.get(0),
    )?;
    anyhow::ensure!(account_matches, "The meeting's linked account has changed.");

    let person_id = if let Some(draft) = new_person {
        let key = draft.normalize().map_err(anyhow::Error::msg)?;
        let existing: Option<String> = tx.query_row(
            "SELECT id FROM people WHERE vault_id = ?1 AND deleted = 0
             AND (lower(canonical_email) = ?2 OR id = ?3
                  OR EXISTS (SELECT 1 FROM json_each(COALESCE(person_identity, '{}'), '$.emails') WHERE json_extract(value, '$.email') = ?2))
             ORDER BY (lower(canonical_email) = ?2) DESC, id LIMIT 1",
            params![scope.vault_id, key, draft.id], |row| row.get(0),
        ).optional()?;
        let person_id = existing.unwrap_or_else(|| draft.id.clone());
        let now = chrono::Utc::now().timestamp();
        tx.execute(
            "INSERT INTO people (id, vault_id, canonical_email, name, created_at, updated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?5) ON CONFLICT (id) DO NOTHING",
            params![person_id, scope.vault_id, key, draft.name, now],
        )?;
        tx.execute(
            "INSERT INTO account_people (id, vault_id, account_id, person_id, created_at, updated_at)
             SELECT COALESCE((SELECT id FROM account_people
                WHERE vault_id = ?2 AND account_id = ?3 AND person_id = ?4
                ORDER BY deleted, updated_at DESC LIMIT 1), ?1), ?2, ?3, id, ?5, ?5
             FROM people WHERE id = ?4 AND vault_id = ?2 AND deleted = 0
             ON CONFLICT (id) DO UPDATE SET deleted = 0, updated_at = excluded.updated_at
             WHERE account_people.deleted = 1",
            params![account_person_link_id(&scope.vault_id, account_id, &person_id), scope.vault_id, account_id, person_id, now],
        )?;
        person_id
    } else {
        person_id.ok_or_else(|| anyhow::anyhow!("Choose an account person."))?
    };
    let (id, email, name): (String, String, Option<String>) = tx.query_row(
        "SELECT p.id, p.canonical_email, p.name
         FROM account_people a JOIN people p ON p.id = a.person_id AND p.vault_id = a.vault_id
         WHERE a.vault_id = ?1 AND a.account_id = ?2 AND a.deleted = 0 AND p.deleted = 0
           AND (p.id = ?3 OR EXISTS (SELECT 1 FROM json_each(COALESCE(p.person_identity, '{}'), '$.merged_ids') WHERE value = ?3))
         ORDER BY (p.id = ?3) DESC LIMIT 1",
        params![scope.vault_id, account_id, person_id],
        |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
    ).optional()?.ok_or_else(|| anyhow::anyhow!("Choose a person from the meeting's linked account."))?;
    Ok(Assignment {
        speaker_label: label.to_owned(),
        user_name: name
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| email.split('@').next().unwrap_or(&email).to_owned()),
        user_email: if email.starts_with("contact:") {
            String::new()
        } else {
            email
        },
        person_id: Some(id),
    })
}

fn get_scope(
    handle: &AppHandle,
    state: &AppState,
    vault_id: String,
    session_id: String,
    viewer_email: String,
) -> Result<(SessionDB, Scope), String> {
    if !require_active_workspace_vault_ids(state)?.contains(&vault_id) {
        return Err("Meeting is not in the active workspace.".into());
    }
    let viewer_email = viewer_email.trim().to_lowercase();
    let auth = handle.state::<oauth::AuthState>();
    let authenticated = auth.user_info.lock().map_err(|error| error.to_string())?;
    if !authenticated
        .as_ref()
        .is_some_and(|user| user.email.eq_ignore_ascii_case(&viewer_email))
    {
        return Err("The active profile has changed.".into());
    }
    drop(authenticated);

    let db = state
        .session_db
        .lock()
        .map_err(|error| error.to_string())?
        .clone()
        .ok_or("Session DB not initialized")?;
    let session = db
        .get_session(&session_id)
        .map_err(|error| error.to_string())?;
    if session.vault_id.as_deref() != Some(&vault_id) {
        return Err("Meeting is not in the active workspace.".into());
    }
    let is_owner = session
        .owner_email
        .as_deref()
        .map(str::trim)
        .filter(|email| !email.is_empty())
        .map_or(session.calendar_event_id.is_none(), |email| {
            email.eq_ignore_ascii_case(&viewer_email)
        });
    let can_edit = is_owner && crate::active_admin_workspace_id(handle).is_none();
    Ok((
        db,
        Scope {
            session_id,
            vault_id,
            viewer_email,
            can_edit,
            account_id: session.account_id,
        },
    ))
}

#[tauri::command]
pub(crate) fn get_transcript_speakers(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
    session_id: String,
    viewer_email: String,
) -> Result<Assignments, String> {
    let (db, scope) = get_scope(&app_handle, &state, vault_id, session_id, viewer_email)?;
    let assignments = db
        .local_speaker_assignments(&scope)
        .map_err(|error| error.to_string())?;
    Ok(Assignments {
        can_edit: scope.can_edit,
        supports_account_people: true,
        assignments,
    })
}

#[tauri::command]
pub(crate) fn set_transcript_speaker(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
    session_id: String,
    viewer_email: String,
    speaker_label: String,
    user_email: Option<String>,
    user_name: Option<String>,
    account_id: Option<String>,
    person_id: Option<String>,
    new_person: Option<NewSpeakerPerson>,
) -> Result<Option<Assignment>, String> {
    let (db, scope) = get_scope(&app_handle, &state, vault_id, session_id, viewer_email)?;
    if !scope.can_edit {
        return Err("Only the meeting owner can edit speakers.".into());
    }
    let label = speaker_label.trim().to_lowercase();
    if label.is_empty() || label.chars().count() > 200 {
        return Err("Provide a valid speaker label.".into());
    }
    let is_contact = person_id.is_some() || new_person.is_some();
    if is_contact && (account_id.is_none() || account_id != scope.account_id) {
        return Err("The meeting's linked account has changed.".into());
    }
    let assignment = user_email.map(|email| Assignment {
        speaker_label: label.clone(),
        user_name: user_name
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| email.clone()),
        user_email: email.trim().to_lowercase(),
        person_id: None,
    });
    let creates_person = new_person.is_some();
    let assignment = db
        .save_speaker_assignment(&scope, &label, assignment, person_id, new_person)
        .map_err(|error| error.to_string())?;
    if creates_person {
        crate::sync_events::emit_sync_data_changed(
            &app_handle,
            "add_speaker_person",
            &[crate::sync_events::SyncDomain::People],
        );
        sync::trigger_sync_soon(app_handle);
    }
    Ok(assignment)
}

#[tauri::command]
pub(crate) async fn refresh_transcript_speakers(
    app_handle: AppHandle,
    state: State<'_, AppState>,
    vault_id: String,
    session_id: String,
    viewer_email: String,
) -> Result<bool, String> {
    // Serialize cloud writes so an older request cannot overwrite a newer edit.
    static SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = SYNC_LOCK.lock().await;
    let (db, scope) = get_scope(&app_handle, &state, vault_id, session_id, viewer_email)?;
    let token = sync::CloudSyncClient::get_valid_access_token(&app_handle)
        .await
        .map_err(|error| error.to_string())?;
    let mut url = reqwest::Url::parse(&sync::SyncConfig::default().server_url)
        .map_err(|error| error.to_string())?;
    url.path_segments_mut()
        .map_err(|_| "Invalid server URL")?
        .pop_if_empty()
        .extend([
            "api",
            "sync",
            "vault",
            &scope.vault_id,
            "sessions",
            &scope.session_id,
            "speakers",
        ]);
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(5))
        .build()
        .map_err(|error| error.to_string())?;
    let mut contact_url = url.clone();
    contact_url
        .path_segments_mut()
        .map_err(|_| "Invalid server URL")?
        .push("people");
    let remote = client
        .get(url.clone())
        .bearer_auth(&token)
        .send()
        .await
        .and_then(reqwest::Response::error_for_status)
        .map_err(|error| error.to_string())?
        .json::<Assignments>()
        .await
        .map_err(|error| error.to_string())?;
    let mut cloud: BTreeMap<_, _> = remote
        .assignments
        .into_iter()
        .map(|item| (item.speaker_label.clone(), item))
        .collect();
    let mut acknowledged = Vec::new();
    if remote.can_edit && scope.can_edit {
        for item in db
            .pending_speaker_assignments(&scope)
            .map_err(|error| error.to_string())?
        {
            // Older servers only understand workspace users and interpret a null email as clear.
            if item.person_id.is_some() && !remote.supports_account_people {
                continue;
            }
            let (_, current) = get_scope(
                &app_handle,
                &state,
                scope.vault_id.clone(),
                scope.session_id.clone(),
                scope.viewer_email.clone(),
            )?;
            if !current.can_edit {
                break;
            }
            let result = client
                .put(if item.person_id.is_some() { contact_url.clone() } else { url.clone() })
                .bearer_auth(&token)
                .json(&serde_json::json!({
                    "speakerLabel": item.speaker_label,
                    "userEmail": if item.person_id.is_none() { item.user_email.as_deref() } else { None },
                    "personId": item.person_id,
                    "personEmail": if item.person_id.is_some() { item.user_email.as_deref() } else { None },
                    "accountId": item.account_id,
                    "newPerson": item.new_person.as_deref()
                        .and_then(|draft| serde_json::from_str::<NewSpeakerPerson>(draft).ok()),
                }))
                .send()
                .await
                .and_then(reqwest::Response::error_for_status);
            let Ok(response) = result else { continue };
            match response.json::<Option<Assignment>>().await {
                Ok(Some(updated)) => {
                    cloud.insert(item.speaker_label.clone(), updated);
                }
                Ok(None) => {
                    cloud.remove(&item.speaker_label);
                }
                Err(_) => continue,
            }
            acknowledged.push(item);
        }
    }
    get_scope(
        &app_handle,
        &state,
        scope.vault_id.clone(),
        scope.session_id.clone(),
        scope.viewer_email.clone(),
    )?;
    db.merge_speaker_assignments(&scope, cloud, &acknowledged)
        .map_err(|error| error.to_string())?;
    Ok(remote.can_edit)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pending_speaker_edits_survive_reopening_and_stale_cloud_responses() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("workspace.db");
        let db = SessionDB::new(&path).unwrap();
        let (session_id, _) = db
            .create_session_with_cloud_id(None, None, Some("owner@example.com"), "workspace")
            .unwrap();
        let scope = Scope {
            session_id,
            vault_id: "workspace".into(),
            viewer_email: "owner@example.com".into(),
            can_edit: true,
            account_id: None,
        };
        let assignment = Assignment {
            speaker_label: "speaker a".into(),
            user_email: "member@example.com".into(),
            user_name: "Taylor Lee".into(),
            person_id: None,
        };
        db.save_speaker_assignment(&scope, "speaker a", Some(assignment.clone()), None, None)
            .unwrap();
        drop(db);

        let db = SessionDB::new(&path).unwrap();
        assert_eq!(
            db.local_speaker_assignments(&scope).unwrap(),
            vec![assignment.clone()]
        );
        let in_flight = db.pending_speaker_assignments(&scope).unwrap();
        db.save_speaker_assignment(&scope, "speaker a", None, None, None)
            .unwrap();
        db.merge_speaker_assignments(
            &scope,
            BTreeMap::from([("speaker a".into(), assignment)]),
            &in_flight,
        )
        .unwrap();
        assert!(db.local_speaker_assignments(&scope).unwrap().is_empty());
        let pending = db.pending_speaker_assignments(&scope).unwrap();
        assert_eq!(pending.len(), 1);
        assert!(pending[0].user_email.is_none());
        db.merge_speaker_assignments(&scope, BTreeMap::new(), &pending)
            .unwrap();
        assert!(db.pending_speaker_assignments(&scope).unwrap().is_empty());
    }

    #[test]
    fn name_only_speaker_is_linked_once_to_the_meeting_account() {
        let dir = tempfile::tempdir().unwrap();
        let db = SessionDB::new(&dir.path().join("workspace.db")).unwrap();
        let account = db
            .create_account(
                "workspace",
                "Acme".into(),
                None,
                None,
                None,
                None,
                None,
                None,
            )
            .unwrap();
        let (session_id, _) = db
            .create_session_with_cloud_id(None, None, Some("owner@example.com"), "workspace")
            .unwrap();
        db.link_session_to_account(&session_id, &account.id)
            .unwrap();
        let scope = Scope {
            session_id,
            vault_id: "workspace".into(),
            viewer_email: "owner@example.com".into(),
            can_edit: true,
            account_id: Some(account.id.clone()),
        };
        let draft = NewSpeakerPerson {
            id: uuid::Uuid::new_v4().to_string(),
            name: "Morgan Flores".into(),
            email: None,
        };
        for _ in 0..2 {
            let saved = db
                .save_speaker_assignment(&scope, "speaker a", None, None, Some(draft.clone()))
                .unwrap()
                .unwrap();
            assert_eq!(saved.person_id.as_deref(), Some(draft.id.as_str()));
            assert_eq!(saved.user_name, "Morgan Flores");
            assert!(saved.user_email.is_empty());
        }
        let people = db.list_account_people("workspace", &account.id).unwrap();
        assert_eq!(people.len(), 1);
        assert_eq!(people[0].person_id, draft.id);
        let saved = db
            .save_speaker_assignment(&scope, "speaker b", None, Some(draft.id), None)
            .unwrap()
            .unwrap();
        assert_eq!(saved.user_name, "Morgan Flores");
        assert_eq!(db.local_speaker_assignments(&scope).unwrap().len(), 2);
    }
}
