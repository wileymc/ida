//! Curated product operations for users and agents. Never mount application
//! sync or administration routers here. Authentication is applied by the v1
//! parent router; existing handlers retain their ACLs.
use crate::{auth::AuthState, bugs, email, gong, oauth, people, proxy, subscription};
use serde_json::{json, Value};
use std::sync::{Arc, LazyLock};
use utoipa_axum::router::OpenApiRouter;

pub fn router() -> OpenApiRouter<Arc<AuthState>> {
    OpenApiRouter::new()
        .nest("/bugs", bugs::public_api_router())
        .nest("/email", email::public_api_router())
        .nest("/billing", subscription::public_api_router())
        .nest("/google", oauth::public_api_router())
        .nest("/integrations/gong", gong::public_api_router())
        .nest("/people", people::public_api_router())
        .nest("/enrichment", proxy::public_api_router())
}

/// Built from the same typed routes as the running API, without a database.
pub fn document() -> &'static Value {
    static DOCUMENT: LazyLock<Value> = LazyLock::new(|| {
        serde_json::to_value(router().into_openapi()).expect("Serializable product OpenAPI")
    });
    &DOCUMENT
}

pub fn operations() -> Vec<Value> {
    document()["paths"].as_object().unwrap().iter().flat_map(|(path, methods)| {
        methods.as_object().unwrap().iter().map(move |(method, operation)| {
            json!({"method":method.to_uppercase(),"path":format!("/api/v1{path}"),"operation_id":operation["operationId"]})
        })
    }).collect()
}
