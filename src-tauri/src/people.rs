use crate::{sync::SyncConfig, AppState};
use serde_json::Value;
use tauri::Manager;

/// Identity changes are online, server-authorized transactions, never queued local merges.
#[tauri::command]
pub async fn people_identity(
    handle: tauri::AppHandle,
    request: Value,
    write: bool,
) -> Result<Value, String> {
    let token = crate::oauth::get_valid_access_token(&handle).await?;
    let mut url = reqwest::Url::parse(&format!(
        "{}/api/people/identity",
        SyncConfig::default().server_url.trim_end_matches('/')
    ))
    .map_err(|e| e.to_string())?;
    let client = reqwest::Client::new();
    let builder = if write {
        client.post(url).json(&request)
    } else {
        for key in ["vault_id", "person_id", "source_person_id"] {
            if let Some(value) = request[key].as_str() {
                url.query_pairs_mut().append_pair(key, value);
            }
        }
        client.get(url)
    };
    let response = builder
        .bearer_auth(token)
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|_| "Connect to the server to manage email addresses.".to_string())?;
    let status = response.status();
    let result: Value = response
        .json()
        .await
        .map_err(|_| "Could not read the People response.".to_string())?;
    if !status.is_success() {
        return Err(result["message"]
            .as_str()
            .unwrap_or("Could not update People.")
            .to_string());
    }
    if write {
        let applied = apply_snapshot(&handle, &result);
        crate::sync_events::emit_sync_data_changed(
            &handle,
            "people_identity",
            &[crate::sync_events::SyncDomain::People],
        );
        crate::sync::trigger_sync_soon(handle.clone());
        applied.map_err(|_| {
            "Saved on the server, but local People needs to sync. Refresh the account.".to_string()
        })?;
    }
    Ok(result)
}

fn apply_snapshot(handle: &tauri::AppHandle, snapshot: &Value) -> anyhow::Result<()> {
    let state = handle.state::<AppState>();
    let guard = state
        .session_db
        .lock()
        .map_err(|_| anyhow::anyhow!("Database unavailable"))?;
    let db = guard
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("Database unavailable"))?;
    for id in snapshot["deleted_session_person_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        db.delete_session_person(id)?;
    }
    for id in snapshot["deleted_account_person_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        db.delete_account_person(id)?;
    }
    for id in snapshot["deleted_person_ids"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        db.delete_person(id)?;
    }
    for person in
        serde_json::from_value::<Vec<crate::sessions::PersonRecord>>(snapshot["people"].clone())?
    {
        db.upsert_person(
            &person.id,
            &person.vault_id,
            &person.canonical_email,
            person.name.as_deref(),
            person.title.as_deref(),
            person.is_internal,
            person.internal_user_email.as_deref(),
            person.created_at,
            person.updated_at,
        )?;
        db.set_person_identity_from_cloud(
            &person.id,
            person.person_identity.as_deref(),
            person.updated_at,
        )?;
    }
    for link in serde_json::from_value::<Vec<crate::sync::CloudAccountPerson>>(
        snapshot["account_people"].clone(),
    )? {
        db.upsert_account_person(
            &link.id,
            &link.vault_id,
            &link.account_id,
            &link.person_id,
            link.override_role.as_deref(),
            link.created_at,
            link.updated_at,
        )?;
    }
    for link in serde_json::from_value::<Vec<crate::sync::CloudSessionPerson>>(
        snapshot["session_people"].clone(),
    )? {
        db.upsert_session_person(
            &link.id,
            &link.vault_id,
            &link.session_id,
            &link.person_id,
            link.response_status.as_deref(),
            link.is_self,
            link.attendees_omitted,
            link.source_event_id.as_deref(),
            link.created_at,
            link.updated_at,
        )?;
    }
    Ok(())
}
