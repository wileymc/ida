//! Use a disposable database and run serially with the other migration tests.
use ida_server::db::CloudDB;

#[tokio::test]
#[ignore = "requires a disposable IDA_TEST_DATABASE_URL"]
async fn initialization_releases_migration_lock_while_pool_remains_alive() {
    let url = std::env::var("IDA_TEST_DATABASE_URL").unwrap();
    let first = CloudDB::new(&url).await.unwrap();
    let mut independent = sqlx::PgPool::connect(&url)
        .await
        .unwrap()
        .begin()
        .await
        .unwrap();
    let available: bool = sqlx::query_scalar("SELECT pg_try_advisory_xact_lock(8675309)")
        .fetch_one(&mut *independent)
        .await
        .unwrap();
    assert!(available, "migration lock remained in the first pool");
    independent.rollback().await.unwrap();
    let second = CloudDB::new(&url).await.unwrap();
    assert!(!first.get_pool().is_closed());
    assert!(!second.get_pool().is_closed());
}
