//! Versioned agent-facing API. Reuses the product's authorization and sync services.
mod auth;
mod comment_imports;
mod limits;
mod product;
mod resources;
mod spec;

use crate::auth::AuthState;
use axum::{
    extract::DefaultBodyLimit,
    http::StatusCode,
    middleware,
    response::{IntoResponse, Response},
    routing::get,
    Json, Router,
};
use serde_json::{json, Value};
use std::sync::Arc;
use tracing::Instrument;

pub use auth::initialize_schema;

#[derive(Debug)]
pub struct ApiError(pub StatusCode, pub &'static str, pub String);
impl ApiError {
    pub fn bad(message: impl Into<String>) -> Self {
        Self(StatusCode::BAD_REQUEST, "invalid_request", message.into())
    }
    pub fn forbidden() -> Self {
        Self(
            StatusCode::FORBIDDEN,
            "forbidden",
            "Insufficient permission for this operation".into(),
        )
    }
    pub fn missing() -> Self {
        Self(
            StatusCode::NOT_FOUND,
            "not_found",
            "Resource not found or not visible to you".into(),
        )
    }
    pub fn conflict(message: impl Into<String>) -> Self {
        Self(StatusCode::CONFLICT, "conflict", message.into())
    }
    pub fn internal(error: impl std::fmt::Display) -> Self {
        tracing::error!(%error, "Public API operation failed");
        Self(
            StatusCode::INTERNAL_SERVER_ERROR,
            "internal_error",
            "The operation could not be completed".into(),
        )
    }
}
impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.0,
            Json(json!({"error":{"code":self.1,"message":self.2}})),
        )
            .into_response()
    }
}
impl From<crate::auth::AuthError> for ApiError {
    fn from(e: crate::auth::AuthError) -> Self {
        let message = e.message.clone();
        let bad_request = e.error == "bad_request";
        let status = if bad_request {
            StatusCode::BAD_REQUEST
        } else {
            e.into_response().status()
        };
        Self(
            status,
            if status == StatusCode::FORBIDDEN {
                "forbidden"
            } else if status == StatusCode::NOT_FOUND {
                "not_found"
            } else if status.is_server_error() {
                "internal_error"
            } else {
                "invalid_request"
            },
            if status.is_server_error() {
                "Product service could not complete the operation".into()
            } else {
                message
            },
        )
    }
}
impl From<sqlx::Error> for ApiError {
    fn from(e: sqlx::Error) -> Self {
        Self::internal(e)
    }
}

pub fn router(state: Arc<AuthState>) -> Router<Arc<AuthState>> {
    let protected = resources::router()
        .merge(comment_imports::router())
        .merge(product::router())
        .merge(auth::token_router())
        .route("/me", get(auth::me))
        .route_layer(middleware::from_fn_with_state(state, auth::authenticate));
    Router::new()
        .merge(protected)
        .merge(auth::device_router())
        .route("/openapi.json", get(openapi))
        .route("/capabilities", get(capabilities))
        .fallback(|| async { ApiError::missing() })
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
        .layer(middleware::from_fn(limits::anonymous))
        .layer(middleware::from_fn(normalize_response))
        .layer(tower_http::compression::CompressionLayer::new().gzip(true))
}
async fn openapi() -> Json<Value> {
    Json(openapi_document())
}
async fn capabilities() -> Json<Value> {
    Json(
        json!({"api_version":"v1","resources":resources::catalog(),"openapi":"/api/v1/openapi.json","product_operations":product::operations()}),
    )
}

async fn normalize_response(
    mut request: axum::extract::Request,
    next: middleware::Next,
) -> Response {
    let request_id = uuid::Uuid::new_v4().to_string();
    // Nested product routers also compress. Normalize their errors before the
    // outer v1 compression layer, so clients never receive JSON labeled as gzip.
    request
        .headers_mut()
        .remove(axum::http::header::ACCEPT_ENCODING);
    let span = tracing::info_span!("public_api",request_id=%request_id);
    let mut response = next.run(request).instrument(span).await;
    if response.status().is_client_error() || response.status().is_server_error() {
        let status = response.status();
        let bytes = axum::body::to_bytes(
            std::mem::replace(response.body_mut(), axum::body::Body::empty()),
            1024 * 1024,
        )
        .await
        .unwrap_or_default();
        let value: Value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        let code = value
            .pointer("/error/code")
            .and_then(Value::as_str)
            .or_else(|| value.get("error").and_then(Value::as_str))
            .unwrap_or(match status.as_u16() {
                401 => "unauthorized",
                403 => "forbidden",
                404 => "not_found",
                405 => "method_not_allowed",
                409 => "conflict",
                413 => "payload_too_large",
                422 => "invalid_request",
                429 => "rate_limited",
                _ => "request_failed",
            });
        let message = if status.is_server_error() {
            "The operation could not be completed".to_string()
        } else {
            value
                .pointer("/error/message")
                .or_else(|| value.get("message"))
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| String::from_utf8_lossy(&bytes).chars().take(500).collect())
        };
        *response.body_mut() = axum::body::Body::from(
            json!({"error":{"code":code,"message":message,"request_id":request_id}}).to_string(),
        );
        response.headers_mut().remove("content-length");
        response
            .headers_mut()
            .insert("content-type", "application/json".parse().unwrap());
    }
    if response.status() == StatusCode::TOO_MANY_REQUESTS {
        response
            .headers_mut()
            .insert("retry-after", "60".parse().unwrap());
    }
    response
        .headers_mut()
        .insert("x-request-id", request_id.parse().unwrap());
    response
        .headers_mut()
        .insert("cache-control", "no-store".parse().unwrap());
    response
}

/// The same OpenAPI document served by GET /api/v1/openapi.json.
pub fn openapi_document() -> Value {
    spec::document()
}
