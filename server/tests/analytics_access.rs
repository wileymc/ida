use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use ida_server::{
    analytics::Analytics, analytics_routes::analytics_router, auth::AuthState, db::CloudDB,
};
use std::sync::Arc;
use tower::ServiceExt;
use uuid::Uuid;

#[tokio::test]
#[ignore = "requires a fresh disposable PostgreSQL database"]
async fn analytics_reads_require_a_super_admin() {
    let url = std::env::var("IDA_TEST_DATABASE_URL").expect("provide a disposable test database");
    let db = Arc::new(CloudDB::new(&url).await.unwrap());
    Analytics::init(db.get_pool()).await.unwrap();
    let app = analytics_router().with_state(Arc::new(AuthState { db: db.clone() }));
    let email = format!("metrics-{}@example.invalid", Uuid::new_v4());
    let token = Uuid::new_v4().to_string();
    db.upsert_user_on_login(&email, "Metrics test", None, "test")
        .await
        .unwrap();
    db.create_web_session(
        &token,
        &email,
        None,
        None,
        None,
        chrono::Utc::now().timestamp() + 300,
    )
    .await
    .unwrap();
    for expected in [
        StatusCode::UNAUTHORIZED,
        StatusCode::FORBIDDEN,
        StatusCode::OK,
    ] {
        if expected == StatusCode::OK {
            sqlx::query("UPDATE users SET is_super_admin = TRUE WHERE email = $1")
                .bind(&email)
                .execute(db.get_pool())
                .await
                .unwrap();
        }
        for path in [
            "/users",
            "/events/recent",
            "/stats",
            "/stats/last-days/7",
            "/stats/errors",
            "/stats/performance",
        ] {
            let mut request = Request::builder().uri(path);
            if expected != StatusCode::UNAUTHORIZED {
                request = request.header("Cookie", format!("ida_session={token}"));
            }
            let response = app
                .clone()
                .oneshot(request.body(Body::empty()).unwrap())
                .await
                .unwrap();
            assert_eq!(response.status(), expected, "{path}");
        }
    }
}
