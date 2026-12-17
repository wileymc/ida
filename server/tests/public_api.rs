//! Run only against an explicitly selected disposable PostgreSQL database.
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use ida_server::{auth::AuthState, db::CloudDB, public_api};
use serde_json::{json, Value};
use std::sync::Arc;
use tower::ServiceExt;

async fn call(
    app: &Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Value,
) -> (StatusCode, Value) {
    let mut req = Request::builder()
        .method(method)
        .uri(format!("/api/v1{path}"));
    if let Some(token) = token {
        req = req.header("authorization", format!("Bearer {token}"));
    }
    let req = req
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap();
    let res = app.clone().oneshot(req).await.unwrap();
    let status = res.status();
    assert!(res.headers().contains_key("x-request-id"));
    let bytes = to_bytes(res.into_body(), 20 * 1024 * 1024).await.unwrap();
    (
        status,
        serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| panic!("Not JSON: {}", String::from_utf8_lossy(&bytes))),
    )
}
async fn ok(app: &Router, method: &str, path: &str, token: &str, body: Value) -> Value {
    let (status, value) = call(app, method, path, Some(token), body).await;
    assert!(status.is_success(), "{method} {path}: {status} {value}");
    value
}

async fn assert_note_sync(
    db: &CloudDB,
    listener: &mut sqlx::postgres::PgListener,
    email: &str,
    note: &Value,
    after: i64,
) -> i64 {
    let id = note["id"].as_str().unwrap();
    let row: Option<(i64, String)> = sqlx::query_as(
        "SELECT server_seq, message FROM realtime_mutations_log
         WHERE email=$1 AND server_seq>$2 AND message::jsonb->>'id'=$3
         ORDER BY server_seq DESC LIMIT 1",
    )
    .bind(email)
    .bind(after)
    .bind(id)
    .fetch_optional(db.get_pool())
    .await
    .unwrap();
    let (seq, message) = row.expect("saved account note must be logged for incremental sync");
    let message: ida_sync::SyncMessage = serde_json::from_str(&message).unwrap();
    let ida_sync::SyncMessage::AccountNote(mutation) = message else {
        panic!("expected an account note mutation");
    };
    let data = serde_json::to_value(mutation.data.unwrap()).unwrap();
    for field in [
        "account_id",
        "title",
        "content",
        "crdt_state",
        "created_at",
        "updated_at",
    ] {
        assert_eq!(
            data[field], note[field],
            "broadcast must use canonical {field}"
        );
    }
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let notification = listener.recv().await.unwrap();
            let payload: Value = serde_json::from_str(notification.payload()).unwrap();
            if payload["email"] != email {
                continue;
            }
            let notified_seq = payload["server_seq"].as_i64().or_else(|| {
                let message: Value = serde_json::from_str(payload["message"].as_str()?).ok()?;
                message["server_seq"].as_i64()
            });
            if notified_seq == Some(seq) {
                break;
            }
        }
    })
    .await
    .expect("saved account note must notify connected clients");
    seq
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn account_note_http_writes_publish_canonical_sync_state() {
    let url = std::env::var("IDA_TEST_DATABASE_URL").expect("Choose a disposable test database");
    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");
    let db = Arc::new(CloudDB::new(&url).await.unwrap());
    let state = Arc::new(AuthState { db: db.clone() });
    let app = Router::new()
        .nest("/api/v1", public_api::router(state.clone()))
        .nest("/api/sync", ida_server::sync::sync_router(state.clone()))
        .with_state(state);
    let email = format!("note-sync-{}@example.test", uuid::Uuid::new_v4());
    let token = format!("test-token:{email}");
    let workspace = ok(
        &app,
        "POST",
        "/workspaces",
        &token,
        json!({"name":"Note sync"}),
    )
    .await;
    let prefix = format!(
        "/workspaces/{}",
        workspace["data"]["vault_id"].as_str().unwrap()
    );
    let account = ok(
        &app,
        "POST",
        &format!("{prefix}/accounts"),
        &token,
        json!({"name":"Demo"}),
    )
    .await;
    let mut listener = db.create_realtime_listener().await.unwrap();

    let created = ok(
        &app,
        "POST",
        &format!("{prefix}/account-notes"),
        &token,
        json!({"account_id":account["data"]["id"],"title":"Original","text":"Initial note"}),
    )
    .await;
    let first_seq = assert_note_sync(&db, &mut listener, &email, &created["data"], 0).await;
    let id = created["data"]["id"].as_str().unwrap();

    let edited = ok(
        &app,
        "PATCH",
        &format!("{prefix}/account-notes/{id}"),
        &token,
        json!({"text":"Edited note"}),
    )
    .await;
    assert_eq!(edited["data"]["title"], "Original");
    assert!(edited["data"]["content"]
        .as_str()
        .unwrap()
        .contains("Edited note"));
    let edited_seq = assert_note_sync(&db, &mut listener, &email, &edited["data"], first_seq).await;

    let appended = ok(
        &app,
        "POST",
        &format!("{prefix}/account-notes/{id}/append"),
        &token,
        json!({"text":"New pricing answers","expected_updated_at":edited["data"]["updated_at"]}),
    )
    .await;
    assert_eq!(appended["data"]["title"], "Original");
    let content: Value =
        serde_json::from_str(appended["data"]["content"].as_str().unwrap()).unwrap();
    assert_eq!(
        content["root"]["children"][0]["children"][0]["text"],
        "Edited note"
    );
    assert_eq!(
        content["root"]["children"][2]["children"][0]["text"],
        "New pricing answers"
    );
    let appended_seq =
        assert_note_sync(&db, &mut listener, &email, &appended["data"], edited_seq).await;
    let rich = json!({"root":{"type":"root","version":1,"children":[
        {"type":"heading","tag":"h2","version":1,"children":[
            {"type":"text","text":"Trial plan","format":1,"version":1}
        ]}
    ]}})
    .to_string();
    let appended = ok(
        &app,
        "POST",
        &format!("{prefix}/account-notes/{id}/append"),
        &token,
        json!({"content":rich,"expected_updated_at":appended["data"]["updated_at"]}),
    )
    .await;
    let rich_content: Value =
        serde_json::from_str(appended["data"]["content"].as_str().unwrap()).unwrap();
    let original_children = content["root"]["children"].as_array().unwrap();
    let saved_children = rich_content["root"]["children"].as_array().unwrap();
    assert_eq!(
        &saved_children[..original_children.len()],
        original_children
    );
    assert_eq!(saved_children.last().unwrap()["tag"], "h2");
    let appended_seq =
        assert_note_sync(&db, &mut listener, &email, &appended["data"], appended_seq).await;
    let (status, _) = call(
        &app,
        "POST",
        &format!("{prefix}/account-notes/{id}/append"),
        Some(&token),
        json!({"text":"Must not be written","expected_updated_at":edited["data"]["updated_at"]}),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT);

    // An offline client's older snapshot must never be broadcast as the saved state.
    // The app's replication protocol stays available outside the public API.
    let response = app.clone().oneshot(
        Request::builder()
            .method("POST")
            .uri("/api/sync/user-data")
            .header("authorization", format!("Bearer {token}"))
            .header("content-type", "application/json")
            .body(Body::from(json!({"accounts":[],"account_notes":[created["data"]],"device_id":"offline-device"}).to_string()))
            .unwrap(),
    ).await.unwrap();
    assert!(response.status().is_success());
    let after_replay = ok(
        &app,
        "GET",
        &format!("{prefix}/account-notes/{id}"),
        &token,
        Value::Null,
    )
    .await;
    assert_eq!(after_replay["data"]["content"], appended["data"]["content"]);
    assert_note_sync(
        &db,
        &mut listener,
        &email,
        &after_replay["data"],
        appended_seq,
    )
    .await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn public_api_agent_workflow_and_permissions() {
    let url = std::env::var("IDA_TEST_DATABASE_URL")
        .expect("Choose a disposable test database; no DATABASE_URL fallback");
    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");
    let db = Arc::new(CloudDB::new(&url).await.unwrap());
    let state = Arc::new(AuthState { db: db.clone() });
    let app = Router::new()
        .nest("/api/v1", public_api::router(state.clone()))
        .with_state(state.clone());
    let application = Router::new()
        .nest("/api/sync", ida_server::sync::sync_router(state.clone()))
        .nest("/api/admin", ida_server::admin::admin_router())
        .nest("/api/admin/bugs", ida_server::bugs::bug_admin_router())
        .nest("/api/email", ida_server::email::email_router())
        .nest(
            "/api/subscription",
            ida_server::subscription::subscription_router(),
        )
        .nest("/api/auth", ida_server::oauth::auth_router())
        .merge(ida_server::gong::gong_router())
        .with_state(state);
    let email = format!("api-{}@example.test", uuid::Uuid::new_v4());
    let google = format!("test-token:{email}");
    let (status, spec) = call(&app, "GET", "/openapi.json", None, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(spec["openapi"], "3.1.0");
    let capabilities = call(&app, "GET", "/capabilities", None, Value::Null)
        .await
        .1;
    let product = capabilities["product_operations"].as_array().unwrap();
    assert_eq!(product.len(), 22);
    for operation in product {
        let method = operation["method"].as_str().unwrap();
        let path = operation["path"]
            .as_str()
            .unwrap()
            .strip_prefix("/api/v1")
            .unwrap();
        assert!(spec["paths"][path][method.to_lowercase()].is_object());
        // Every advertised operation really exists and requires authentication.
        let resolved = path.replace("{event_id}", "example");
        assert_eq!(
            call(&app, method, &resolved, None, Value::Null).await.0,
            StatusCode::UNAUTHORIZED,
            "{method} {resolved}"
        );
    }
    // These must be unmounted, not merely hidden in documentation or scope-gated.
    for (method, path) in [
        ("GET", "/sync/user-data"),
        ("POST", "/sync/user-data"),
        ("POST", "/sync/full"),
        ("GET", "/sync/catchup/all"),
        ("GET", "/sync/vault/example/members"),
        ("POST", "/sync/vault/example/files/upload"),
        ("GET", "/admin/users"),
        ("GET", "/admin/bugs"),
        ("GET", "/email/admin/payment-campaign"),
        ("PUT", "/email/admin/payment-campaign"),
        ("POST", "/email/admin/payment-campaign/test"),
        ("POST", "/email/admin/payment-campaign/launch"),
        ("POST", "/email/send-beta-invite"),
        ("POST", "/email/send-download-link"),
        ("GET", "/email/marketing/unsubscribe/example"),
        ("POST", "/email/marketing/unsubscribe/example"),
        ("POST", "/billing/subscription/checkout"),
        ("GET", "/billing/subscription/checkout/confirm"),
        ("POST", "/billing/subscription/portal"),
        ("POST", "/google/calendar/auto-link"),
        ("POST", "/google/calendar/watch"),
        ("GET", "/integrations/gong/oauth/callback"),
    ] {
        assert_eq!(
            call(&app, method, path, None, Value::Null).await.0,
            StatusCode::NOT_FOUND,
            "{method} {path}"
        );
        let application_path = if let Some(suffix) = path.strip_prefix("/billing/subscription") {
            format!("/api/subscription/subscription{suffix}")
        } else if let Some(suffix) = path.strip_prefix("/google") {
            format!("/api/auth{suffix}")
        } else {
            format!("/api{path}")
        };
        // OPTIONS checks route existence without executing sends, payments,
        // provider calls, or other application mutations.
        let response = application
            .clone()
            .oneshot(
                Request::builder()
                    .method("OPTIONS")
                    .uri(&application_path)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert!(
            matches!(
                response.status(),
                StatusCode::METHOD_NOT_ALLOWED | StatusCode::UNAUTHORIZED
            ),
            "Application route removed: {application_path}: {}",
            response.status()
        );
    }
    assert_eq!(
        call(&app, "GET", "/workspaces", None, Value::Null).await.0,
        StatusCode::UNAUTHORIZED
    );
    // Every documented protected path must resolve to an actual protected route.
    for (path, methods) in spec["paths"].as_object().unwrap() {
        for (method, operation) in methods.as_object().unwrap() {
            if operation["security"] == json!([]) {
                continue;
            }
            let mut probe = path.clone();
            while let Some(start) = probe.find('{') {
                let end = probe[start..].find('}').unwrap() + start;
                probe.replace_range(start..=end, "missing");
            }
            let (status, _) = call(&app, &method.to_uppercase(), &probe, None, Value::Null).await;
            assert_eq!(
                status,
                StatusCode::UNAUTHORIZED,
                "Documented route is missing or unprotected: {method} {probe}"
            );
        }
    }
    let grant = ok(
        &app,
        "POST",
        "/tokens",
        &google,
        json!({"name":"Integration test"}),
    )
    .await;
    // Device sign-in binds a one-time CSRF token to both the user and grant.
    let device = call(
        &app,
        "POST",
        "/auth/device",
        None,
        json!({"name":"Browser CLI"}),
    )
    .await
    .1;
    let user_code = device["user_code"].as_str().unwrap();
    let (pending, pending_value) = call(
        &app,
        "POST",
        "/auth/device/poll",
        None,
        json!({"device_code":device["device_code"]}),
    )
    .await;
    assert_eq!(pending, StatusCode::BAD_REQUEST);
    assert_eq!(pending_value["error"]["code"], "authorization_pending");
    let req = Request::builder()
        .uri(format!("/api/v1/auth/device/approve?user_code={user_code}"))
        .header("authorization", format!("Bearer {google}"))
        .body(Body::empty())
        .unwrap();
    let page = app.clone().oneshot(req).await.unwrap();
    assert_eq!(page.status(), StatusCode::OK);
    let html =
        String::from_utf8(to_bytes(page.into_body(), 100000).await.unwrap().to_vec()).unwrap();
    let csrf = html
        .split("name=\"csrf\" value=\"")
        .nth(1)
        .unwrap()
        .split('"')
        .next()
        .unwrap();
    for (submitted, expected) in [("forged", StatusCode::FORBIDDEN), (csrf, StatusCode::OK)] {
        let req = Request::builder()
            .method("POST")
            .uri("/api/v1/auth/device/approve")
            .header("authorization", format!("Bearer {google}"))
            .header("content-type", "application/x-www-form-urlencoded")
            .body(Body::from(format!(
                "user_code={user_code}&csrf={submitted}"
            )))
            .unwrap();
        assert_eq!(app.clone().oneshot(req).await.unwrap().status(), expected);
    }
    sqlx::query("UPDATE api_device_grants SET last_poll_at=0 WHERE user_code=$1")
        .bind(user_code)
        .execute(db.get_pool())
        .await
        .unwrap();
    let (issued, device_token) = call(
        &app,
        "POST",
        "/auth/device/poll",
        None,
        json!({"device_code":device["device_code"]}),
    )
    .await;
    assert_eq!(issued, StatusCode::OK);
    ok(
        &app,
        "GET",
        "/me",
        device_token["data"]["token"].as_str().unwrap(),
        Value::Null,
    )
    .await;
    assert_eq!(
        call(
            &app,
            "POST",
            "/auth/device/poll",
            None,
            json!({"device_code":device["device_code"]})
        )
        .await
        .1["error"]["code"],
        "expired_token"
    );
    let token = grant["data"]["token"].as_str().unwrap();
    let token_id = grant["data"]["id"].as_str().unwrap();
    let stored: String = sqlx::query_scalar("SELECT token_hash FROM api_tokens WHERE id=$1")
        .bind(token_id)
        .fetch_one(db.get_pool())
        .await
        .unwrap();
    assert_ne!(stored, token);
    assert!(!stored.starts_with("ida_pat_"));
    assert_eq!(
        call(
            &app,
            "POST",
            "/tokens",
            Some(token),
            json!({"name":"Escalation"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(&app, "GET", "/admin/users", Some(token), Value::Null)
            .await
            .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(
            &app,
            "GET",
            "/google/calendar/upcoming",
            Some(token),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let w = ok(
        &app,
        "POST",
        "/workspaces",
        token,
        json!({"name":"Agent workspace"}),
    )
    .await;
    let workspace = w["data"]["vault_id"].as_str().unwrap();
    let prefix = format!("/workspaces/{workspace}");
    // Exercise the compiled Rust CLI over real HTTP, not a mocked client.
    if let Ok(binary) = std::env::var("IDA_TEST_CLI") {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let live = app.clone();
        let server = tokio::spawn(async move {
            axum::serve(listener, live).await.unwrap();
        });
        let config = tempfile::tempdir().unwrap();
        let invoke = |args: &[&str]| {
            let output = std::process::Command::new(&binary)
                .env("IDA_API_TOKEN", token)
                .env("IDA_API_URL", format!("http://{address}"))
                .env("IDA_WORKSPACE", workspace)
                .env("IDA_CONFIG", config.path().join("config.json"))
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "CLI {:?}: {}",
                args,
                String::from_utf8_lossy(&output.stderr)
            );
            serde_json::from_slice::<Value>(&output.stdout).unwrap()
        };
        let who = invoke(&["whoami"]);
        assert_eq!(who["email"], email);
        let cli_task = invoke(&["tasks", "create", "--body", r#"{"title":"CLI end-to-end"}"#]);
        let cli_id = cli_task["data"]["id"].as_str().unwrap();
        assert_eq!(
            invoke(&["tasks", "update", cli_id, "--body", r#"{"completed":true}"#])["data"]
                ["completed"],
            true
        );
        assert_eq!(
            invoke(&["tasks", "list", "--all", "--limit", "1"])["data"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let second = invoke(&["tasks", "create", "--body", r#"{"title":"Second page"}"#]);
        assert_eq!(
            invoke(&["tasks", "list", "--all", "--limit", "1"])["data"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        invoke(&[
            "tasks",
            "delete",
            second["data"]["id"].as_str().unwrap(),
            "--yes",
        ]);
        invoke(&["tasks", "delete", cli_id, "--yes"]);
        let failure = std::process::Command::new(&binary)
            .env("IDA_API_TOKEN", token)
            .env("IDA_API_URL", format!("http://{address}"))
            .env("IDA_CONFIG", config.path().join("config.json"))
            .args(["request", "GET", "missing"])
            .output()
            .unwrap();
        assert_eq!(failure.status.code(), Some(5));
        assert_eq!(
            serde_json::from_slice::<Value>(&failure.stderr).unwrap()["error"]["code"],
            "not_found"
        );
        invoke(&["schema"]);
        server.abort();
    }
    // A token's workspace access is live, and shared-workspace membership does
    // not make another member's private meeting or its contacts visible.
    let colleague_email = format!("colleague-{}@example.test", uuid::Uuid::new_v4());
    let colleague_google = format!("test-token:{colleague_email}");
    let colleague = ok(
        &app,
        "POST",
        "/tokens",
        &colleague_google,
        json!({"name":"Colleague"}),
    )
    .await;
    let colleague_token = colleague["data"]["token"].as_str().unwrap();
    db.add_vault_member(workspace, &colleague_email, true, false)
        .await
        .unwrap();
    let private = ok(
        &app,
        "POST",
        &format!("{prefix}/sessions"),
        colleague_token,
        json!({"title":"Private meeting"}),
    )
    .await;
    let private_id = private["data"]["id"].as_str().unwrap();
    let contact = ok(
        &app,
        "POST",
        &format!("{prefix}/people"),
        colleague_token,
        json!({"canonical_email":"private@example.test"}),
    )
    .await;
    let private_person = contact["data"]["id"].as_str().unwrap();
    ok(
        &app,
        "POST",
        &format!("{prefix}/session-people"),
        colleague_token,
        json!({"session_id":private_id,"person_id":private_person}),
    )
    .await;
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{prefix}/sessions/{private_id}"),
            Some(token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{prefix}/people/{private_person}"),
            Some(token),
            Value::Null
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    db.remove_vault_member(workspace, &colleague_email)
        .await
        .unwrap();
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{prefix}/sessions/{private_id}"),
            Some(colleague_token),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    // Application sync operations are not part of the versioned API.
    for path in [
        format!("/sync/vault/{workspace}/members"),
        format!("/sync/vault/{workspace}/navigation"),
    ] {
        assert_eq!(
            call(&app, "GET", &path, Some(token), Value::Null).await.0,
            StatusCode::NOT_FOUND,
        );
    }
    let account = ok(
        &app,
        "POST",
        &format!("{prefix}/accounts"),
        token,
        json!({"name":"Acme","domain":"acme.example"}),
    )
    .await;
    let account_id = account["data"]["id"].as_str().unwrap();
    let patched = ok(
        &app,
        "PATCH",
        &format!("{prefix}/accounts/{account_id}"),
        token,
        json!({"stage":"won"}),
    )
    .await;
    assert_eq!(patched["data"]["domain"], "acme.example");
    assert_eq!(patched["data"]["stage"], "won");
    let session = ok(
        &app,
        "POST",
        &format!("{prefix}/sessions"),
        token,
        json!({"title":"Discovery","account_id":account_id}),
    )
    .await;
    let session_id = session["data"]["id"].as_str().unwrap();
    let person = ok(
        &app,
        "POST",
        &format!("{prefix}/people"),
        token,
        json!({"canonical_email":"buyer@acme.example","name":"Buyer"}),
    )
    .await;
    let person_id = person["data"]["id"].as_str().unwrap();
    let cases = [
        (
            "tasks",
            json!({"title":"Follow up","account_id":account_id}),
        ),
        (
            "account-notes",
            json!({"account_id":account_id,"text":"Account context"}),
        ),
        (
            "session-notes",
            json!({"session_id":session_id,"text":"Meeting context"}),
        ),
        (
            "comments",
            json!({"account_id":account_id,"content":"Ready for review"}),
        ),
        (
            "transcripts",
            json!({"session_id":session_id,"speaker":"Buyer","content":"Hello","timestamp":100}),
        ),
        (
            "resources",
            json!({"account_id":account_id,"title":"Website","url":"https://acme.example"}),
        ),
        (
            "talk-tracks",
            json!({"title":"Discovery","text":"Ask about goals"}),
        ),
        (
            "account-people",
            json!({"account_id":account_id,"person_id":person_id}),
        ),
        (
            "session-people",
            json!({"session_id":session_id,"person_id":person_id}),
        ),
    ];
    let mut created = Vec::new();
    for (resource, body) in cases {
        let record = ok(&app, "POST", &format!("{prefix}/{resource}"), token, body).await;
        let id = record["data"]["id"].as_str().unwrap().to_string();
        ok(
            &app,
            "GET",
            &format!("{prefix}/{resource}/{id}"),
            token,
            Value::Null,
        )
        .await;
        created.push((resource, id));
    }
    for (resource, id) in &created {
        let patch = match *resource {
            "tasks" => json!({"details":"Updated details"}),
            "account-notes" | "session-notes" | "talk-tracks" => {
                json!({"title":"Updated title","text":"Updated content"})
            }
            "comments" | "transcripts" => json!({"content":"Updated content"}),
            "resources" => json!({"title":"Updated title"}),
            "account-people" => json!({"override_role":"Champion"}),
            "session-people" => json!({"response_status":"accepted"}),
            _ => unreachable!(),
        };
        let updated = ok(
            &app,
            "PATCH",
            &format!("{prefix}/{resource}/{id}"),
            token,
            patch.clone(),
        )
        .await;
        for (key, value) in patch.as_object().unwrap() {
            if key == "text" {
                assert!(
                    updated["data"]["content"]
                        .as_str()
                        .unwrap()
                        .contains("Updated content"),
                    "{resource}: {}",
                    updated
                );
            } else {
                assert_eq!(&updated["data"][key], value, "{resource}: field {key}");
            }
        }
    }
    assert_eq!(
        ok(
            &app,
            "PATCH",
            &format!("{prefix}/people/{person_id}"),
            token,
            json!({"title":"Director"})
        )
        .await["data"]["title"],
        "Director"
    );
    let task = &created[0].1;
    let done = ok(
        &app,
        "PATCH",
        &format!("{prefix}/tasks/{task}"),
        token,
        json!({"completed":true}),
    )
    .await;
    assert_eq!(done["data"]["completed"], true);
    assert_eq!(done["data"]["status"], "done");
    let ui = db
        .with_workspace_context(
            &email,
            &[workspace.into()],
            db.get_full_sync_for_vault(workspace, &email, false),
        )
        .await
        .unwrap();
    assert_eq!(ui.accounts.len(), 1);
    assert_eq!(ui.account_tasks.len(), 1);
    assert!(ui.account_tasks[0].completed);
    assert_eq!(ui.people.len(), 1);
    let log_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM realtime_mutations_log WHERE email=$1")
            .bind(&email)
            .fetch_one(db.get_pool())
            .await
            .unwrap();
    assert!(log_count > 5, "CLI edits must enter UI catch-up log");
    let ro = ok(
        &app,
        "POST",
        "/tokens",
        &google,
        json!({"name":"Read-only","scopes":["read"]}),
    )
    .await;
    let read_token = ro["data"]["token"].as_str().unwrap();
    ok(
        &app,
        "GET",
        &format!("{prefix}/accounts"),
        read_token,
        Value::Null,
    )
    .await;
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("{prefix}/accounts"),
            Some(read_token),
            json!({"name":"No"})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    let outsider = format!("test-token:outsider-{}@example.test", uuid::Uuid::new_v4());
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{prefix}/accounts"),
            Some(&outsider),
            Value::Null
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        call(
            &app,
            "PATCH",
            &format!("{prefix}/accounts/{account_id}"),
            Some(token),
            json!({"vault_id":"other"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("{prefix}/tasks"),
            Some(token),
            json!({"title":"Invalid","account_id":"other-workspace-account"})
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        call(
            &app,
            "GET",
            &format!("{prefix}/accounts?limit=0"),
            Some(token),
            Value::Null
        )
        .await
        .0,
        StatusCode::BAD_REQUEST
    );
    for (resource, id) in created.into_iter().rev() {
        ok(
            &app,
            "DELETE",
            &format!("{prefix}/{resource}/{id}"),
            token,
            Value::Null,
        )
        .await;
    }
    ok(
        &app,
        "DELETE",
        &format!("{prefix}/people/{person_id}"),
        token,
        Value::Null,
    )
    .await;
    ok(
        &app,
        "DELETE",
        &format!("{prefix}/sessions/{session_id}"),
        token,
        Value::Null,
    )
    .await;
    ok(
        &app,
        "DELETE",
        &format!("{prefix}/accounts/{account_id}"),
        token,
        Value::Null,
    )
    .await;
    ok(
        &app,
        "DELETE",
        &format!("/tokens/{token_id}"),
        token,
        Value::Null,
    )
    .await;
    assert_eq!(
        call(&app, "GET", "/me", Some(token), Value::Null).await.0,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn account_comment_import_preserves_author_and_replays_atomically() {
    use sha2::{Digest, Sha256};

    let url = std::env::var("IDA_TEST_DATABASE_URL").expect("Choose a disposable test database");
    std::env::set_var("IDA_TEST_AUTH_BYPASS", "1");
    let db = Arc::new(CloudDB::new(&url).await.unwrap());
    let state = Arc::new(AuthState { db: db.clone() });
    let app = Router::new()
        .nest("/api/v1", public_api::router(state.clone()))
        .with_state(state);
    let suffix = uuid::Uuid::new_v4();
    let actor = format!("importer-{suffix}@example.test");
    let actor_google = format!("test-token:{actor}");
    let existing_author = format!("existing-author-{suffix}@example.test");
    let missing_author = format!("missing-author-{suffix}@example.test");
    let existing_google = format!("test-token:{existing_author}");
    ok(&app, "GET", "/me", &existing_google, Value::Null).await;
    let previous_user = db
        .get_user_by_email(&existing_author)
        .await
        .unwrap()
        .unwrap();

    let workspace = ok(
        &app,
        "POST",
        "/workspaces",
        &actor_google,
        json!({"name":"Comment imports"}),
    )
    .await;
    let workspace = workspace["data"]["vault_id"].as_str().unwrap();
    let other_workspace = ok(
        &app,
        "POST",
        "/workspaces",
        &actor_google,
        json!({"name":"Other workspace"}),
    )
    .await;
    let other_workspace = other_workspace["data"]["vault_id"].as_str().unwrap();
    let prefix = format!("/workspaces/{workspace}");
    let path = format!("{prefix}/comment-imports");
    let account = ok(
        &app,
        "POST",
        &format!("{prefix}/accounts"),
        &actor_google,
        json!({"name":"Import account"}),
    )
    .await;
    let account = account["data"]["id"].as_str().unwrap();
    async fn create_token(app: &Router, google: &str, scopes: &[&str]) -> String {
        ok(
            app,
            "POST",
            "/tokens",
            google,
            json!({"name":"Comment import test","scopes":scopes}),
        )
        .await["data"]["token"]
            .as_str()
            .unwrap()
            .to_owned()
    }
    let admin = create_token(&app, &actor_google, &["read", "write", "admin"]).await;
    let writer = create_token(&app, &actor_google, &["read", "write"]).await;
    db.add_vault_member(workspace, &existing_author, true, false)
        .await
        .unwrap();
    let non_admin = create_token(&app, &existing_google, &["read", "write", "admin"]).await;

    let import_body = |target_workspace: &str, event: &str, author: &str| {
        let key = format!(
            r#"["https://app.example.org", "{target_workspace}", "{account}", "account_intelligence", "001Example", "{event}"]"#
        );
        let digest = Sha256::digest(key);
        let mut bytes = [0; 16];
        bytes[..4].copy_from_slice(b"ai2i");
        bytes[4..].copy_from_slice(&digest[..12]);
        bytes[6] = (bytes[6] & 0x0f) | 0x80;
        bytes[8] = (bytes[8] & 0x3f) | 0x80;
        json!({
            "id": uuid::Uuid::from_bytes(bytes).to_string(),
            "account_id": account, "source_account_id":"001Example", "source_event_id":event,
            "source_date":"2026-08-18T07:23:09.9999999-06:00", "author_email":author,
            "content":"  Original text\nhttps://example.test/details  "
        })
    };
    let body = import_body(workspace, "original-event", &missing_author);
    for token in [&actor_google, &writer, &non_admin] {
        assert_eq!(
            call(&app, "POST", &path, Some(token), body.clone()).await.0,
            StatusCode::FORBIDDEN
        );
    }
    assert_eq!(
        call(
            &app,
            "POST",
            &format!("/workspaces/{other_workspace}/comment-imports"),
            Some(&admin),
            import_body(other_workspace, "original-event", &missing_author)
        )
        .await
        .0,
        StatusCode::NOT_FOUND
    );
    assert!(db
        .get_user_by_email(&missing_author)
        .await
        .unwrap()
        .is_none());
    let ordinary_comments = format!("{prefix}/comments");
    for ordinary in [
        json!({"account_id":account,"content":"Forged author","author_email":missing_author}),
        json!({"id":body["id"],"account_id":account,"content":"Reserved ID"}),
    ] {
        assert_eq!(
            call(&app, "POST", &ordinary_comments, Some(&admin), ordinary)
                .await
                .0,
            StatusCode::BAD_REQUEST
        );
    }

    let (first, second) = tokio::join!(
        ok(&app, "POST", &path, &admin, body.clone()),
        ok(&app, "POST", &path, &admin, body.clone()),
    );
    assert_ne!(first["replayed"], second["replayed"]);
    assert_eq!(first["data"], second["data"]);
    let comment_id = body["id"].as_str().unwrap();
    let saved = ok(
        &app,
        "GET",
        &format!("{ordinary_comments}/{comment_id}"),
        &admin,
        Value::Null,
    )
    .await;
    assert_eq!(saved["data"], first["data"]);
    assert_eq!(saved["data"]["author_email"], missing_author);
    assert_eq!(saved["data"]["content"], body["content"]);
    let source_seconds =
        chrono::DateTime::parse_from_rfc3339(body["source_date"].as_str().unwrap())
            .unwrap()
            .timestamp();
    assert_eq!(saved["data"]["created_at"], source_seconds);

    let receipt: (String, String, String, String, i64) = sqlx::query_as(
        "SELECT actor_email,author_email,source_date,source_event_id,imported_at FROM vault_account_comment_imports WHERE vault_id=$1 AND comment_id=$2",
    ).bind(workspace).bind(comment_id).fetch_one(db.get_pool()).await.unwrap();
    let imported_at = receipt.4;
    assert_eq!(saved["data"]["updated_at"], imported_at);
    assert!(imported_at.abs_diff(chrono::Utc::now().timestamp()) < 10);
    assert_eq!(
        receipt,
        (
            actor.clone(),
            missing_author.clone(),
            "2026-08-18T07:23:09.9999999-06:00".into(),
            "original-event".into(),
            imported_at
        )
    );
    let events: Vec<String> = sqlx::query_scalar(
        "SELECT message FROM realtime_mutations_log WHERE scope_type='vault' AND scope_id=$1 AND message::jsonb->>'id'=$2",
    ).bind(workspace).bind(comment_id).fetch_all(db.get_pool()).await.unwrap();
    assert_eq!(events.len(), 1);
    let event: Value = serde_json::from_str(&events[0]).unwrap();
    assert_eq!(event["data"]["author_email"], missing_author);
    assert_eq!(event["data"]["content"], body["content"]);
    assert_eq!(event["data"]["created_at"], source_seconds);
    assert_eq!(event["data"]["updated_at"], imported_at);
    let pending = db
        .get_user_by_email(&missing_author)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(pending.auth_provider, "pending");
    assert!(!db
        .can_read_vault(workspace, &missing_author, &[])
        .await
        .unwrap());
    assert!(!db
        .can_write_vault(workspace, &missing_author, &[])
        .await
        .unwrap());
    let queued: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM email_notification_deliveries WHERE event_key LIKE $1",
    )
    .bind(format!("account_comment:{comment_id}:%"))
    .fetch_one(db.get_pool())
    .await
    .unwrap();
    assert_eq!(queued, 0);

    // A legacy import can have later text edits. Repair its date once and
    // send the current contents through incremental sync.
    sqlx::query("UPDATE vault_account_comments SET created_at=$3, content='Later edit' WHERE vault_id=$1 AND id=$2")
        .bind(workspace).bind(comment_id).bind(imported_at).execute(db.get_pool()).await.unwrap();
    let repair = include_str!("../src/db/backfill_imported_comment_times.sql");
    assert_eq!(
        sqlx::query(repair)
            .execute(db.get_pool())
            .await
            .unwrap()
            .rows_affected(),
        1
    );
    assert_eq!(
        sqlx::query(repair)
            .execute(db.get_pool())
            .await
            .unwrap()
            .rows_affected(),
        0
    );
    let corrected = ok(
        &app,
        "GET",
        &format!("{ordinary_comments}/{comment_id}"),
        &admin,
        Value::Null,
    )
    .await;
    assert_eq!(corrected["data"]["created_at"], source_seconds);
    assert_eq!(corrected["data"]["content"], "Later edit");
    assert!(corrected["data"]["updated_at"].as_i64().unwrap() > imported_at);
    let message: String = sqlx::query_scalar(
        "SELECT message FROM realtime_mutations_log WHERE scope_id=$1 AND message::jsonb->>'id'=$2 ORDER BY server_seq DESC LIMIT 1",
    ).bind(workspace).bind(comment_id).fetch_one(db.get_pool()).await.unwrap();
    let event: Value = serde_json::from_str(&message).unwrap();
    assert_eq!(event["action"], "update");
    assert_eq!(event["data"]["created_at"], source_seconds);
    assert_eq!(event["data"]["content"], "Later edit");

    let mut changed = body;
    changed["content"] = json!("Changed source text");
    assert_eq!(
        call(&app, "POST", &path, Some(&admin), changed).await.0,
        StatusCode::CONFLICT
    );
    let reused = ok(
        &app,
        "POST",
        &path,
        &admin,
        import_body(workspace, "existing-author-event", &existing_author),
    )
    .await;
    assert_eq!(reused["data"]["author_email"], existing_author);
    let user_after = db
        .get_user_by_email(&existing_author)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(user_after.id, previous_user.id);
    assert_eq!(user_after.name, previous_user.name);
}
