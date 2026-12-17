//! Application-independent wire primitives. Entity payloads belong to consuming applications.
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MutationAction {
    Create,
    Update,
    Delete,
}

/// Generic mutation wrapper - all entities follow this pattern
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Mutation<T> {
    pub action: MutationAction,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mutation_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ts: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_connection_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_seq: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub server_ts: Option<i64>,
}
