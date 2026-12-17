//! Mount behind the host application's authentication middleware. The middleware
//! must insert an authorized Access extension; its absence fails closed.
pub use crate::postgres::application::{
    Access, ApplicationSync, ApplyFuture, Rejection, ServerEntity,
};
pub use crate::postgres::SyncStore;
use crate::Command;
use axum::{
    extract::{Query, State},
    http::StatusCode,
    routing::{get, post},
    Extension, Json, Router,
};
use serde::Deserialize;
use serde_json::{json, Value};

type ApiResult = Result<Json<Value>, (StatusCode, Json<Value>)>;

pub fn router(sync: ApplicationSync) -> Router {
    Router::new()
        .route("/manifest", get(manifest))
        .route("/changes", get(changes))
        .route("/snapshot", get(snapshot))
        .route("/mutations", post(submit))
        .with_state(sync)
}

async fn manifest(
    State(sync): State<ApplicationSync>,
    Extension(_access): Extension<Access>,
) -> Json<Value> {
    Json(json!({"protocol_version": crate::PROTOCOL_VERSION, "entities": sync.entities()}))
}

#[derive(Deserialize)]
struct Since {
    #[serde(default)]
    since: u64,
}

async fn changes(
    State(sync): State<ApplicationSync>,
    Extension(access): Extension<Access>,
    Query(query): Query<Since>,
) -> ApiResult {
    sync.changes(&access, query.since, 250)
        .await
        .map(|value| Json(json!(value)))
        .map_err(api_error)
}
async fn snapshot(
    State(sync): State<ApplicationSync>,
    Extension(access): Extension<Access>,
) -> ApiResult {
    sync.snapshot(&access)
        .await
        .map(|value| Json(json!(value)))
        .map_err(api_error)
}
async fn submit(
    State(sync): State<ApplicationSync>,
    Extension(access): Extension<Access>,
    Json(command): Json<Command>,
) -> ApiResult {
    sync.submit(&access, &command)
        .await
        .map(|value| Json(json!(value)))
        .map_err(api_error)
}
fn api_error(error: anyhow::Error) -> (StatusCode, Json<Value>) {
    let status = if let Some(rejection) = error.downcast_ref::<Rejection>() {
        match rejection {
            Rejection::Forbidden => StatusCode::FORBIDDEN,
            Rejection::Conflict(_) => StatusCode::CONFLICT,
            Rejection::Invalid(_) => StatusCode::BAD_REQUEST,
        }
    } else if error.downcast_ref::<crate::Error>().is_some() {
        StatusCode::UNPROCESSABLE_ENTITY
    } else {
        tracing::error!(%error, "Sync request failed");
        StatusCode::INTERNAL_SERVER_ERROR
    };
    let message = if status == StatusCode::INTERNAL_SERVER_ERROR {
        "Sync is temporarily unavailable".into()
    } else {
        error.to_string()
    };
    (status, Json(json!({"error": message})))
}
