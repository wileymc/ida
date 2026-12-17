use std::sync::Arc;

use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
};
use ida_server::{auth::AuthState, db::CloudDB, sync::sync_router};
use tower::ServiceExt;
use uuid::Uuid;

fn require_database_url() -> String {
    let _ = dotenvy::from_path("../.env.local");
    std::env::var("IDA_TEST_DATABASE_URL")
        .or_else(|_| std::env::var("DATABASE_URL"))
        .expect("IDA_TEST_DATABASE_URL or DATABASE_URL must be set for integration tests")
}

async fn create_user_and_vault(db: &CloudDB, email: &str, vault_id: &str) {
    db.upsert_user_on_login(email, "Isolation Test", None, "test")
        .await
        .expect("create test user");
    db.register_vault(
        vault_id,
        "Isolation Test Workspace",
        None,
        None,
        email,
        None,
        None,
        None,
        None,
    )
    .await
    .expect("create test workspace");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn rls_covers_every_workspace_table_and_blocks_id_substitution() {
    let db = CloudDB::new(&require_database_url())
        .await
        .expect("initialize database");
    let owner_a = format!("rls-a-{}@example.com", Uuid::new_v4());
    let owner_b = format!("rls-b-{}@example.com", Uuid::new_v4());
    let vault_a = format!("vault-{}", Uuid::new_v4());
    let vault_b = format!("vault-{}", Uuid::new_v4());
    let account_a = format!("account-{}", Uuid::new_v4());
    let account_b = format!("account-{}", Uuid::new_v4());

    create_user_and_vault(&db, &owner_a, &vault_a).await;
    create_user_and_vault(&db, &owner_b, &vault_b).await;
    let now = chrono::Utc::now().timestamp();
    for (account_id, owner, vault) in [
        (&account_a, &owner_a, &vault_a),
        (&account_b, &owner_b, &vault_b),
    ] {
        sqlx::query(
            "INSERT INTO vault_accounts
                (id, owner_email, vault_id, name, created_at, updated_at, deleted)
             VALUES ($1, $2, $3, 'RLS account', $4, $4, false)",
        )
        .bind(account_id)
        .bind(owner)
        .bind(vault)
        .bind(now)
        .execute(db.get_pool())
        .await
        .expect("insert account fixture");
    }

    let missing_rls: Vec<String> = sqlx::query_scalar(
        "SELECT c.table_name
         FROM information_schema.columns c
         JOIN pg_class pc ON pc.relname = c.table_name
         JOIN pg_namespace pn ON pn.oid = pc.relnamespace AND pn.nspname = c.table_schema
         WHERE c.table_schema = current_schema()
           AND c.column_name = 'vault_id'
           AND pc.relkind = 'r'
           AND pc.relrowsecurity = false
         ORDER BY c.table_name",
    )
    .fetch_all(db.get_pool())
    .await
    .expect("inspect RLS catalog");
    assert!(
        missing_rls.is_empty(),
        "tables missing RLS: {missing_rls:?}"
    );

    let mut tx = db.get_pool().begin().await.expect("begin RLS transaction");
    sqlx::query("SET LOCAL ROLE ida_workspace_runtime")
        .execute(&mut *tx)
        .await
        .expect("select workspace runtime role");
    sqlx::query(
        "SELECT set_config('ida.workspace_ids', $1, true), set_config('ida.actor_email', $2, true)",
    )
    .bind(serde_json::to_string(&[&vault_a]).unwrap())
    .bind(&owner_a)
    .execute(&mut *tx)
    .await
    .expect("set transaction workspace identity");

    let visible_a: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM vault_accounts WHERE id = $1)")
            .bind(&account_a)
            .fetch_one(&mut *tx)
            .await
            .expect("read own workspace row");
    let visible_b: bool =
        sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM vault_accounts WHERE id = $1)")
            .bind(&account_b)
            .fetch_one(&mut *tx)
            .await
            .expect("probe substituted ID");
    let updated_b = sqlx::query("UPDATE vault_accounts SET name = 'stolen' WHERE id = $1")
        .bind(&account_b)
        .execute(&mut *tx)
        .await
        .expect("cross-workspace update should be filtered");

    assert!(visible_a);
    assert!(!visible_b, "RLS exposed a valid ID from workspace B");
    assert_eq!(updated_b.rows_affected(), 0, "RLS updated workspace B");
    tx.rollback().await.expect("rollback fixture transaction");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore]
async fn every_workspace_route_rejects_cross_tenant_ids_before_handler_execution() {
    // Integration-test builds do not enable cfg(test) in the library itself.
    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");
    let db = Arc::new(
        CloudDB::new(&require_database_url())
            .await
            .expect("initialize database"),
    );
    let attacker = format!("route-a-{}@example.com", Uuid::new_v4());
    let victim = format!("route-b-{}@example.com", Uuid::new_v4());
    let attacker_vault = format!("vault-{}", Uuid::new_v4());
    let victim_vault = format!("vault-{}", Uuid::new_v4());
    create_user_and_vault(&db, &attacker, &attacker_vault).await;
    create_user_and_vault(&db, &victim, &victim_vault).await;
    let account_id = format!("account-{}", Uuid::new_v4());
    let session_id = format!("session-{}", Uuid::new_v4());
    let talk_track_id = format!("talk-{}", Uuid::new_v4());
    let source_id = format!("source-{}", Uuid::new_v4());
    let chunk_id = format!("chunk-{}", Uuid::new_v4());
    let now = chrono::Utc::now().timestamp();
    sqlx::query(
        "INSERT INTO vault_accounts
            (id, owner_email, vault_id, name, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, 'Victim account', $4, $4, false)",
    )
    .bind(&account_id)
    .bind(&victim)
    .bind(&victim_vault)
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("insert victim account");
    sqlx::query(
        "INSERT INTO vault_sessions
            (id, owner_email, account_id, vault_id, created_at, updated_at, deleted)
         VALUES ($1, $2, $3, $4, $5, $5, false)",
    )
    .bind(&session_id)
    .bind(&victim)
    .bind(&account_id)
    .bind(&victim_vault)
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("insert victim session");
    sqlx::query(
        "INSERT INTO vault_talk_tracks
            (id, owner_email, title, content, vault_id, created_at, updated_at, deleted)
         VALUES ($1, $2, 'Victim talk track', 'secret', $3, $4, $4, false)",
    )
    .bind(&talk_track_id)
    .bind(&victim)
    .bind(&victim_vault)
    .bind(now)
    .execute(db.get_pool())
    .await
    .expect("insert victim talk track");
    sqlx::query(
        "INSERT INTO document_chunks
            (id, vault_id, source_id, file_path, title, heading, content,
             chunk_index, created_at, updated_at, created_by)
         VALUES ($1, $2, $3, 'secret.md', 'Secret', '', 'secret', 0, $4, $4, $5)",
    )
    .bind(&chunk_id)
    .bind(&victim_vault)
    .bind(&source_id)
    .bind(now)
    .bind(&victim)
    .execute(db.get_pool())
    .await
    .expect("insert victim source");

    let state = Arc::new(AuthState { db });
    let app = sync_router(state.clone()).with_state(state.clone());
    let v = &victim_vault;

    let cases = vec![
        (Method::GET, format!("/vault/{v}")),
        (Method::POST, format!("/vault/{v}")),
        (Method::GET, format!("/vault/{v}/members")),
        (Method::POST, format!("/vault/{v}/members")),
        (Method::DELETE, format!("/vault/{v}/members")),
        (Method::PUT, format!("/vault/{v}/members/name")),
        (Method::POST, format!("/vault/{v}/members/invite")),
        (Method::GET, format!("/vault/{v}/navigation")),
        (Method::PUT, format!("/vault/{v}/navigation")),
        (
            Method::GET,
            format!("/vault/{v}/accounts/resolve-by-domain"),
        ),
        (Method::GET, format!("/vault/{v}/accounts/resolve-by-route")),
        (
            Method::GET,
            format!("/vault/{v}/accounts/{account_id}/updates"),
        ),
        (
            Method::GET,
            format!("/vault/{v}/accounts/{account_id}/shares"),
        ),
        (
            Method::POST,
            format!("/vault/{v}/accounts/{account_id}/shares"),
        ),
        (
            Method::DELETE,
            format!("/vault/{v}/accounts/{account_id}/shares"),
        ),
        (
            Method::GET,
            format!("/vault/{v}/sessions/{session_id}/shares"),
        ),
        (
            Method::POST,
            format!("/vault/{v}/sessions/{session_id}/shares"),
        ),
        (
            Method::DELETE,
            format!("/vault/{v}/sessions/{session_id}/shares"),
        ),
        (
            Method::GET,
            format!("/vault/{v}/sessions/{session_id}/speakers"),
        ),
        (
            Method::PUT,
            format!("/vault/{v}/sessions/{session_id}/speakers"),
        ),
        (
            Method::PUT,
            format!("/vault/{v}/sessions/{session_id}/speakers/people"),
        ),
        (
            Method::GET,
            format!("/vault/{v}/talk-tracks/{talk_track_id}/shares"),
        ),
        (
            Method::POST,
            format!("/vault/{v}/talk-tracks/{talk_track_id}/shares"),
        ),
        (
            Method::DELETE,
            format!("/vault/{v}/talk-tracks/{talk_track_id}/shares"),
        ),
        (Method::GET, format!("/vault/{v}/sources")),
        (Method::GET, format!("/vault/{v}/source/{source_id}/chunks")),
        (Method::PUT, format!("/vault/{v}/source/{source_id}")),
        (Method::DELETE, format!("/vault/{v}/source/{source_id}")),
        (Method::POST, format!("/vault/{v}/chunks/fetch")),
        (Method::POST, format!("/vault/{v}/search")),
        (Method::POST, format!("/vault/{v}/check")),
        (Method::POST, format!("/vault/{v}/delete")),
        (Method::POST, format!("/vault/{v}/restore")),
        (Method::GET, format!("/vault/{v}/sessions")),
        (Method::GET, format!("/catchup/vault/{v}")),
        (Method::GET, format!("/vault/{v}/terms")),
        (Method::POST, format!("/vault/{v}/vocabulary")),
        (Method::POST, format!("/vault/{v}/acronyms")),
        (Method::POST, format!("/vault/{v}/images/upload")),
        (Method::POST, format!("/vault/{v}/images/delete")),
        (Method::POST, format!("/vault/{v}/files/upload")),
        (Method::POST, format!("/vault/{v}/files/delete")),
    ];

    for (method, uri) in cases {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method.clone())
                    .uri(&uri)
                    .header("authorization", format!("Bearer test-token:{attacker}"))
                    .header("content-type", "application/json")
                    .body(Body::from("{}"))
                    .unwrap(),
            )
            .await
            .unwrap_or_else(|error| panic!("{method} {uri} failed in router: {error}"));
        assert_eq!(
            response.status(),
            StatusCode::FORBIDDEN,
            "{method} {uri} reached a handler for a substituted workspace-B ID"
        );
    }

    for (uri, body) in [
        ("/full", format!(r#"{{"vault_id":"{victim_vault}"}}"#)),
        (
            "/talk-tracks/push",
            format!(
                r#"{{"vault_id":"{victim_vault}","action":"update","id":"{talk_track_id}","data":{{"title":"Stolen","content":"Stolen","created_at":{now}}}}}"#
            ),
        ),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri(uri)
                    .header("authorization", format!("Bearer test-token:{attacker}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .expect("body-scoped cross-tenant request");
        assert_eq!(response.status(), StatusCode::FORBIDDEN, "POST {uri}");
    }

    // user-data is a multi-workspace batch rather than a path-scoped route. A
    // valid account ID and delete ID from workspace B must both be ignored.
    let substituted_user_data = format!(
        r#"{{"accounts":[{{"id":"{account_id}","name":"Stolen","vault_id":"{victim_vault}","assignees":[],"created_at":{now},"updated_at":{}}}],"account_notes":[],"deleted_account_ids":["{account_id}"]}}"#,
        now + 1
    );
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method(Method::POST)
                .uri("/user-data")
                .header("authorization", format!("Bearer test-token:{attacker}"))
                .header("content-type", "application/json")
                .body(Body::from(substituted_user_data))
                .unwrap(),
        )
        .await
        .expect("user-data substitution request");
    assert_eq!(response.status(), StatusCode::OK);
    let victim_account: (String, bool) =
        sqlx::query_as("SELECT name, deleted FROM vault_accounts WHERE id = $1 AND vault_id = $2")
            .bind(&account_id)
            .bind(&victim_vault)
            .fetch_one(state.db.get_pool())
            .await
            .expect("reload victim account");
    assert_eq!(victim_account, ("Victim account".to_string(), false));

    // Positive controls prove the scoped role and RLS context still permit the
    // same read/write mutation types inside workspace A.
    for (method, uri, body) in [
        (
            Method::GET,
            format!("/vault/{attacker_vault}?since=0"),
            "".to_string(),
        ),
        (
            Method::POST,
            format!("/vault/{attacker_vault}"),
            r#"{"chunks":[]}"#.to_string(),
        ),
        (
            Method::POST,
            "/full".to_string(),
            format!(r#"{{"vault_id":"{attacker_vault}"}}"#),
        ),
        (
            Method::GET,
            "/user-data?since=0".to_string(),
            "".to_string(),
        ),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .method(method.clone())
                    .uri(&uri)
                    .header("authorization", format!("Bearer test-token:{attacker}"))
                    .header("content-type", "application/json")
                    .body(Body::from(body))
                    .unwrap(),
            )
            .await
            .unwrap_or_else(|error| panic!("authorized {method} {uri} failed: {error}"));
        assert_eq!(
            response.status(),
            StatusCode::OK,
            "authorized {method} {uri} failed under the RLS runtime role"
        );
    }
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing to a disposable PostgreSQL database"]
async fn speaker_assignments_persist_and_follow_meeting_permissions() {
    use axum::body::to_bytes;
    use serde_json::{json, Value};

    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");
    let db = Arc::new(CloudDB::new(&require_database_url()).await.unwrap());
    let owner = format!("owner-{}@example.com", Uuid::new_v4());
    let member = format!("member-{}@example.com", Uuid::new_v4());
    let vault = format!("vault-{}", Uuid::new_v4());
    let session = Uuid::new_v4().to_string();
    let account = Uuid::new_v4().to_string();
    create_user_and_vault(&db, &owner, &vault).await;
    db.upsert_user_on_login(&member, "Taylor Lee", None, "test")
        .await
        .unwrap();
    db.add_vault_member(&vault, &member, true, false)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO vault_accounts (id, owner_email, vault_id, name, created_at, updated_at)
         VALUES ($1, $2, $3, 'Speaker test account', 1, 1)",
    )
    .bind(&account)
    .bind(&owner)
    .bind(&vault)
    .execute(db.get_pool())
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO vault_sessions (id, owner_email, vault_id, created_at, updated_at, account_id)
         VALUES ($1, $2, $3, 1, 1, $4)",
    )
    .bind(&session)
    .bind(&owner)
    .bind(&vault)
    .bind(&account)
    .execute(db.get_pool())
    .await
    .unwrap();

    let state = Arc::new(AuthState { db: db.clone() });
    let app = sync_router(state.clone()).with_state(state);
    let path = format!("/vault/{vault}/sessions/{session}/speakers");
    let request = |email: &str, change: Option<Value>| {
        let is_contact = change.as_ref().is_some_and(|change| {
            change["personId"].is_string() || change["newPerson"].is_object()
        });
        app.clone().oneshot(
            Request::builder()
                .method(if change.is_some() {
                    Method::PUT
                } else {
                    Method::GET
                })
                .uri(if is_contact {
                    format!("{path}/people")
                } else {
                    path.clone()
                })
                .header("authorization", format!("Bearer test-token:{email}"))
                .header("content-type", "application/json")
                .body(change.map_or_else(Body::empty, |value| Body::from(value.to_string())))
                .unwrap(),
        )
    };
    let set_speaker = json!({"speakerLabel": " Speaker A ", "userEmail": member});
    let clear_speaker = json!({"speakerLabel": "Speaker A", "userEmail": null});

    assert_eq!(
        request(&member, None).await.unwrap().status(),
        StatusCode::NOT_FOUND
    );
    let invalid = json!({"speakerLabel": "Speaker A", "userEmail": "outsider@example.com"});
    assert_eq!(
        request(&owner, Some(invalid)).await.unwrap().status(),
        StatusCode::BAD_REQUEST
    );
    let saved = request(&owner, Some(set_speaker)).await.unwrap();
    assert_eq!(saved.status(), StatusCode::OK);
    let assignment: Value =
        serde_json::from_slice(&to_bytes(saved.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        assignment,
        json!({"speakerLabel": "speaker a", "userEmail": member, "userName": "Taylor Lee"})
    );

    db.grant_session_share(&session, &vault, &member, &owner)
        .await
        .unwrap();
    let shared = request(&member, None).await.unwrap();
    assert_eq!(shared.status(), StatusCode::OK);
    let shared: Value =
        serde_json::from_slice(&to_bytes(shared.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        shared,
        json!({"canEdit": false, "supportsAccountPeople": true, "assignments": [assignment]})
    );
    assert_eq!(
        request(&member, Some(clear_speaker.clone()))
            .await
            .unwrap()
            .status(),
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        request(&owner, Some(clear_speaker)).await.unwrap().status(),
        StatusCode::OK
    );

    let cleared = request(&owner, None).await.unwrap();
    assert_eq!(cleared.status(), StatusCode::OK);
    let cleared: Value =
        serde_json::from_slice(&to_bytes(cleared.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(
        cleared,
        json!({"canEdit": true, "supportsAccountPeople": true, "assignments": []})
    );

    let person_id = Uuid::new_v4().to_string();
    let create = json!({
        "speakerLabel": "Speaker A", "accountId": account,
        "newPerson": { "id": person_id, "name": "Morgan Flores", "email": null },
    });
    for _ in 0..2 {
        let response = request(&owner, Some(create.clone())).await.unwrap();
        let status = response.status();
        let body: Value =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await.unwrap()).unwrap();
        assert_eq!(status, StatusCode::OK, "{body}");
        assert_eq!(body["personId"], person_id);
        assert_eq!(body["userName"], "Morgan Flores");
        assert_eq!(body["userEmail"], "");
        assert_eq!(
            body["peopleSnapshot"]["account_people"][0]["account_id"],
            account
        );
    }
    let links: i64 = sqlx::query_scalar("SELECT count(*) FROM vault_account_people WHERE vault_id = $1 AND account_id = $2 AND NOT deleted")
        .bind(&vault).bind(&account).fetch_one(db.get_pool()).await.unwrap();
    assert_eq!(links, 1);
    let select = json!({"speakerLabel": "Speaker B", "accountId": account, "personId": person_id});
    assert_eq!(
        request(&owner, Some(select)).await.unwrap().status(),
        StatusCode::OK
    );
    let wrong_account =
        json!({"speakerLabel": "Speaker C", "accountId": "wrong-account", "personId": person_id});
    assert_eq!(
        request(&owner, Some(wrong_account)).await.unwrap().status(),
        StatusCode::CONFLICT
    );

    use ida_server::people::{IdentityChange, IdentityQuery, PersonIdentity};
    let identity = db
        .inspect_person_identity(&IdentityQuery {
            vault_id: vault.clone(),
            person_id: person_id.clone(),
            source_person_id: None,
        })
        .await
        .unwrap();
    let email = "morgan@example.net";
    let updated = db
        .change_person_identity(
            &IdentityChange {
                vault_id: vault,
                person_id: person_id.clone(),
                action: "add_email".into(),
                email: Some(email.into()),
                previous_email: None,
                name: None,
                title: None,
                source_person_id: None,
                expected_revision: identity.revision,
                resolutions: Default::default(),
            },
            &owner,
        )
        .await
        .unwrap();
    assert_eq!(updated.people[0].id, person_id);
    assert_eq!(updated.people[0].canonical_email, email);
    let emails: PersonIdentity =
        serde_json::from_str(updated.people[0].person_identity.as_deref().unwrap()).unwrap();
    assert_eq!(emails.emails.len(), 1);
    assert_eq!(emails.emails[0].email, email);
}
