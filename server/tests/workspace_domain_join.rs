use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use ida_server::{auth::AuthState, db::CloudDB, sync::sync_router};
use serde_json::{json, Value};
use std::sync::Arc;
use tower::ServiceExt;
use uuid::Uuid;

async fn signed_in_user(db: &CloudDB, email: &str) -> String {
    db.upsert_user_on_login(email, "Test teammate", None, "google")
        .await
        .unwrap();
    let token = Uuid::new_v4().to_string();
    db.create_web_session(
        &token,
        email,
        None,
        None,
        None,
        chrono::Utc::now().timestamp() + 600,
    )
    .await
    .unwrap();
    token
}

async fn request(
    app: &Router,
    method: Method,
    path: &str,
    token: &str,
    body: Value,
    status: StatusCode,
) -> Value {
    let req = Request::builder()
        .method(method)
        .uri(path)
        .header("cookie", format!("ida_session={token}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let response = app.clone().oneshot(req).await.unwrap();
    let actual = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await.unwrap();
    assert_eq!(
        actual,
        status,
        "{path}: {}",
        String::from_utf8_lossy(&bytes)
    );
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn admin_controls_domain_join_for_only_one_workspace() {
    let db = Arc::new(
        CloudDB::new(&std::env::var("IDA_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap(),
    );
    let id = Uuid::new_v4().to_string();
    let sibling = Uuid::new_v4().to_string();
    let slug = format!("domain-team-{id}");
    let domain = format!("{id}.example.test");
    let owner = format!("owner@{domain}");
    let admin = format!("admin@{domain}");
    let member = format!("new@{domain}");
    let admin_token = signed_in_user(&db, &admin).await;
    let new_user = signed_in_user(&db, &member).await;
    let outsider = signed_in_user(&db, &format!("new@other.{domain}")).await;
    signed_in_user(&db, &owner).await;
    for (workspace, name) in [(&id, &slug), (&sibling, &sibling)] {
        db.register_vault(
            workspace,
            name,
            Some(name),
            None,
            &owner,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    }
    db.add_vault_member(&id, &admin, true, true).await.unwrap();
    let state = Arc::new(AuthState { db: db.clone() });
    let app = sync_router(state.clone()).with_state(state);
    let setting = format!("/vault/{id}/domain-join");
    let resolve = format!("/vault/by-slug/{slug}");
    let join = format!("{resolve}/join");
    let get = |token, path| request(&app, Method::GET, path, token, Value::Null, StatusCode::OK);
    let post = |token, path, status| request(&app, Method::POST, path, token, Value::Null, status);
    let put = |token, access, status| {
        request(
            &app,
            Method::PUT,
            &setting,
            token,
            json!({"access":access}),
            status,
        )
    };

    assert_eq!(
        get(&admin_token, &setting).await,
        json!({"access":"off","slug":slug,"domain":domain})
    );
    assert!(get(&new_user, "/vaults").await["vaults"]
        .as_array()
        .unwrap()
        .is_empty());
    post(&new_user, &join, StatusCode::FORBIDDEN).await;
    put(&admin_token, "read", StatusCode::OK).await;
    request(
        &app,
        Method::GET,
        &resolve,
        &new_user,
        Value::Null,
        StatusCode::FORBIDDEN,
    )
    .await;
    post(&outsider, &join, StatusCode::FORBIDDEN).await;
    let sibling_join = format!("/vault/by-slug/{sibling}/join");
    post(&new_user, &sibling_join, StatusCode::FORBIDDEN).await;

    request(
        &app,
        Method::PUT,
        &format!("/vault/{sibling}/domain-join"),
        &admin_token,
        json!({"access": "write"}),
        StatusCode::FORBIDDEN,
    )
    .await;

    let (first, retry) = tokio::join!(
        post(&new_user, &join, StatusCode::OK),
        post(&new_user, &join, StatusCode::OK)
    );
    for result in [first, retry] {
        assert_eq!(result["vault_id"], id);
        assert_eq!(result["permission"], "read");
    }
    assert_eq!(get(&new_user, &resolve).await["permission"], "read");
    assert_eq!(
        get(&new_user, "/vaults").await["vaults"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    put(&new_user, "write", StatusCode::FORBIDDEN).await;

    put(&admin_token, "write", StatusCode::OK).await;
    assert_eq!(
        post(&new_user, &join, StatusCode::OK).await["permission"],
        "read"
    );
    let second_user = signed_in_user(&db, &format!("second@{domain}")).await;
    assert_eq!(
        post(&second_user, &join, StatusCode::OK).await["permission"],
        "write"
    );
    put(&second_user, "off", StatusCode::FORBIDDEN).await;
    put(&admin_token, "off", StatusCode::OK).await;
    let late_user = signed_in_user(&db, &format!("late@{domain}")).await;
    post(&late_user, &join, StatusCode::FORBIDDEN).await;
    assert_eq!(get(&second_user, &resolve).await["permission"], "write");

    put(&admin_token, "read", StatusCode::OK).await;
    sqlx::query("UPDATE vaults SET deleted_at = $2 WHERE vault_id = $1")
        .bind(&id)
        .bind(chrono::Utc::now().timestamp())
        .execute(db.get_pool())
        .await
        .unwrap();
    post(&late_user, &join, StatusCode::NOT_FOUND).await;
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn domain_editor_can_create_and_edit_accounts_after_org_read_discovery() {
    let db = Arc::new(
        CloudDB::new(&std::env::var("IDA_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap(),
    );
    let id = Uuid::new_v4().to_string();
    let domain = format!("{id}.example.test");
    let owner = format!("owner@{domain}");
    let owner_token = signed_in_user(&db, &owner).await;
    db.create_organization(&id, "Test organization")
        .await
        .unwrap();
    db.add_organization_domain(&domain, &id, false, true)
        .await
        .unwrap();
    db.register_vault(
        &id,
        "Test workspace",
        Some(&id),
        None,
        &owner,
        Some(&id),
        None,
        None,
        None,
    )
    .await
    .unwrap();
    let state = Arc::new(AuthState { db: db.clone() });
    let app = sync_router(state.clone()).with_state(state);
    request(
        &app,
        Method::PUT,
        &format!("/vault/{id}/domain-join"),
        &owner_token,
        json!({"access":"write"}),
        StatusCode::OK,
    )
    .await;

    let editor_email = format!("editor@{domain}");
    let editor = signed_in_user(&db, &editor_email).await;
    let listed = request(
        &app,
        Method::GET,
        "/vaults",
        &editor,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    let visible = listed["vaults"]
        .as_array()
        .unwrap()
        .iter()
        .find(|v| v["vault_id"] == id)
        .unwrap();
    assert_eq!(visible["permission"], "read");
    assert_eq!(visible["can_join_by_domain"], true);
    let joined = request(
        &app,
        Method::POST,
        &format!("/vault/by-slug/{id}/join"),
        &editor,
        Value::Null,
        StatusCode::OK,
    )
    .await;
    assert_eq!(joined["permission"], "write");
    assert_eq!(joined["can_join_by_domain"], false);

    let existing = Uuid::new_v4().to_string();
    let new_account = Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp();
    let record = |key: &str, name: &str, updated: i64| {
        json!({
            "id": key, "vault_id": id, "name": name, "created_at": now, "updated_at": updated
        })
    };
    let push = |token, accounts: Value| {
        request(
            &app,
            Method::POST,
            "/user-data",
            token,
            json!({"accounts":accounts, "account_notes":[]}),
            StatusCode::OK,
        )
    };
    assert_eq!(
        push(&owner_token, json!([record(&existing, "Original", now)])).await["accounts_synced"],
        1
    );
    assert_eq!(
        push(
            &editor,
            json!([
                record(&existing, "Edited by teammate", now + 1),
                record(&new_account, "Created by teammate", now + 1)
            ])
        )
        .await["accounts_synced"],
        2
    );
    let rows: Vec<(String, String)> = sqlx::query_as(
        "SELECT name, owner_email FROM vault_accounts WHERE vault_id = $1 AND NOT deleted ORDER BY name",
    ).bind(&id).fetch_all(db.get_pool()).await.unwrap();
    assert_eq!(
        rows,
        vec![
            ("Created by teammate".to_string(), editor_email),
            ("Edited by teammate".to_string(), owner),
        ]
    );
}
