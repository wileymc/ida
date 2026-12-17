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

#[tokio::test]
#[ignore]
async fn unchanged_calendar_people_upserts_are_noops() {
    let _guard = SETUP_LOCK.lock().await;
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("Failed to init CloudDB");

    let owner_email = format!("calendar-idempotency-{}@example.com", Uuid::new_v4());
    db.upsert_user_on_login(&owner_email, "Test User", None, "test")
        .await
        .expect("Failed to upsert user");

    let vault_id = format!("vault-{}", Uuid::new_v4());
    db.register_vault(
        &vault_id,
        "Calendar Idempotency",
        None,
        None,
        &owner_email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("Failed to register test vault");

    let person_id = format!("person-{}", Uuid::new_v4());
    let account_person_id = format!("account-person-{}", Uuid::new_v4());
    let session_person_id = format!("session-person-{}", Uuid::new_v4());
    let account_id = format!("account-{}", Uuid::new_v4());
    let session_id = format!("session-{}", Uuid::new_v4());
    let first_timestamp = 1_800_000_000;

    sqlx::query(
        "INSERT INTO vault_accounts
            (id, owner_email, vault_id, name, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, 'Calendar fixture account', $4, $4, false)",
    )
    .bind(&account_id)
    .bind(&owner_email)
    .bind(&vault_id)
    .bind(first_timestamp)
    .execute(db.get_pool())
    .await
    .expect("Failed to create account fixture");
    sqlx::query(
        "INSERT INTO vault_sessions
            (id, owner_email, account_id, vault_id, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $5, false)",
    )
    .bind(&session_id)
    .bind(&owner_email)
    .bind(&account_id)
    .bind(&vault_id)
    .bind(first_timestamp)
    .execute(db.get_pool())
    .await
    .expect("Failed to create session fixture");

    let (_, person_inserted) = db
        .upsert_person_if_changed(
            &person_id,
            &vault_id,
            "attendee@example.com",
            Some("Attendee"),
            None,
            false,
            None,
            first_timestamp,
            first_timestamp,
        )
        .await
        .expect("person insert should succeed");
    assert!(person_inserted);

    let (_, account_person_inserted) = db
        .upsert_account_person_if_changed(
            &account_person_id,
            &vault_id,
            &account_id,
            &person_id,
            None,
            first_timestamp,
            first_timestamp,
        )
        .await
        .expect("account-person insert should succeed");
    assert!(account_person_inserted);

    let (_, session_person_inserted) = db
        .upsert_session_person_if_changed(
            &session_person_id,
            &vault_id,
            &session_id,
            &person_id,
            Some("accepted"),
            false,
            false,
            Some("event-1"),
            first_timestamp,
            first_timestamp,
        )
        .await
        .expect("session-person insert should succeed");
    assert!(session_person_inserted);

    let later_timestamp = first_timestamp + 60;
    let (_, person_changed) = db
        .upsert_person_if_changed(
            &person_id,
            &vault_id,
            "attendee@example.com",
            Some("Attendee"),
            None,
            false,
            None,
            later_timestamp,
            later_timestamp,
        )
        .await
        .expect("person no-op should succeed");
    let (_, account_person_changed) = db
        .upsert_account_person_if_changed(
            &account_person_id,
            &vault_id,
            &account_id,
            &person_id,
            None,
            later_timestamp,
            later_timestamp,
        )
        .await
        .expect("account-person no-op should succeed");
    let (_, session_person_changed) = db
        .upsert_session_person_if_changed(
            &session_person_id,
            &vault_id,
            &session_id,
            &person_id,
            Some("accepted"),
            false,
            false,
            Some("event-1"),
            later_timestamp,
            later_timestamp,
        )
        .await
        .expect("session-person no-op should succeed");

    assert!(!person_changed);
    assert!(!account_person_changed);
    assert!(!session_person_changed);

    let (_, person_changed) = db
        .upsert_person_if_changed(
            &person_id,
            &vault_id,
            "attendee@example.com",
            Some("Updated Attendee"),
            None,
            false,
            None,
            later_timestamp,
            later_timestamp,
        )
        .await
        .expect("person update should succeed");
    let (_, account_person_changed) = db
        .upsert_account_person_if_changed(
            &account_person_id,
            &vault_id,
            &account_id,
            &person_id,
            Some("Decision maker"),
            later_timestamp,
            later_timestamp,
        )
        .await
        .expect("account-person update should succeed");
    let (_, session_person_changed) = db
        .upsert_session_person_if_changed(
            &session_person_id,
            &vault_id,
            &session_id,
            &person_id,
            Some("declined"),
            false,
            false,
            Some("event-1"),
            later_timestamp,
            later_timestamp,
        )
        .await
        .expect("session-person update should succeed");

    assert!(person_changed);
    assert!(account_person_changed);
    assert!(session_person_changed);
}
