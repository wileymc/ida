use once_cell::sync::Lazy;
use sqlx::PgPool;
use uuid::Uuid;

use ida_server::db::CloudDB;

fn require_database_url() -> String {
    let _ = dotenvy::from_path("../.env.local");
    std::env::var("IDA_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("IDA_TEST_DATABASE_URL or DATABASE_URL must be set for integration tests")
}

static SETUP_LOCK: Lazy<tokio::sync::Mutex<()>> = Lazy::new(|| tokio::sync::Mutex::new(()));

#[tokio::test]
#[ignore]
async fn concurrent_claims_have_exactly_one_winner() {
    let _guard = SETUP_LOCK.lock().await;
    let database_url = require_database_url();
    let db = CloudDB::new(&database_url)
        .await
        .expect("Failed to initialize CloudDB");
    let pool = PgPool::connect(&database_url)
        .await
        .expect("Failed to connect cleanup pool");

    let test_id = Uuid::new_v4();
    let first_email = format!("concurrent-receipt-a-{test_id}@example.com");
    let second_email = format!("concurrent-receipt-b-{test_id}@example.com");
    let mutation_id = test_id.to_string();
    let first_db = db.clone();
    let second_db = db.clone();
    let (first, second) = tokio::join!(
        first_db.claim_realtime_mutation(&first_email, &mutation_id),
        second_db.claim_realtime_mutation(&second_email, &mutation_id),
    );
    let first_acquired = first.expect("First concurrent claim failed").0;
    let second_acquired = second.expect("Second concurrent claim failed").0;
    assert_ne!(first_acquired, second_acquired);

    sqlx::query("DELETE FROM realtime_mutation_claims WHERE mutation_id = $1")
        .bind(&mutation_id)
        .execute(&pool)
        .await
        .expect("Failed to clean up concurrent receipt");
}

#[tokio::test]
#[ignore]
async fn completed_receipt_replays_canonical_result_by_server_sequence() {
    let _guard = SETUP_LOCK.lock().await;
    let database_url = require_database_url();
    let db = CloudDB::new(&database_url)
        .await
        .expect("Failed to initialize CloudDB");
    let pool = PgPool::connect(&database_url)
        .await
        .expect("Failed to connect cleanup pool");

    let test_id = Uuid::new_v4();
    let email = format!("receipt-{test_id}@example.com");
    let mutation_id = test_id.to_string();
    let server_seq = db
        .next_realtime_sequence()
        .await
        .expect("Failed to allocate test sequence");
    let canonical_message = serde_json::json!({
        "type": "session_note",
        "action": "update",
        "id": format!("note-{test_id}"),
        "mutation_id": mutation_id,
        "server_seq": server_seq,
        "data": {"content": "canonical"}
    })
    .to_string();

    let (acquired, replay) = db
        .claim_realtime_mutation(&email, &mutation_id)
        .await
        .expect("Initial claim failed");
    assert!(acquired);
    assert!(replay.is_none());

    let (acquired_again, replay_while_pending) = db
        .claim_realtime_mutation(&email, &mutation_id)
        .await
        .expect("Pending duplicate claim failed");
    assert!(!acquired_again);
    assert!(replay_while_pending.is_none());

    db.log_realtime_mutation_with_claim(
        "vault",
        Some("vault-test"),
        &email,
        server_seq,
        &canonical_message,
        Some(&mutation_id),
    )
    .await
    .expect("Failed to atomically complete receipt");

    let replaying_email = format!("other-authorized-actor-{test_id}@example.com");
    let (acquired_after_completion, replay_after_completion) = db
        .claim_realtime_mutation(&replaying_email, &mutation_id)
        .await
        .expect("Completed duplicate claim failed");
    assert!(!acquired_after_completion);
    assert_eq!(
        replay_after_completion,
        Some((
            email.to_lowercase(),
            "vault".to_string(),
            Some("vault-test".to_string()),
            canonical_message.clone(),
        ))
    );

    db.release_realtime_mutation_claim(&email, &mutation_id)
        .await
        .expect("Completed receipt release check failed");
    let (_, replay_after_release_attempt) = db
        .claim_realtime_mutation(&email, &mutation_id)
        .await
        .expect("Receipt was removed by release attempt");
    assert!(replay_after_release_attempt.is_some());

    sqlx::query("DELETE FROM realtime_mutation_claims WHERE mutation_id = $1")
        .bind(&mutation_id)
        .execute(&pool)
        .await
        .expect("Failed to clean up receipt");
    sqlx::query("DELETE FROM realtime_mutations_log WHERE server_seq = $1")
        .bind(server_seq)
        .execute(&pool)
        .await
        .expect("Failed to clean up mutation log");
}

#[tokio::test]
#[ignore]
async fn missing_receipt_rolls_back_canonical_log_insert() {
    let _guard = SETUP_LOCK.lock().await;
    let database_url = require_database_url();
    let db = CloudDB::new(&database_url)
        .await
        .expect("Failed to initialize CloudDB");
    let pool = PgPool::connect(&database_url)
        .await
        .expect("Failed to connect verification pool");

    let test_id = Uuid::new_v4();
    let email = format!("missing-receipt-{test_id}@example.com");
    let mutation_id = test_id.to_string();
    let server_seq = db
        .next_realtime_sequence()
        .await
        .expect("Failed to allocate test sequence");

    let result = db
        .log_realtime_mutation_with_claim(
            "user",
            None,
            &email,
            server_seq,
            "{}",
            Some(&mutation_id),
        )
        .await;
    assert!(result.is_err());

    let persisted: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM realtime_mutations_log WHERE server_seq = $1)",
    )
    .bind(server_seq)
    .fetch_one(&pool)
    .await
    .expect("Failed to verify rollback");
    assert!(
        !persisted,
        "log insert escaped the failed receipt transaction"
    );
}
