use anyhow::Result;
use serde_json::{json, Value};
use sqlx::{PgConnection, PgPool};
use sync::server::{Access, ApplicationSync, ApplyFuture, ServerEntity};
use sync::{Command, Entity, MutationAction, PROTOCOL_VERSION};
struct Item;
impl Entity for Item {
    fn name(&self) -> &'static str {
        "item"
    }
    fn validate(&self, _: &Value) -> sync::Result<()> {
        Ok(())
    }
}
impl ServerEntity for Item {
    fn apply<'a>(&'a self, conn: &'a mut PgConnection, c: &'a Command) -> ApplyFuture<'a> {
        Box::pin(async move {
            sqlx::query("INSERT INTO module_writes(id) VALUES($1)")
                .bind(&c.mutation_id)
                .execute(conn)
                .await?;
            if c.id == "fail" {
                anyhow::bail!("injected persistence failure");
            }
            Ok(c.data.clone())
        })
    }
}
fn command(id: &str) -> Command {
    Command {
        protocol_version: PROTOCOL_VERSION,
        mutation_id: format!("m-{id}"),
        actor: "alice".into(),
        entity: "item".into(),
        id: id.into(),
        scope: "desk-a".into(),
        action: MutationAction::Create,
        base_revision: 0,
        data: Some(json!({"value":id})),
    }
}
#[tokio::test]
#[ignore = "requires explicit disposable FOUNDATION_TEST_DATABASE_URL"]
async fn transactions_receipts_scopes_paging_and_schema_isolation() -> Result<()> {
    let url = std::env::var("FOUNDATION_TEST_DATABASE_URL")
        .expect("explicit disposable database required");
    let pool = PgPool::connect(&url).await?;
    let schema = format!(
        "test_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos()
    );
    sqlx::query(&format!("CREATE SCHEMA {schema}"))
        .execute(&pool)
        .await?;
    let search_path = format!("SET search_path TO {schema}");
    let isolated = sqlx::postgres::PgPoolOptions::new()
        .after_connect(move |conn, _| {
            let statement = search_path.clone();
            Box::pin(async move {
                sqlx::query(&statement).execute(conn).await?;
                Ok(())
            })
        })
        .connect(&url)
        .await?;
    let app = ApplicationSync::new(isolated.clone(), vec![Box::new(Item)])?;
    app.migrate().await?;
    app.migrate().await?;
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT tablename FROM pg_tables WHERE schemaname=current_schema() ORDER BY tablename",
    )
    .fetch_all(&isolated)
    .await?;
    assert_eq!(
        tables,
        [
            "foundation_receipts",
            "foundation_versions",
            "realtime_mutation_claims",
            "realtime_mutations_log"
        ]
    );
    sqlx::query("CREATE TABLE module_writes(id TEXT PRIMARY KEY)")
        .execute(&isolated)
        .await?;
    let access = Access {
        actor: "alice".into(),
        scope: "desk-a".into(),
        can_write: true,
    };
    let c = command("a");
    let (a, b) = tokio::join!(app.submit(&access, &c), app.submit(&access, &c));
    assert_eq!(a?, b?);
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM module_writes")
        .fetch_one(&isolated)
        .await?;
    assert_eq!(
        count, 1,
        "duplicate delivery executes business persistence once"
    );
    assert!(app.submit(&access, &command("fail")).await.is_err());
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM module_writes")
        .fetch_one(&isolated)
        .await?;
    assert_eq!(
        count, 1,
        "failed business write rolls back with its receipt"
    );
    let mut forged = c.clone();
    forged.actor = "bob".into();
    assert!(app.submit(&access, &forged).await.is_err());
    forged = c.clone();
    forged.data = Some(json!({"other":true}));
    assert!(app.submit(&access, &forged).await.is_err());
    forged = c.clone();
    forged.entity = "account".into();
    assert!(app.submit(&access, &forged).await.is_err());
    let viewer = Access {
        can_write: false,
        ..access.clone()
    };
    assert!(app.submit(&viewer, &command("b")).await.is_err());
    let other = Access {
        scope: "desk-b".into(),
        ..access.clone()
    };
    assert!(app.changes(&other, 0, 10).await?.events.is_empty());
    app.submit(&access, &command("b")).await?;
    let first = app.changes(&access, 0, 1).await?;
    assert!(first.has_more);
    assert_eq!(first.events.len(), 1);
    let second = app.changes(&access, first.cursor, 1).await?;
    assert!(!second.has_more);
    assert_eq!(second.events[0].id, "b");
    let mut edit = command("a");
    edit.action = MutationAction::Update;
    edit.mutation_id = "edit-a".into();
    assert!(app.submit(&access, &edit).await.is_err());
    edit.base_revision = first.events[0].revision;
    let accepted = app.submit(&access, &edit).await?;
    let mut deletion = edit;
    deletion.action = MutationAction::Delete;
    deletion.data = None;
    deletion.base_revision = accepted.revision;
    deletion.mutation_id = "delete-a".into();
    let tombstone = app.submit(&access, &deletion).await?;
    assert!(tombstone.data.is_none());
    let snapshot = app.snapshot(&access).await?;
    assert_eq!(snapshot.events.len(), 2);
    assert_eq!(snapshot.cursor, tombstone.revision);
    assert!(snapshot
        .events
        .iter()
        .any(|e| e.id == "a" && e.data.is_none()));
    isolated.close().await;
    sqlx::query(&format!("DROP SCHEMA {schema} CASCADE"))
        .execute(&pool)
        .await?;
    Ok(())
}
