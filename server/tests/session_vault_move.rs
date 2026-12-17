use std::sync::Arc;

use once_cell::sync::Lazy;
use uuid::Uuid;

use ida_server::db::CloudDB;

fn require_database_url() -> String {
    let _ = dotenvy::from_path("../.env.local");
    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");

    std::env::var("IDA_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("IDA_TEST_DATABASE_URL or DATABASE_URL must be set for integration tests")
}

static SETUP_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

async fn setup_db(email: &str) -> Arc<CloudDB> {
    let _guard = SETUP_LOCK.lock().await;
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    db.upsert_user_on_login(email, "Test User", None, "test")
        .await
        .expect("Failed to upsert user");

    Arc::new(db)
}

async fn ensure_test_vault(db: &CloudDB, owner_email: &str) -> String {
    let vault_id = format!("vault-{}", Uuid::new_v4());
    db.register_vault(
        &vault_id,
        "Test Vault",
        None,
        None,
        owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register test vault");
    vault_id
}

#[tokio::test]
#[ignore]
async fn upsert_session_updates_existing_row_when_vault_changes() {
    let email = format!("test-{}@example.com", Uuid::new_v4());
    let db = setup_db(&email).await;
    let original_vault_id = ensure_test_vault(&db, &email).await;
    let moved_vault_id = ensure_test_vault(&db, &email).await;
    let session_id = format!("session-{}", Uuid::new_v4());

    db.upsert_session(
        &email,
        &session_id,
        None,
        Some(&original_vault_id),
        Some("Pipeline Review"),
        Some("pipeline-review"),
        1,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        10,
    )
    .await
    .expect("initial session upsert should succeed");

    db.upsert_session(
        &email,
        &session_id,
        None,
        Some(&moved_vault_id),
        Some("Pipeline Review"),
        Some("pipeline-review"),
        1,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        None,
        20,
    )
    .await
    .expect("session move should update in place");

    let resolved_vault_id = db
        .get_session_vault_id(&session_id)
        .await
        .expect("lookup should succeed");
    assert_eq!(resolved_vault_id.as_deref(), Some(moved_vault_id.as_str()));

    let original_rows = db
        .get_vault_sessions_since(&original_vault_id, 0)
        .await
        .expect("original vault query should succeed");
    assert!(
        original_rows.iter().all(|session| session.id != session_id),
        "session should no longer be present in the original vault"
    );

    let moved_rows = db
        .get_vault_sessions_since(&moved_vault_id, 0)
        .await
        .expect("moved vault query should succeed");
    assert_eq!(
        moved_rows.len(),
        1,
        "session should exist once in the new vault"
    );
    assert_eq!(moved_rows[0].id, session_id);
}
