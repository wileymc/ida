use axum::{
    body::{to_bytes, Body},
    http::{Method, Request, StatusCode},
    Router,
};
use ida_server::{
    auth::AuthState, db::CloudDB, proxy::proxy_router, subscription::subscription_router,
};
use serde_json::{json, Value};
use std::sync::Arc;
use tower::ServiceExt;
use uuid::Uuid;

async fn session(db: &CloudDB, email: &str) -> String {
    db.upsert_user_on_login(email, "Test member", None, "google")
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
    uri: &str,
    token: &str,
    workspace: &str,
    body: Value,
) -> (StatusCode, Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(uri)
        .header("cookie", format!("ida_session={token}"))
        .header("content-type", "application/json");
    if !workspace.is_empty() {
        request = request.header("x-ida-workspace-id", workspace);
    }
    let request = request.body(Body::from(body.to_string())).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = to_bytes(response.into_body(), 128 * 1024).await.unwrap();
    (status, serde_json::from_slice(&body).unwrap_or(Value::Null))
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn workspace_sponsorship_covers_members_and_closes_payment_routes() {
    let db = Arc::new(
        CloudDB::new(&std::env::var("IDA_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap(),
    );
    let id = Uuid::new_v4().to_string();
    let sibling = Uuid::new_v4().to_string();
    let domain = format!("{id}.org.example");
    let inherited = format!("colleague@{domain}");
    let owner = format!("owner@{id}.example");
    let member = format!("guest@{sibling}.example");
    let outsider = format!("other@{id}.example");
    let member_token = session(&db, &member).await;
    let outsider_token = session(&db, &outsider).await;
    let inherited_token = session(&db, &inherited).await;
    let owner_token = session(&db, &owner).await;
    db.create_organization(&id, "Workspace sponsor")
        .await
        .unwrap();
    db.add_organization_domain(&domain, &id, true, true)
        .await
        .unwrap();
    db.auto_provision_user_by_domain(&inherited).await.unwrap();
    for vault in [&id, &sibling] {
        db.register_vault(
            vault,
            "Example",
            Some(vault),
            None,
            &owner,
            (vault == &id).then_some(id.as_str()),
            None,
            None,
            None,
        )
        .await
        .unwrap();
    }
    db.add_vault_member(&sibling, &member, true, false)
        .await
        .unwrap();
    sqlx::query("UPDATE users SET access_expires_at = 1 WHERE email IN ($1, $2)")
        .bind(&member)
        .bind(&outsider)
        .execute(db.get_pool())
        .await
        .unwrap();
    // This integration test runs in its own process.
    std::env::set_var("SPONSORED_WORKSPACE_ID", &id);
    std::env::set_var("HUNTER_API_KEY", "local-test");
    let state = Arc::new(AuthState { db: db.clone() });
    let app = Router::new()
        .merge(subscription_router())
        .nest("/email", ida_server::email::email_router())
        .nest("/proxy", proxy_router())
        .with_state(state);
    let status = |token, workspace| {
        request(
            &app,
            Method::GET,
            "/subscription",
            token,
            workspace,
            Value::Null,
        )
    };
    let proxy = |token, workspace| {
        request(
            &app,
            Method::POST,
            "/proxy/hunter/domain-search",
            token,
            workspace,
            json!({"domain": ""}),
        )
    };
    assert_eq!(
        proxy(&member_token, &id).await.0,
        StatusCode::PAYMENT_REQUIRED
    );
    db.add_vault_member(&id, &member, true, false)
        .await
        .unwrap();
    assert_eq!(status(&inherited_token, &id).await.1["status"], "sponsored");
    assert_eq!(status(&owner_token, &id).await.1["status"], "sponsored");
    for workspace in [id.as_str(), ""] {
        let (code, entitlement) = status(&member_token, workspace).await;
        assert_eq!(code, StatusCode::OK);
        assert_eq!(entitlement["status"], "sponsored");
        assert_eq!(entitlement["is_active"], true);
        assert!(entitlement["customer_id"].is_null());
        for (method, path) in [
            (Method::POST, "/subscription/checkout"),
            (Method::POST, "/subscription/portal"),
            (
                Method::GET,
                "/subscription/checkout/confirm?session_id=cs_test",
            ),
        ] {
            let (code, body) =
                request(&app, method, path, &member_token, workspace, json!({})).await;
            assert_eq!(code, StatusCode::FORBIDDEN);
            assert_eq!(body["error"], "billing_unavailable");
        }
    }
    assert_eq!(
        status(&member_token, &sibling).await.1["status"],
        "free_tier"
    );
    assert_eq!(status(&outsider_token, &id).await.0, StatusCode::FORBIDDEN);
    assert_eq!(status(&outsider_token, "").await.1["status"], "free_tier");
    assert_eq!(
        status(&member_token, "unknown-workspace").await.0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        request(
            &app,
            Method::POST,
            "/subscription/checkout",
            &member_token,
            "unknown-workspace",
            json!({})
        )
        .await
        .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        proxy(&outsider_token, &id).await.0,
        StatusCode::PAYMENT_REQUIRED
    );
    assert_eq!(
        proxy(&member_token, &sibling).await.0,
        StatusCode::PAYMENT_REQUIRED
    );
    assert_eq!(proxy(&member_token, "").await.0, StatusCode::BAD_REQUEST);
    // The invalid domain reaches request validation without contacting Hunter.
    assert_eq!(proxy(&member_token, &id).await.0, StatusCode::BAD_REQUEST);
    sqlx::query("UPDATE users SET blocked = true WHERE email = $1")
        .bind(&member)
        .execute(db.get_pool())
        .await
        .unwrap();
    assert_eq!(proxy(&member_token, &id).await.0, StatusCode::FORBIDDEN);
    sqlx::query("UPDATE users SET blocked = false WHERE email = $1")
        .bind(&member)
        .execute(db.get_pool())
        .await
        .unwrap();
    sqlx::query("UPDATE users SET is_super_admin = true WHERE email = $1")
        .bind(&owner)
        .execute(db.get_pool())
        .await
        .unwrap();
    let (code, campaign) = request(
        &app,
        Method::GET,
        "/email/admin/payment-campaign",
        &owner_token,
        "",
        Value::Null,
    )
    .await;
    assert_eq!(code, StatusCode::OK);
    let recipients = campaign["recipients"].as_array().unwrap();
    assert!(recipients.iter().any(|r| r["email"] == outsider));
    assert!(!recipients.iter().any(|r| r["email"] == member));
    let (code, _) = request(
        &app,
        Method::POST,
        "/email/admin/payment-campaign/test",
        &owner_token,
        "",
        json!({"email": member, "campaign": campaign["campaign"]}),
    )
    .await;
    assert_eq!(code, StatusCode::FORBIDDEN);
    db.remove_vault_member(&id, &member).await.unwrap();
    assert_eq!(status(&member_token, &id).await.0, StatusCode::FORBIDDEN);
    assert_eq!(status(&member_token, "").await.1["status"], "free_tier");
    assert_eq!(
        proxy(&member_token, &id).await.0,
        StatusCode::PAYMENT_REQUIRED
    );
}
