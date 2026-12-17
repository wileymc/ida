use ida_server::db::{CloudDB, PushUserDataRequest};
use serde_json::json;
use uuid::Uuid;

// Deliberately do not fall back to DATABASE_URL: these tests create fixtures and
// must only run against an explicitly selected disposable database.
async fn setup() -> (CloudDB, String, String) {
    let url = std::env::var("IDA_TEST_DATABASE_URL")
        .expect("Set IDA_TEST_DATABASE_URL to a disposable PostgreSQL database");
    let db = CloudDB::new(&url).await.unwrap();
    let email = format!("slug-test-{}@example.com", Uuid::new_v4());
    db.upsert_user_on_login(&email, "Slug Test", None, "test")
        .await
        .unwrap();
    let vault = Uuid::new_v4().to_string();
    db.register_vault(
        &vault,
        "Slug Test",
        None,
        None,
        &email,
        None,
        None,
        None,
        None,
    )
    .await
    .unwrap();
    (db, email, vault)
}

fn batch(vault: &str, timestamp: i64) -> PushUserDataRequest {
    serde_json::from_value(json!({
        "accounts": [{
            "id": "account-drberg", "name": "Drberg", "domain": "drberg.example",
            "vault_id": vault, "created_at": 1800000000, "updated_at": timestamp
        }],
        "account_notes": [],
        "sessions": [
            {"id": "session-a", "title": "Commercial SE Coffee Chat",
             "vault_id": vault, "created_at": 1800000000, "updated_at": timestamp},
            {"id": "session-b", "title": "Commercial SE Coffee Chat",
             "vault_id": vault, "created_at": 1800000001, "updated_at": timestamp}
        ]
    }))
    .unwrap()
}

async fn push(db: &CloudDB, email: &str, vault: &str, request: &PushUserDataRequest) {
    let allowed = vec![vault.to_string()];
    db.with_workspace_context(
        email,
        &allowed,
        db.upsert_user_data(email, request, &allowed),
    )
    .await
    .expect("same-title sessions must not roll back the account upload");
}

async fn slugs(db: &CloudDB, email: &str, vault: &str) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT slug FROM vault_sessions WHERE owner_email = $1 AND vault_id = $2
         AND deleted = false ORDER BY id",
    )
    .bind(email)
    .bind(vault)
    .fetch_all(db.get_pool())
    .await
    .unwrap()
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable PostgreSQL database"]
async fn repeated_titles_in_one_batch_commit_accounts_and_have_stable_slugs() {
    let (db, email, vault) = setup().await;
    let request = batch(&vault, 1800000010);
    push(&db, &email, &vault, &request).await;
    let expected = vec!["commercial-se-coffee-chat", "commercial-se-coffee-chat-2"];
    assert_eq!(slugs(&db, &email, &vault).await, expected);
    assert!(db
        .get_vault_account_by_route_identifier(&vault, "account-drberg")
        .await
        .unwrap()
        .is_some());

    // Both an identical retry and an updated batch keep the same two rows/URLs.
    push(&db, &email, &vault, &request).await;
    push(&db, &email, &vault, &batch(&vault, 1800000020)).await;
    assert_eq!(slugs(&db, &email, &vault).await, expected);
    db.get_pool().close().await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable PostgreSQL database"]
async fn existing_calendar_sessions_get_distinct_slugs_in_one_batch() {
    let (db, email, vault) = setup().await;
    // Calendar ingestion can create sessions without slugs. Both updates must
    // see the slug assigned to the other row earlier in the transaction.
    sqlx::query(
        "INSERT INTO vault_sessions
         (id, owner_email, vault_id, title, slug, created_at, updated_at, deleted)
         VALUES ('session-a', $1, $2, 'Commercial SE Coffee Chat', NULL,
                 1800000000, 1800000000, false),
                ('session-b', $1, $2, 'Commercial SE Coffee Chat', NULL,
                 1800000001, 1800000000, false)",
    )
    .bind(&email)
    .bind(&vault)
    .execute(db.get_pool())
    .await
    .unwrap();
    push(&db, &email, &vault, &batch(&vault, 1800000010)).await;
    assert_eq!(
        slugs(&db, &email, &vault).await,
        vec!["commercial-se-coffee-chat", "commercial-se-coffee-chat-2"]
    );
    db.get_pool().close().await;
}

#[tokio::test]
#[ignore = "requires an explicitly configured disposable PostgreSQL database"]
async fn slug_allocation_respects_deleted_rows_and_workspace_scope() {
    let (db, email, vault) = setup().await;
    // The unique index reserves slugs even on tombstoned sessions.
    sqlx::query(
        "INSERT INTO vault_sessions
         (id, owner_email, vault_id, title, slug, created_at, updated_at, deleted)
         VALUES ('deleted-session', $1, $2, 'Commercial SE Coffee Chat',
                 'commercial-se-coffee-chat', 1800000000, 1800000000, true)",
    )
    .bind(&email)
    .bind(&vault)
    .execute(db.get_pool())
    .await
    .unwrap();
    assert_eq!(
        db.generate_unique_session_slug("Commercial SE Coffee Chat", &vault, &email, None)
            .await
            .unwrap(),
        "commercial-se-coffee-chat-2"
    );
    push(&db, &email, &vault, &batch(&vault, 1800000010)).await;
    assert_eq!(
        slugs(&db, &email, &vault).await,
        vec!["commercial-se-coffee-chat-2", "commercial-se-coffee-chat-3"]
    );
    // A slug in this workspace must not reserve it in another workspace.
    assert_eq!(
        db.generate_unique_session_slug("Commercial SE Coffee Chat", "another-vault", &email, None)
            .await
            .unwrap(),
        "commercial-se-coffee-chat"
    );
    assert_eq!(
        db.generate_unique_session_slug(
            "Commercial SE Coffee Chat",
            &vault,
            "other@example.com",
            None
        )
        .await
        .unwrap(),
        "commercial-se-coffee-chat"
    );
    db.get_pool().close().await;
}
