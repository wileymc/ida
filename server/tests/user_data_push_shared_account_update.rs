use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
};
use once_cell::sync::Lazy;
use tower::ServiceExt;
use uuid::Uuid;

use ida_server::{
    auth::AuthState,
    db::{CloudAccount, CloudAccountTask, CloudDB, PushUserDataRequest},
    sync::sync_router,
};

fn require_database_url() -> String {
    let _ = dotenvy::from_path("../.env.local");
    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");

    std::env::var("IDA_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("IDA_TEST_DATABASE_URL or DATABASE_URL must be set for integration tests")
}

static SETUP_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

async fn setup_db_users(emails: &[&str]) -> CloudDB {
    let _guard = SETUP_LOCK.lock().await;
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    for email in emails {
        db.upsert_user_on_login(email, "Test User", None, "test")
            .await
            .expect("Failed to upsert user");
    }

    db
}

fn empty_push_request(accounts: Vec<CloudAccount>) -> PushUserDataRequest {
    PushUserDataRequest {
        device_id: Some("integration-test".to_string()),
        accounts,
        account_notes: Vec::new(),
        account_comments: Vec::new(),
        account_tasks: Vec::new(),
        sessions: Vec::new(),
        session_notes: Vec::new(),
        transcriptions: Vec::new(),
        pinned_resources: Vec::new(),
        people: Vec::new(),
        account_people: Vec::new(),
        session_people: Vec::new(),
        deleted_account_ids: Vec::new(),
        deleted_note_ids: Vec::new(),
        deleted_comment_ids: Vec::new(),
        deleted_task_ids: Vec::new(),
        deleted_session_ids: Vec::new(),
        deleted_session_note_ids: Vec::new(),
        deleted_transcription_ids: Vec::new(),
        deleted_pinned_resource_ids: Vec::new(),
        deleted_person_ids: Vec::new(),
        deleted_account_person_ids: Vec::new(),
        deleted_session_person_ids: Vec::new(),
    }
}

#[tokio::test]
#[ignore]
async fn collaborator_http_push_updates_existing_shared_account() {
    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let collaborator_email = format!("collab-{}@example.com", Uuid::new_v4());
    let db = setup_db_users(&[&owner_email, &collaborator_email]).await;

    let vault_id = format!("vault-{}", Uuid::new_v4());
    db.register_vault(
        &vault_id,
        "Shared Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");
    db.add_vault_member(&vault_id, &collaborator_email, true, false)
        .await
        .expect("Failed to add collaborator to vault");

    let account_id = format!("acct-{}", Uuid::new_v4());
    let created_at = 1_700_000_000;
    let initial_updated_at = created_at + 5;
    let collaborator_updated_at = initial_updated_at + 10;

    db.upsert_user_data(
        &owner_email,
        &empty_push_request(vec![CloudAccount {
            id: account_id.clone(),
            name: "Acme".to_string(),
            slug: None,
            domain: Some("acme.com".to_string()),
            industry: None,
            stage: Some("Discovery".to_string()),
            disqualified_reason: None,
            estimated_deal_size: None,
            priority: None,
            people_overrides: None,
            custom_properties: None,
            assignees: Vec::new(),
            vault_id: Some(vault_id.clone()),
            created_at,
            updated_at: initial_updated_at,
        }]),
        std::slice::from_ref(&vault_id),
    )
    .await
    .expect("Owner push should create account");

    db.upsert_user_data(
        &collaborator_email,
        &empty_push_request(vec![CloudAccount {
            id: account_id.clone(),
            name: "Acme".to_string(),
            slug: None,
            domain: Some("acme.com".to_string()),
            industry: None,
            stage: Some("Qualified".to_string()),
            disqualified_reason: None,
            estimated_deal_size: None,
            priority: Some("High".to_string()),
            people_overrides: None,
            custom_properties: None,
            assignees: Vec::new(),
            vault_id: Some(vault_id.clone()),
            created_at,
            updated_at: collaborator_updated_at,
        }]),
        std::slice::from_ref(&vault_id),
    )
    .await
    .expect("Collaborator push should update shared account");

    let persisted: Option<(Option<String>, i64)> = sqlx::query_as(
        "SELECT stage, updated_at
         FROM vault_accounts
         WHERE id = $1 AND vault_id = $2 AND deleted = false
         ORDER BY updated_at DESC
         LIMIT 1",
    )
    .bind(&account_id)
    .bind(&vault_id)
    .fetch_optional(db.get_pool())
    .await
    .expect("Failed to load persisted account");

    assert_eq!(
        persisted,
        Some((Some("Qualified".to_string()), collaborator_updated_at))
    );

    let state = Arc::new(AuthState { db: Arc::new(db) });
    let response = sync_router(state.clone())
        .with_state(state)
        .oneshot(
            Request::builder()
                .uri(format!("/vault/{vault_id}/accounts/{account_id}/updates"))
                .header(
                    "authorization",
                    format!("Bearer test-token:{collaborator_email}"),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let history: serde_json::Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap();
    assert_eq!(history["updated_at"], collaborator_updated_at);
    let updates = history["updates"].as_array().unwrap();
    assert_eq!(updates.len(), 1);
    assert_eq!(updates[0]["updated_at"], collaborator_updated_at);
    assert_eq!(
        updates[0]["changes"],
        serde_json::json!({
            "stage": { "before": "Discovery", "after": "Qualified" },
            "priority": { "before": null, "after": "High" },
        })
    );
}

#[tokio::test]
#[ignore]
async fn equal_timestamp_account_replay_cannot_clear_priority() {
    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let db = setup_db_users(&[&owner_email]).await;
    let vault_id = format!("vault-{}", Uuid::new_v4());
    db.register_vault(
        &vault_id,
        "Priority Replay Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    let account_id = format!("acct-{}", Uuid::new_v4());
    let timestamp = 1_700_000_100;
    let account = |priority: Option<&str>| CloudAccount {
        id: account_id.clone(),
        name: "Sample Exchange".to_string(),
        slug: Some("sample-exchange".to_string()),
        domain: Some("exchange.example.org".to_string()),
        industry: None,
        stage: Some("POC".to_string()),
        disqualified_reason: None,
        estimated_deal_size: None,
        priority: priority.map(str::to_string),
        people_overrides: None,
        custom_properties: None,
        assignees: Vec::new(),
        vault_id: Some(vault_id.clone()),
        created_at: timestamp,
        updated_at: timestamp,
    };

    db.upsert_user_data(
        &owner_email,
        &empty_push_request(vec![account(Some("Urgent"))]),
        std::slice::from_ref(&vault_id),
    )
    .await
    .expect("priority update should be accepted");

    db.upsert_user_data(
        &owner_email,
        &empty_push_request(vec![account(None)]),
        std::slice::from_ref(&vault_id),
    )
    .await
    .expect("equal-timestamp replay should be idempotent");

    let persisted: Option<String> = sqlx::query_scalar(
        "SELECT priority FROM vault_accounts
         WHERE id = $1 AND vault_id = $2 AND deleted = false",
    )
    .bind(&account_id)
    .bind(&vault_id)
    .fetch_one(db.get_pool())
    .await
    .expect("load persisted priority");

    assert_eq!(persisted.as_deref(), Some("Urgent"));
}

#[tokio::test]
#[ignore]
async fn manual_account_requires_confirmation_to_reconcile_calendar_identity_and_persists_children()
{
    let owner_email = format!("owner-{}@example.com", Uuid::new_v4());
    let db = setup_db_users(&[&owner_email]).await;
    let vault_id = format!("vault-{}", Uuid::new_v4());
    db.register_vault(
        &vault_id,
        "Calendar Race Vault",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register vault");

    let domain = "race-account.example";
    let generated_id =
        ida_sync::stable_domain_account_id(&vault_id, domain).expect("stable calendar account id");
    let manual_id = format!("manual-{}", Uuid::new_v4());
    let created_at = 1_700_000_000;

    db.upsert_account(
        &owner_email,
        &generated_id,
        "Race Account",
        Some("race-account"),
        Some(&vault_id),
        Some(domain),
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        Some(&[]),
        created_at + 20,
        created_at + 20,
    )
    .await
    .expect("calendar account should be created");

    let calendar_session_id = format!("session-{}", Uuid::new_v4());
    sqlx::query(
        "INSERT INTO vault_sessions
            (id, owner_email, account_id, vault_id, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $5, false)",
    )
    .bind(&calendar_session_id)
    .bind(&owner_email)
    .bind(&generated_id)
    .bind(&vault_id)
    .bind(created_at + 20)
    .execute(db.get_pool())
    .await
    .expect("calendar session should reference generated account");

    let task_id = format!("task-{}", Uuid::new_v4());
    let mut request = empty_push_request(vec![CloudAccount {
        id: manual_id.clone(),
        name: "Race Account".to_string(),
        slug: Some("race-account".to_string()),
        domain: Some(domain.to_string()),
        industry: None,
        stage: None,
        disqualified_reason: None,
        estimated_deal_size: None,
        priority: None,
        people_overrides: None,
        custom_properties: None,
        assignees: Vec::new(),
        vault_id: Some(vault_id.clone()),
        created_at,
        updated_at: created_at + 30,
    }]);
    request.account_tasks.push(CloudAccountTask {
        id: task_id.clone(),
        vault_id: vault_id.clone(),
        account_id: manual_id.clone(),
        title: "Follow up".to_string(),
        details: None,
        due_date: None,
        status: "todo".to_string(),
        completed: false,
        assignees: Vec::new(),
        crdt_state: None,
        created_at: created_at + 30,
        updated_at: created_at + 30,
    });

    db.upsert_user_data(&owner_email, &request, std::slice::from_ref(&vault_id))
        .await
        .expect("manual account must be saved independently until reviewed");

    // Matching a domain alone must never move another account's history.
    let pending = ida_server::account_merge::matches(
        db.get_pool(),
        &vault_id,
        &owner_email,
        &manual_id,
        domain,
    )
    .await
    .unwrap();
    assert_eq!(pending.len(), 1);
    assert_eq!(pending[0].id, generated_id);
    let before: String =
        sqlx::query_scalar("SELECT account_id FROM vault_sessions WHERE id = $1 AND vault_id = $2")
            .bind(&calendar_session_id)
            .bind(&vault_id)
            .fetch_one(db.get_pool())
            .await
            .unwrap();
    assert_eq!(before, generated_id);
    ida_server::account_merge::confirm(
        db.get_pool(),
        &vault_id,
        &owner_email,
        ida_server::account_merge::ConfirmMerge {
            target_id: manual_id.clone(),
            expected_updated_at: Some(created_at + 30),
            name: "Race Account".into(),
            domain: domain.into(),
            industry: None,
            stage: None,
            estimated_deal_size: None,
            source_ids: vec![generated_id.clone()],
        },
    )
    .await
    .expect("explicitly approved merge");
    let account_ids: Vec<String> = sqlx::query_scalar(
        "SELECT id FROM vault_accounts
         WHERE vault_id = $1 AND name = 'Race Account' AND deleted = false",
    )
    .bind(&vault_id)
    .fetch_all(db.get_pool())
    .await
    .expect("load reconciled account");
    assert_eq!(account_ids, vec![manual_id.clone()]);

    let moved_session_account: String =
        sqlx::query_scalar("SELECT account_id FROM vault_sessions WHERE id = $1")
            .bind(&calendar_session_id)
            .fetch_one(db.get_pool())
            .await
            .expect("load moved calendar session");
    assert_eq!(moved_session_account, manual_id);

    let task_exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(
             SELECT 1 FROM vault_account_tasks WHERE id = $1 AND account_id = $2
         )",
    )
    .bind(&task_id)
    .bind(&manual_id)
    .fetch_one(db.get_pool())
    .await
    .expect("load child task");
    assert!(task_exists);
}
