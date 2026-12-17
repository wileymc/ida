use axum::{
    body::{to_bytes, Body},
    extract::{Path, State},
    http::{Request, StatusCode},
    Json,
};
use ida_server::{
    auth::{AuthState, AuthenticatedUser},
    db::CloudDB,
    workspace_features::{
        get_admin_workspace_features, get_workspace_features, update_admin_workspace_features,
        WorkspaceFeatures,
    },
};
use std::sync::Arc;
use tower::ServiceExt;
use uuid::Uuid;

fn user(email: &str) -> AuthenticatedUser {
    AuthenticatedUser {
        email: email.into(),
        name: "Feature test".into(),
        username: None,
        role: None,
        picture: None,
        org_ids: vec![],
        writable_orgs: vec![],
    }
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn default_off_admin_only_workspace_scoped_and_enforced_on_both_email_routes() {
    let db = Arc::new(
        CloudDB::new(&std::env::var("IDA_TEST_DATABASE_URL").expect("Use a disposable database"))
            .await
            .unwrap(),
    );
    let id = Uuid::new_v4().to_string();
    let owner = user(&format!("owner-{id}@example.test"));
    let admin = user(&format!("admin-{id}@example.test"));
    let outsider = user(&format!("other-{id}@example.test"));
    for actor in [&owner, &admin, &outsider] {
        db.upsert_user_on_login(&actor.email, &actor.name, None, "test")
            .await
            .unwrap();
    }
    sqlx::query("UPDATE users SET is_super_admin = true WHERE email = $1")
        .bind(&admin.email)
        .execute(db.get_pool())
        .await
        .unwrap();
    let other = Uuid::new_v4().to_string();
    for vault in [&id, &other] {
        db.register_vault(
            vault,
            "Email feature test",
            None,
            None,
            &owner.email,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
    }
    let state = Arc::new(AuthState { db: db.clone() });
    assert!(
        !get_workspace_features(State(state.clone()), owner.clone(), Path(id.clone()))
            .await
            .unwrap()
            .0
            .account_email_enabled
    );
    assert!(
        !get_admin_workspace_features(State(state.clone()), admin.clone(), Path(id.clone()))
            .await
            .unwrap()
            .0
            .account_email_enabled
    );
    assert_eq!(
        get_workspace_features(State(state.clone()), outsider.clone(), Path(id.clone()))
            .await
            .unwrap_err()
            .error,
        "forbidden"
    );
    assert_eq!(
        get_admin_workspace_features(State(state.clone()), owner.clone(), Path(id.clone()))
            .await
            .unwrap_err()
            .error,
        "forbidden"
    );
    assert_eq!(
        update_admin_workspace_features(
            State(state.clone()),
            owner.clone(),
            Path(id.clone()),
            Json(WorkspaceFeatures {
                account_email_enabled: true
            })
        )
        .await
        .unwrap_err()
        .error,
        "forbidden"
    );
    assert_eq!(
        update_admin_workspace_features(
            State(state.clone()),
            admin.clone(),
            Path("missing-workspace".into()),
            Json(WorkspaceFeatures {
                account_email_enabled: true
            })
        )
        .await
        .unwrap_err()
        .error,
        "not_found"
    );

    // An account without a domain lets the enabled route complete without calling Google.
    let account = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO vault_accounts (id, owner_email, vault_id, name, created_at, updated_at, deleted) VALUES ($1, $2, $3, 'Email feature account', 1, 1, false)")
        .bind(&account).bind(&owner.email).bind(&id).execute(db.get_pool()).await.unwrap();
    let app = ida_server::oauth::auth_router().with_state(state.clone());
    for enabled in [false, true, false] {
        let saved = update_admin_workspace_features(
            State(state.clone()),
            admin.clone(),
            Path(id.clone()),
            Json(WorkspaceFeatures {
                account_email_enabled: enabled,
            }),
        )
        .await
        .unwrap()
        .0;
        assert_eq!(saved.account_email_enabled, enabled);
        assert_eq!(db.account_email_enabled(&id).await.unwrap(), enabled);
        assert!(!db.account_email_enabled(&other).await.unwrap());
        for route in ["account-emails", "account-email-page"] {
            let request = Request::builder()
                .uri(format!(
                    "/gmail/{route}?vault_id={id}&account_identifier={account}"
                ))
                .extension(owner.clone())
                .body(Body::empty())
                .unwrap();
            let response = app.clone().oneshot(request).await.unwrap();
            assert_eq!(
                response.status(),
                if enabled {
                    StatusCode::OK
                } else {
                    StatusCode::FORBIDDEN
                }
            );
            if !enabled {
                let body = to_bytes(response.into_body(), 4096).await.unwrap();
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(&body).unwrap()["error"],
                    "feature_disabled"
                );
            }
        }
    }
    let audit: (bool, String) = sqlx::query_as(
        "SELECT account_email_enabled, updated_by FROM workspace_features WHERE vault_id = $1",
    )
    .bind(&id)
    .fetch_one(db.get_pool())
    .await
    .unwrap();
    assert_eq!(audit, (false, admin.email));
}

#[test]
fn malformed_updates_do_not_enable_email() {
    assert!(!WorkspaceFeatures::default().account_email_enabled);
    for json in [
        "{}",
        r#"{"account_email_enabled":"true"}"#,
        r#"{"account_email_enabled":null}"#,
        r#"{"account_email_enabled":true,"unexpected":true}"#,
    ] {
        assert!(serde_json::from_str::<WorkspaceFeatures>(json).is_err());
    }
}

#[tokio::test]
#[ignore = "requires IDA_TEST_DATABASE_URL pointing at a disposable PostgreSQL database"]
async fn workspace_admin_can_mute_comment_emails_and_cancel_queued_replies() {
    let db = Arc::new(
        CloudDB::new(&std::env::var("IDA_TEST_DATABASE_URL").unwrap())
            .await
            .unwrap(),
    );
    let workspace = Uuid::new_v4().to_string();
    let other = Uuid::new_v4().to_string();
    let admin = user(&format!("admin-{workspace}@example.test"));
    let writer = user(&format!("writer-{workspace}@example.test"));
    for actor in [&admin, &writer] {
        db.upsert_user_on_login(&actor.email, &actor.name, None, "test")
            .await
            .unwrap();
    }
    for id in [&workspace, &other] {
        db.register_vault(
            id,
            "Comment email test",
            None,
            None,
            &admin.email,
            None,
            None,
            None,
            None,
        )
        .await
        .unwrap();
        db.add_vault_member(id, &writer.email, true, false)
            .await
            .unwrap();
        sqlx::query("INSERT INTO vault_accounts (id, owner_email, vault_id, name, assignees, created_at, updated_at) VALUES ($1,$2,$1,'Account',$3,1,1)")
            .bind(id).bind(&admin.email).bind(serde_json::json!([admin.email]).to_string())
            .execute(db.get_pool()).await.unwrap();
    }
    let state = Arc::new(AuthState { db: db.clone() });
    let app = ida_server::sync::sync_router(state.clone()).with_state(state);
    let settings = |id: &str, actor: &AuthenticatedUser, enabled: Option<bool>| {
        let req = Request::builder()
            .uri(format!("/vault/{id}/comment-emails"))
            .extension(actor.clone())
            .method(if enabled.is_some() { "PUT" } else { "GET" })
            .header("content-type", "application/json")
            .body(
                enabled
                    .map(|enabled| {
                        Body::from(serde_json::json!({ "enabled": enabled }).to_string())
                    })
                    .unwrap_or_else(Body::empty),
            )
            .unwrap();
        app.clone().oneshot(req)
    };
    let post = |id: &str, label: &str, parent: Option<String>| {
        let comment = format!("{id}-{label}");
        let id = id.to_owned();
        let db = db.clone();
        let actor = writer.email.clone();
        async move {
            db.upsert_account_comment(
                &actor,
                &comment,
                &id,
                parent.as_deref(),
                Some(&actor),
                "Comment",
                1,
                1,
            )
            .await
            .unwrap();
            comment
        }
    };
    let status = |comment: &str| {
        sqlx::query_scalar::<_, String>(
            "SELECT status FROM email_notification_deliveries WHERE event_key=$1",
        )
        .bind(format!("account_comment:{comment}:{}", admin.email))
        .fetch_optional(db.get_pool())
    };
    let read = settings(&workspace, &admin, None).await.unwrap();
    assert_eq!(read.status(), StatusCode::OK);
    let body = to_bytes(read.into_body(), 1024).await.unwrap();
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
        serde_json::json!({"enabled":true})
    );
    assert_eq!(
        settings(&workspace, &writer, Some(false))
            .await
            .unwrap()
            .status(),
        StatusCode::FORBIDDEN
    );
    let parent = post(&workspace, "parent", None).await;
    let reply = post(&workspace, "reply", Some(parent.clone())).await;
    let independent = post(&other, "other", None).await;
    assert_eq!(status(&reply).await.unwrap().as_deref(), Some("pending"));
    // Exercise a claimed delivery from an older server, before payloads included vault_id.
    let claimed = sqlx::query_as::<_, ida_server::db::EmailNotificationDelivery>(
        "UPDATE email_notification_deliveries SET payload=payload-'vault_id', status='sending'
         WHERE event_key=$1 RETURNING event_key,notification_type,recipient_email,payload,attempts",
    )
    .bind(format!("account_comment:{reply}:{}", admin.email))
    .fetch_one(db.get_pool())
    .await
    .unwrap();
    assert!(db.is_email_notification_enabled(&claimed).await.unwrap());
    assert_eq!(
        settings(&workspace, &admin, Some(false))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert_eq!(status(&parent).await.unwrap().as_deref(), Some("skipped"));
    assert_eq!(status(&reply).await.unwrap().as_deref(), Some("skipped"));
    assert!(!db.is_email_notification_enabled(&claimed).await.unwrap());
    let muted = post(&workspace, "muted", Some(parent)).await;
    assert!(status(&muted).await.unwrap().is_none());
    assert_eq!(
        status(&independent).await.unwrap().as_deref(),
        Some("pending")
    );
    assert_eq!(
        settings(&workspace, &admin, Some(true))
            .await
            .unwrap()
            .status(),
        StatusCode::OK
    );
    assert!(!db.is_email_notification_enabled(&claimed).await.unwrap());
    let resumed = post(&workspace, "resumed", None).await;
    assert_eq!(status(&resumed).await.unwrap().as_deref(), Some("pending"));
}
